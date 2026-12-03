// Project shared persona, scoped relationships and owner-only workspace skills.
import fs from 'node:fs';
import path from 'node:path';
import {compileAccessConfig} from '../../../chatbot/packages/access-control/config.js';
import {agentFor} from '../../../chatbot/packages/access-control/index.js';

function readRole(repo, relative) {
  if (typeof relative !== 'string' || !relative.startsWith('roles/') ||
      !relative.endsWith('.md') || relative.includes('\\') || relative.includes('\0') ||
      relative.split('/').some(part => !part || part === '.' || part === '..')) {
    throw Error('invalid_persona_role_path');
  }
  const file = path.resolve(repo, relative);
  if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) {
    throw Error('persona_role_symlink_rejected');
  }
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim() || /\{\{[^}]*\}\}/u.test(text)) throw Error('invalid_persona_role_content');
  return text;
}

function relationshipFiles(repo, value) {
  // Legacy persona configs have no relationship layer. A configured layer must be complete.
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'member,owner') {
    throw Error('invalid_persona_relationship_files');
  }
  return {owner: readRole(repo, value.owner), member: readRole(repo, value.member)};
}

function withRelationship(user, relationship) {
  return relationship ? `${user.trimEnd()}\n\n${relationship.trimEnd()}\n` : user;
}

const skillName = /^kurumi-[a-z0-9]+(?:-[a-z0-9]+)*$/u;

// Inspect ancestors before mkdir/read/unlink, including dangling symlinks.
function checkedStat(file, symlinkCode) {
  const absolute = path.resolve(file);
  let current = path.parse(absolute).root;
  const parts = absolute.slice(current.length).split(path.sep);
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, {throwIfNoEntry: false});
    if (!stat) return;
    if (stat.isSymbolicLink()) throw Error(symlinkCode);
    if (index === parts.length - 1) return stat;
    if (!stat.isDirectory()) throw Error('invalid_persona_directory');
  }
}

function skillMetadata(text, name) {
  if (/\{\{[\s\S]*?\}\}/u.test(text)) throw Error('invalid_persona_skill_content');
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  if (!header) throw Error('invalid_persona_skill_frontmatter');
  // Managed skills use a deliberately small YAML subset: two single-line
  // string fields, plain or quoted. Reject unsupported YAML rather than
  // accepting malformed metadata or adding an SDK/parser dependency to sync.
  const fields = new Map();
  try {
    for (const line of header[1].split(/\r?\n/u)) {
      if (!line.trim() || line.startsWith('#')) continue;
      const match = /^(name|description):[ \t]+(\S.*)$/u.exec(line);
      if (!match || fields.has(match[1])) throw Error();
      let value = match[2].trim();
      if (value.startsWith('"')) value = JSON.parse(value);
      else if (value.startsWith("'")) {
        if (!/^'(?:[^']|'')*'$/u.test(value)) throw Error();
        value = value.slice(1, -1).replaceAll("''", "'");
      } else if (/^[\[\]{}&*!|>@%`#?:,-]|[:#][ \t]|[ \t]#|^(?:null|true|false|~|[-+]?\d)/iu.test(value)) throw Error();
      if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/u.test(value)) throw Error();
      fields.set(match[1], value);
    }
    if (fields.size !== 2 || fields.get('name') !== name) throw Error();
  } catch { throw Error('invalid_persona_skill_frontmatter'); }
}

export function ownerWorkspaceSkills(repo) {
  const directory = path.resolve(repo, 'skills');
  const stat = checkedStat(directory, 'persona_skill_symlink_rejected');
  const skills = new Map();
  if (!stat) return skills;
  if (!stat.isDirectory()) throw Error('invalid_persona_skill_directory');
  for (const name of fs.readdirSync(directory).sort()) {
    if (!name.startsWith('kurumi-')) continue;
    if (!skillName.test(name) || name.length > 64) throw Error('invalid_persona_skill_name');
    const dir = path.join(directory, name);
    if (!checkedStat(dir, 'persona_skill_symlink_rejected')?.isDirectory()) throw Error('invalid_persona_skill_directory');
    const file = path.join(dir, 'SKILL.md');
    if (!checkedStat(file, 'persona_skill_symlink_rejected')?.isFile()) throw Error('invalid_persona_skill_file');
    const text = fs.readFileSync(file, 'utf8');
    skillMetadata(text, name);
    skills.set(name, text);
  }
  return skills;
}

export function assertPersonaTarget(file) {
  const stat = checkedStat(file, 'workspace_symlink_rejected');
  if (stat && !stat.isFile()) throw Error('invalid_persona_target_file');
}

export function staleManagedSkillPaths(repo, state) {
  const wanted = ownerWorkspaceSkills(repo);
  const directory = path.resolve(state, 'workspace/skills');
  const stat = checkedStat(directory, 'workspace_symlink_rejected');
  if (!stat) return [];
  if (!stat.isDirectory()) throw Error('invalid_persona_skill_directory');
  const stale = [];
  for (const name of fs.readdirSync(directory).sort()) {
    // Other names belong to users/third parties, including their symlinks.
    if (!name.startsWith('kurumi-')) continue;
    if (!skillName.test(name) || name.length > 64) throw Error('invalid_persona_skill_name');
    const dir = path.join(directory, name);
    if (!checkedStat(dir, 'workspace_symlink_rejected')?.isDirectory()) throw Error('invalid_persona_skill_directory');
    const file = path.join(dir, 'SKILL.md');
    assertPersonaTarget(file);
    if (!wanted.has(name) && fs.lstatSync(file, {throwIfNoEntry: false})) stale.push(file);
  }
  return stale;
}

export function pruneManagedSkillFile(file) {
  if (path.basename(file) !== 'SKILL.md' || !skillName.test(path.basename(path.dirname(file)))) {
    throw Error('invalid_persona_skill_file');
  }
  assertPersonaTarget(file);
  fs.unlinkSync(file);
  // Never recursively remove a directory: user-added sibling files survive.
  if (fs.readdirSync(path.dirname(file)).length === 0) fs.rmdirSync(path.dirname(file));
}

export function personaFiles(repo, state) {
  const persona = JSON.parse(fs.readFileSync(path.join(repo, 'config/persona.json'), 'utf8'));
  if (typeof persona.identityName !== 'string' || !persona.identityName.trim() ||
      persona.identityName.length > 60 || /[\r\n]|\{\{/u.test(persona.identityName) ||
      typeof persona.userFile !== 'string' || /\{\{[^}]*\}\}/u.test(persona.userFile)) {
    throw Error('invalid_persona_identity');
  }
  const policy = JSON.parse(fs.readFileSync(path.join(repo, 'config/access-control.json'), 'utf8'));
  const cfg = compileAccessConfig(JSON.parse(fs.readFileSync(path.join(repo, 'config/runtime.config.json'), 'utf8')), policy);
  const soul = readRole(repo, persona.roleFile);
  const relationships = relationshipFiles(repo, persona.relationshipFiles);
  const identity = `# 当前角色\n\n- Name: ${persona.identityName}\n- Persona: ${persona.roleFile}，原样加载至SOUL.md\n- 所属项目: kurumi-fusion\n`;
  const introMarker = '{{PERSONA_INTRO}}';
  let agents = fs.readFileSync(path.join(repo, 'scripts/fusion/templates/AGENTS.md'), 'utf8');
  const intro = persona.agentsIntro;
  if (typeof intro !== 'string' || !intro.trim() || /\{\{[^}]*\}\}/u.test(intro)) {
    throw Error('invalid_persona_agents_intro');
  }
  if (agents.split(introMarker).length !== 2) throw Error('persona_agents_intro_marker_mismatch');
  agents = agents.replace(introMarker, () => intro);
  // Only the owner sees this operator-maintained scope. Prompt text describes
  // the policy; trusted host checks enforce the L3 redlines.
  const scopeMarker = '<!-- owner-exec-scope -->';
  if (agents.split(scopeMarker).length !== 2) throw Error('persona_exec_scope_marker_mismatch');
  const exec = cfg.plugins?.entries?.['kurumi-host-control']?.config?.exec;
  let scope = '当前未配置原生exec的host-guard，不能据本提示自行获得执行权限。';
  if (exec !== undefined) {
    if (exec.mode !== 'host-guard' || typeof exec.workdir !== 'string' || !path.isAbsolute(exec.workdir)
        || !Number.isFinite(exec.timeoutSeconds) || exec.timeoutSeconds <= 0) throw Error('invalid_persona_exec_scope');
    scope = `原生exec使用host-guard，默认工作目录：${JSON.stringify(exec.workdir)}，单次上限${exec.timeoutSeconds}秒。L1普通文件可直接操作；L2系统服务、软件包和实验插件通过kurumi_host_admin逐项确认；L3凭据、密钥与运行状态红线由可信宿主拒绝。原生工具可读取本人workspace，写入运行目录须走受管业务工具。`;
  }
  agents = agents.replace(scopeMarker, () => scope);
  const out = new Map();
  const add = (workspace, files) => {
    for (const [name, text] of Object.entries(files)) out.set(path.join(workspace, name), text);
  };
  add(path.join(state, 'workspace'), {
    'SOUL.md': soul, 'IDENTITY.md': identity, 'AGENTS.md': agents,
    'USER.md': withRelationship(persona.userFile, relationships.owner),
  });
  const skills = ownerWorkspaceSkills(repo);
  for (const [name, text] of skills) out.set(path.join(state, 'workspace/skills', name, 'SKILL.md'), text);
  for (const row of policy.subjects) {
    if (row.role === 'owner' || !row.enabled || !row.permissions['chat.use'] || row.kind !== 'user') continue;
    const workspace = path.join(state, 'users', row.qq, 'workspace');
    if (!cfg.agents.entries[agentFor(row)]) throw Error('missing_member_agent');
    add(workspace, {
      'SOUL.md': soul, 'IDENTITY.md': identity,
      'AGENTS.md': fs.readFileSync(path.join(repo, 'scripts/fusion/templates/MEMBER_AGENTS.md'), 'utf8'),
      'USER.md': withRelationship('# 当前私聊用户\n\n这是独立身份，默认中文与Asia/Shanghai时区。仅使用当前账号的资料，不共享其他QQ的记忆、文件、任务或会话。\n', relationships.member),
    });
  }
  return {files: out, roleFile: persona.roleFile, ownerSkillCount: skills.size};
}

export function applyPersonaFile(file, content) {
  assertPersonaTarget(file);
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  assertPersonaTarget(file);
  const temp = file + '.tmp.' + process.pid;
  try {
    fs.writeFileSync(temp, content, {mode: 0o600, flag: 'wx'});
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, {force: true});
  }
}
