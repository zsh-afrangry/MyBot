// docs/25 P1: offline projection, ownership and invalid-config regressions.
// Temporary files and synthetic identities only; no production writes, model or QQ network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {personaFiles, applyPersonaFile, ownerWorkspaceSkills, staleManagedSkillPaths} from '../../../scripts/fusion/lib/persona-workspaces.mjs';
import {syncPersona} from '../../../scripts/fusion/sync-persona.mjs';
import {syntheticPersona} from '../acceptance/configured-dialogue.mjs';
import {ownerPolicy, memberRow, OWNER, MEMBER, OTHER} from '../access-control/fixtures.mjs';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const skillNames = ['kurumi-diagnostics', 'kurumi-file-tools', 'kurumi-games', 'kurumi-host-admin', 'kurumi-mail-media',
  'kurumi-office-docs', 'kurumi-personal-life'];
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-persona-test-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const repo = path.join(root, 'repo'), state = path.join(root, 'state');
  const persona = JSON.parse(fs.readFileSync(path.join(source, 'config/persona.json'), 'utf8'));
  const policy = ownerPolicy(); policy.subjects.push(memberRow(), memberRow(OTHER));
  const sources = [persona.roleFile, ...Object.values(persona.relationshipFiles),
    'scripts/fusion/templates/AGENTS.md', 'scripts/fusion/templates/MEMBER_AGENTS.md', 'config/runtime.config.json',
    ...skillNames.map(name => `skills/${name}/SKILL.md`)];
  for (const relative of sources) {
    fs.mkdirSync(path.dirname(path.join(repo, relative)), {recursive: true});
    fs.copyFileSync(path.join(source, relative), path.join(repo, relative));
  }
  const save = () => fs.writeFileSync(path.join(repo, 'config/persona.json'), JSON.stringify(persona));
  save(); fs.writeFileSync(path.join(repo, 'config/access-control.json'), JSON.stringify(policy));
  return {root, repo, state, persona, policy, save};
}

test('Shared identity is identical; owner relationship and private facts never enter member payloads', t => {
  const f = fixture(t);
  f.persona.userFile += '\nOWNER_PRIVATE_FACT_SENTINEL\n'; f.save();
  const projected = personaFiles(f.repo, f.state).files;
  assert.equal(projected.size, 19);
  const owner = path.join(f.state, 'workspace');
  assert.match(projected.get(path.join(owner, 'USER.md')), /persona-relationship-owner-v1/u);
  assert.match(projected.get(path.join(owner, 'SOUL.md')), /你已经有恋人/u);
  for (const id of [MEMBER, OTHER]) {
    const workspace = path.join(f.state, 'users', id, 'workspace');
    for (const name of ['SOUL.md', 'IDENTITY.md']) {
      assert.equal(projected.get(path.join(workspace, name)), projected.get(path.join(owner, name)));
    }
    const payload = [...projected].filter(([file]) => file.startsWith(workspace + path.sep)).map(([, text]) => text).join('\n');
    assert.match(projected.get(path.join(workspace, 'USER.md')), /普通朋友/u);
    assert(!payload.includes('persona-relationship-owner-v1'));
    assert(!payload.includes(f.policy.subjects[0].qq));
    assert(!payload.includes('OWNER_PRIVATE_FACT_SENTINEL'));
    assert(!payload.includes('2026年3月13') && !payload.includes('2026-03-13'));
    assert.match(projected.get(path.join(workspace, 'AGENTS.md')), /kurumi-isolated-member-v1/u);
  }
  assert.deepEqual([...projected.keys()].filter(file => !/\/(SOUL|IDENTITY|AGENTS|USER)\.md$/u.test(file)),
    skillNames.map(name => path.join(owner, 'skills', name, 'SKILL.md')));
});

test('Applying projection preserves memories, histories and unrelated files and writes private modes', t => {
  const f = fixture(t), sentinels = new Map();
  for (const prefix of ['workspace', `users/${MEMBER}/workspace`, `users/${OTHER}/workspace`]) {
    for (const relative of ['MEMORY.md', 'memory/mood.json', 'session-history.jsonl']) {
      const file = path.join(f.state, prefix, relative), bytes = Buffer.from(`UNCHANGED ${prefix}/${relative}\n`);
      fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, bytes); sentinels.set(file, bytes);
    }
  }
  for (const [file, content] of personaFiles(f.repo, f.state).files) applyPersonaFile(file, content);
  for (const [file, bytes] of sentinels) assert.deepEqual(fs.readFileSync(file), bytes);
  for (const file of personaFiles(f.repo, f.state).files.keys()) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert(!fs.existsSync(path.join(f.state, 'users', OWNER)));
});

test('Only enabled chat identities receive persona files', t => {
  const f = fixture(t); f.policy.subjects.find(row => row.qq === OTHER).enabled = false;
  fs.writeFileSync(path.join(f.repo, 'config/access-control.json'), JSON.stringify(f.policy));
  const projected = personaFiles(f.repo, f.state).files;
  assert.equal(projected.size, 15);
  assert([...projected.keys()].every(file => !file.includes(`/users/${OTHER}/`)));
});

test('Legacy persona without relationshipFiles remains compatible', t => {
  const f = fixture(t); delete f.persona.relationshipFiles; f.persona.userFile = 'LEGACY_OWNER_USER'; f.save();
  const projected = personaFiles(f.repo, f.state).files;
  assert.equal(projected.get(path.join(f.state, 'workspace/USER.md')), 'LEGACY_OWNER_USER');
  assert(!projected.get(path.join(f.state, 'users', MEMBER, 'workspace/USER.md')).includes('LEGACY_OWNER_USER'));
});

test('Incomplete, unknown and non-object relationship configurations fail before any write', async t => {
  for (const value of [null, [], {}, {owner: 'roles/relationships/本人恋人.md'},
    {owner: 'roles/relationships/本人恋人.md', member: 'roles/relationships/普通朋友.md', unknown: 'roles/kurumi.md'}]) {
    await t.test(JSON.stringify(value), t => {
      const f = fixture(t); f.persona.relationshipFiles = value; f.save();
      assert.throws(() => personaFiles(f.repo, f.state), /invalid_persona_relationship_files/u);
      assert(!fs.existsSync(f.state));
    });
  }
});

test('Source traversal and symlink escape are rejected', async t => {
  for (const relative of ['/tmp/role.md', 'roles/../private.md', 'config/persona.json', 'roles\\role.md']) {
    await t.test(relative, t => {
      const f = fixture(t); f.persona.relationshipFiles.member = relative; f.save();
      assert.throws(() => personaFiles(f.repo, f.state), /invalid_persona_role_path/u);
    });
  }
  await t.test('symlink to an external relationship', t => {
    const f = fixture(t), file = path.join(f.repo, f.persona.relationshipFiles.member);
    fs.writeFileSync(path.join(f.root, 'private.md'), 'PRIVATE'); fs.unlinkSync(file);
    fs.symlinkSync(path.join(f.root, 'private.md'), file);
    assert.throws(() => personaFiles(f.repo, f.state), /persona_role_symlink_rejected/u);
  });
});

test('Unresolved placeholders and empty relationship content fail before projection', async t => {
  for (const value of ['{{用户名}}是我的朋友', '   \n']) await t.test(JSON.stringify(value), t => {
    const f = fixture(t); fs.writeFileSync(path.join(f.repo, f.persona.relationshipFiles.member), value);
    assert.throws(() => personaFiles(f.repo, f.state), /invalid_persona_role_content/u);
  });
});

test('Owner template drift is explicit and replacement text is literal', async t => {
  for (const content of ['NO_EXPECTED_HEADER', '{{PERSONA_INTRO}}\n{{PERSONA_INTRO}}']) {
    await t.test(content.slice(0, 20), t => {
      const f = fixture(t); fs.writeFileSync(path.join(f.repo, 'scripts/fusion/templates/AGENTS.md'), content);
      assert.throws(() => personaFiles(f.repo, f.state), /persona_agents_intro_marker_mismatch/u);
    });
  }
  await t.test('literal dollar replacement', t => {
    const f = fixture(t); f.persona.agentsIntro = 'LITERAL $& $`'; f.save();
    assert(personaFiles(f.repo, f.state).files.get(path.join(f.state, 'workspace/AGENTS.md')).includes('LITERAL $& $`'));
  });
  await t.test('empty, placeholder and non-string intro are invalid', async t => {
    for (const value of ['', '   \n', '带占位符 {{用户名}}', 42]) await t.test(JSON.stringify(value), t => {
      const f = fixture(t); f.persona.agentsIntro = value; f.save();
      assert.throws(() => personaFiles(f.repo, f.state), /invalid_persona_agents_intro/u);
    });
  });
});

test('Current sources fit native per-file budgets and identify kurumi consistently', t => {
  const f = fixture(t), projected = personaFiles(f.repo, f.state).files;
  for (const [file, text] of projected) {
    assert(text.length < (file.endsWith('/USER.md') ? 4000 : 20000), `bootstrap budget ${file}`);
    assert(!/\{\{[^}]*\}\}/u.test(text), `placeholder ${file}`);
    if (file.endsWith('/IDENTITY.md')) assert.match(text, /Name: kurumi/u);
  }
  const ownerRules = projected.get(path.join(f.state, 'workspace/AGENTS.md'));
  assert(ownerRules.includes('你叫 kurumi，性格以SOUL.md为准'));
  assert(!ownerRules.includes('当前临时使用SOUL.md中的小鲸鱼'));
});

test('Owner USER points facts to continuity memory, not the MEMORY.md notice', t => {
  const f = fixture(t), user = personaFiles(f.repo, f.state).files.get(path.join(f.state, 'workspace/USER.md'));
  assert(!user.includes('MEMORY.md'), 'P2 MEMORY.md holds only a notice');
  assert(user.includes('kurumi_memory') && user.includes('KURUMI_PERSONAL_MEMORY_V2'));
});

test('Owner file scope follows managed config without entering member prompts', t => {
  const f = fixture(t), file = path.join(f.repo, 'config/runtime.config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const exec = cfg.plugins.entries['kurumi-host-control'].config.exec;
  const extra = ['/tmp/OWNER_DOWNLOAD_SCOPE/中文 空格', '/tmp/OWNER_DOC_SCOPE/引号"和$&'];
  exec.workdir = extra[0];
  fs.writeFileSync(file, JSON.stringify(cfg));
  const projected = personaFiles(f.repo, f.state).files;
  const owner = projected.get(path.join(f.state, 'workspace/AGENTS.md'));
  assert(owner.includes('host-guard') && owner.includes('L3'));
  assert(owner.includes(JSON.stringify(exec.workdir)));
  assert(!owner.includes('<!-- owner-exec-scope -->'));
  for (const id of [MEMBER, OTHER]) {
    const payload = [...projected].filter(([name]) => name.includes(`/users/${id}/`)).map(([, text]) => text).join('\n');
    assert(!payload.includes('OWNER_DOWNLOAD_SCOPE') && !payload.includes('OWNER_DOC_SCOPE'));
  }
  exec.workdir = '/tmp/DEFAULT_SCOPE';
  fs.writeFileSync(file, JSON.stringify(cfg));
  assert(!personaFiles(f.repo, f.state).files.get(path.join(f.state, 'workspace/AGENTS.md')).includes('OWNER_DOC_SCOPE'));
});

test('Missing scope marker and malformed scope fail before persona files are written', t => {
  const f = fixture(t), file = path.join(f.repo, 'scripts/fusion/templates/AGENTS.md');
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, original.replace('<!-- owner-exec-scope -->', ''));
  assert.throws(() => personaFiles(f.repo, f.state), /persona_exec_scope_marker_mismatch/u);
  fs.writeFileSync(file, original);
  const configFile = path.join(f.repo, 'config/runtime.config.json');
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  cfg.plugins.entries['kurumi-host-control'].config.exec.mode = 'invalid';
  fs.writeFileSync(configFile, JSON.stringify(cfg));
  assert.throws(() => personaFiles(f.repo, f.state), /invalid_persona_exec_scope/u);
  assert(!fs.existsSync(f.state));
});

test('Projection destination symlinks cannot redirect persona writes', t => {
  const f = fixture(t), outside = path.join(f.root, 'outside'); fs.mkdirSync(outside);
  fs.mkdirSync(f.state); fs.symlinkSync(outside, path.join(f.state, 'workspace'));
  assert.throws(() => applyPersonaFile(path.join(f.state, 'workspace/SOUL.md'), 'X'), /workspace_symlink_rejected/u);
  assert(!fs.existsSync(path.join(outside, 'SOUL.md')));
});

test('All seven validated skills project verbatim to owner only, including isolated model personas', t => {
  const f = fixture(t), projected = personaFiles(f.repo, f.state);
  assert.equal(projected.ownerSkillCount, 7);
  assert.deepEqual([...ownerWorkspaceSkills(f.repo).keys()], skillNames);
  const config = JSON.parse(fs.readFileSync(path.join(f.repo, 'config/runtime.config.json'), 'utf8'));
  const isolated = path.join(f.root, 'isolated-model');
  syntheticPersona({repo: f.repo, root: isolated, config, policy: f.policy, userFile: 'SYNTHETIC_ONLY'});
  for (const name of skillNames) {
    const original = fs.readFileSync(path.join(f.repo, 'skills', name, 'SKILL.md'), 'utf8');
    assert.equal(projected.files.get(path.join(f.state, 'workspace/skills', name, 'SKILL.md')), original);
    for (const prefix of ['persona-source/skills', 'workspace/skills']) {
      assert.equal(fs.readFileSync(path.join(isolated, prefix, name, 'SKILL.md'), 'utf8'), original);
    }
  }
  for (const id of [MEMBER, OTHER]) {
    const workspace = path.join(f.state, 'users', id, 'workspace');
    assert([...projected.files.keys()].every(file => !file.startsWith(path.join(workspace, 'skills') + path.sep)));
    assert(!fs.existsSync(path.join(isolated, 'users', id, 'workspace/skills')));
    assert(!fs.readFileSync(path.join(isolated, 'users', id, 'workspace/AGENTS.md'), 'utf8').includes('kurumi-host-admin'));
  }
});

test('Diff is read-only; apply atomically updates and prunes managed skills, preserving user files', t => {
  const f = fixture(t), skills = path.join(f.state, 'workspace/skills'), lines = [];
  const put = (relative, text) => {
    const file = path.join(f.state, relative);
    fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, text);
    return file;
  };
  const obsolete = put('workspace/skills/kurumi-obsolete/SKILL.md', 'OLD');
  const custom = put('workspace/skills/custom-plugin/SKILL.md', 'USER SKILL');
  const sibling = put('workspace/skills/kurumi-with-assets/SKILL.md', 'OLD');
  const asset = put('workspace/skills/kurumi-with-assets/user.txt', 'USER ASSET');
  const member = put(`users/${MEMBER}/workspace/skills/custom-plugin/SKILL.md`, 'MEMBER SKILL');
  fs.symlinkSync(path.dirname(custom), path.join(skills, 'custom-link'));
  const log = line => lines.push(line);
  const preview = syncPersona(f.repo, f.state, {diff: true, log});
  assert.equal(preview.changes.length, 19);
  assert.deepEqual(preview.stale, [obsolete, sibling]);
  assert(lines.includes('STALE workspace/skills/kurumi-obsolete/SKILL.md'));
  assert(!fs.existsSync(path.join(f.state, 'workspace/AGENTS.md')));
  assert.equal(fs.readFileSync(obsolete, 'utf8'), 'OLD');
  const applied = syncPersona(f.repo, f.state, {apply: true, log});
  assert.deepEqual(applied.stale, preview.stale);
  assert(!fs.existsSync(obsolete));
  assert(!fs.existsSync(path.dirname(obsolete)), 'empty managed directory is pruned');
  assert(!fs.existsSync(sibling));
  for (const [file, expected] of [[custom, 'USER SKILL'], [asset, 'USER ASSET'], [member, 'MEMBER SKILL']]) {
    assert.equal(fs.readFileSync(file, 'utf8'), expected);
  }
  assert(fs.lstatSync(path.join(skills, 'custom-link')).isSymbolicLink());
  assert.equal(syncPersona(f.repo, f.state, {log}).drift, 0);
  const name = skillNames[0], target = path.join(skills, name, 'SKILL.md');
  fs.writeFileSync(target, 'DRIFT');
  assert.deepEqual(syncPersona(f.repo, f.state, {apply: true, log}).changes, [target]);
  assert.equal(fs.readFileSync(target, 'utf8'), fs.readFileSync(path.join(f.repo, 'skills', name, 'SKILL.md'), 'utf8'));
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert(!fs.readdirSync(path.dirname(target)).some(file => file.includes('.tmp.')));
  fs.unlinkSync(path.join(f.repo, 'skills', name, 'SKILL.md'));
  fs.rmdirSync(path.join(f.repo, 'skills', name));
  assert.deepEqual(staleManagedSkillPaths(f.repo, f.state), [target]);
  assert.deepEqual(syncPersona(f.repo, f.state, {apply: true, log}).stale, [target]);
  assert(!fs.existsSync(target));
  assert.equal(fs.readFileSync(custom, 'utf8'), 'USER SKILL');
});

test('Missing skills root supports an empty managed set without projecting member skills', t => {
  const f = fixture(t);
  fs.renameSync(path.join(f.repo, 'skills'), path.join(f.root, 'saved-skills'));
  assert.equal(personaFiles(f.repo, f.state).files.size, 12);
  assert.equal(ownerWorkspaceSkills(f.repo).size, 0);
});

test('Invalid or unfinished skill metadata aborts apply before any persona writes', async t => {
  const name = skillNames[0];
  for (const text of ['# No frontmatter', `---\nname: ${name}\n---\nBODY`,
    '---\nname: kurumi-wrong\ndescription: valid\n---\nBODY',
    `---\nname: ${name}\ndescription: \"unterminated\n---\nBODY`,
    `---\nname: ${name}\ndescription: [not a string]\n---\nBODY`,
    `---\nname: ${name}\ndescription: \"\"\n---\nBODY`,
    `---\nname: ${name}\ndescription: valid\ndescription: duplicate\n---\nBODY`,
    `---\nname: ${name}\ndescription: \"{{unfinished}}\"\n---\nBODY`,
    `---\nname: ${name}\ndescription: valid\n---\n{{unfinished\nbody}}`]) {
    await t.test(text.slice(0, 65), t => {
      const f = fixture(t);
      fs.writeFileSync(path.join(f.repo, 'skills', name, 'SKILL.md'), text);
      assert.throws(() => syncPersona(f.repo, f.state, {apply: true, log() {}}), /invalid_persona_skill_(frontmatter|content)/u);
      assert(!fs.existsSync(f.state));
    });
  }
  await t.test('missing SKILL.md', t => {
    const f = fixture(t); fs.unlinkSync(path.join(f.repo, 'skills', name, 'SKILL.md'));
    assert.throws(() => personaFiles(f.repo, f.state), /invalid_persona_skill_file/u);
  });
});

test('Skill source and destination symlinks, including stale or dangling links, fail closed', async t => {
  for (const relative of ['skills', `skills/${skillNames[0]}`, `skills/${skillNames[0]}/SKILL.md`]) {
    await t.test('source ' + relative, t => {
      const f = fixture(t), file = path.join(f.repo, relative), saved = path.join(f.root, 'saved');
      fs.renameSync(file, saved); fs.symlinkSync(saved, file);
      assert.throws(() => personaFiles(f.repo, f.state), /persona_skill_symlink_rejected/u);
      assert(!fs.existsSync(f.state));
    });
  }
  for (const relative of ['workspace/skills', `workspace/skills/${skillNames[0]}`,
    `workspace/skills/${skillNames[0]}/SKILL.md`, 'workspace/skills/kurumi-obsolete/SKILL.md']) {
    await t.test('destination ' + relative, t => {
      const f = fixture(t), file = path.join(f.state, relative), outside = path.join(f.root, 'outside');
      fs.mkdirSync(outside);
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.symlinkSync(file.endsWith('SKILL.md') ? path.join(outside, 'missing') : outside, file);
      assert.throws(() => syncPersona(f.repo, f.state, {apply: true, log() {}}), /workspace_symlink_rejected/u);
      assert(!fs.existsSync(path.join(f.state, 'workspace/SOUL.md')), 'validation precedes all writes');
      assert.deepEqual(fs.readdirSync(outside), [], 'no directories or files created through link');
    });
  }
});
