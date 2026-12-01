// Consistent backup of the fusion system into /home/afrangry/kurumi-backups/<stamp>-<label>.
//
// Why VACUUM INTO rather than copying files:
//   the runtime keeps SQLite databases open in WAL mode while the gateway runs. Copying a live
//   database can capture a torn snapshot. `VACUUM INTO` reads one consistent transaction, so the
//   backup is valid without stopping the service.
//
// What is captured:
//   git/     bundles of every branch and tag (source history, including uncommitted-free refs)
//   patches/ uncommitted tracked changes, so the backup is not silently lossy
//   config/  runtime config + credential plane + systemd units (mode 600)
//   state/   consistent snapshots of every Fusion SQLite database + channel/agent JSON state
// KnowledgeMap and DSH are independent projects: their source, data and installations are outside
// this backup. Fusion-owned API settings/tokens and coding pilot state are captured.
//   meta/    git state, service state, versions, sizes
//   MANIFEST.sha256 over everything
//
// Usage:
//   node scripts/fusion/backup-state.mjs                 # labelled "manual"
//   node scripts/fusion/backup-state.mjs --label pre-x   # labelled "pre-x"
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {serviceLease,installBackupExitHandlers} from './lib/backup-service.mjs';
import {captureWorkingTree} from './lib/working-tree-backup.mjs';
import { REPO_ROOT, STATE_DIR } from './lib/runtime-paths.mjs';

import {BACKUP_ROOT,PILOT_ROOT,SDK_ROOT,EXEC_FENCE_ROOT,SKIP_RUNTIME,skippedRuntime,discoverDatabases,ensureArtifact} from './lib/backup-layout.mjs';
import {assertOpenClawRelease,OPENCLAW_RELEASE} from './lib/openclaw-release.mjs';
import {externalRuntimeAssets,captureConnectorCredentials} from './lib/external-runtime-assets.mjs';
const argv = process.argv.slice(2);
const labelIdx = argv.indexOf('--label');
const label = (labelIdx >= 0 ? argv[labelIdx + 1] : 'manual') || 'manual';
if(!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}$/.test(label))throw Error('Invalid backup label');
const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
const dest = path.join(BACKUP_ROOT, `${stamp}-${label}`);

if (fs.existsSync(dest)) throw new Error(`Backup already exists, refusing to overwrite: ${dest}`);
for (const d of ['git', 'patches', 'config', 'state', 'meta', 'external']) {
  fs.mkdirSync(path.join(dest, d), { recursive: true, mode: 0o700 });
}

// Flush signal callbacks between bounded collection steps; an interrupted run keeps INCOMPLETE.json.
const log = (m) => console.log(`  ${m}`);
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer:128*1024*1024, ...opts });

// Every failure is recorded and turns into a non-zero exit at the end. A backup that silently
// skipped a database or a repository used to still finish "successfully", which is worse than
// failing loudly: the recovery point would look valid while missing material.
// Declared BEFORE the quiesce block below, which needs to report a failed stop.
const failures = [];
const fail = (what, detail) => {
  failures.push(`${what}: ${detail}`);
  console.error(`  FAIL ${what}: ${detail}`);
};
// Recorded in EXPECTED.json so a restore can tell what non-git working-tree state was captured.
const binaryCaptured = []; // Legacy metadata field; v2 tracked binaries live in the Git patch.

// A durable marker survives SIGKILL/power loss. Such a directory is never a valid restore point.
const incomplete=path.join(dest,'INCOMPLETE.json');
const record=data=>fs.writeFileSync(incomplete,JSON.stringify({createdAt:new Date().toISOString(),...data},null,2),{mode:0o600});
record({phase:'collecting'});
const QUIESCE=argv.includes('--quiesce');
const lease=serviceLease({record});
const removeHandlers=installBackupExitHandlers(lease,{onFailure:e=>console.error('Backup interrupted:',e.message)});
const lock=path.join(BACKUP_ROOT,'.backup.lock');
fs.mkdirSync(lock,{mode:0o700});
fs.writeFileSync(path.join(lock,'owner.json'),JSON.stringify({pid:process.pid,dest}),{mode:0o600});
const releaseLock=()=>{try{const owner=JSON.parse(fs.readFileSync(path.join(lock,'owner.json')));if(owner.pid===process.pid&&owner.dest===dest)fs.rmSync(lock,{recursive:true});}catch{}};
process.once('exit',releaseLock);
try {
// Dependencies are immutable inputs; hash/archive before stopping writers to keep downtime short.
assertOpenClawRelease(SDK_ROOT);
const pythonRoot=STATE_DIR+'/venvs/paper-translation';
const pythonVersion=sh(pythonRoot+'/bin/python',['-c','import platform;print(platform.python_version())']).stdout?.trim();
if(!/^\d+\.\d+\.\d+$/.test(pythonVersion??''))throw Error('Paper Python environment unavailable');
const fencePackage=JSON.parse(fs.readFileSync(EXEC_FENCE_ROOT+'/package.json'));
if(fencePackage.name!=='@deepseek-ai/node-addon-system-linux-x64')throw Error('Unrecognized execution fence dependency');
const artifacts=[];
const externalRuntime=externalRuntimeAssets(JSON.parse(fs.readFileSync(STATE_DIR+'/openclaw.json')));
for(const [kind,version,source] of [['openclaw',OPENCLAW_RELEASE.version,SDK_ROOT],['paper-python',pythonVersion,pythonRoot],['exec-fence',fencePackage.version,EXEC_FENCE_ROOT],...externalRuntime.assets.map(a=>[a.kind,a.version,a.source])]){
 artifacts.push(ensureArtifact(kind,version,source));log('immutable dependency captured: '+kind+' '+version);await new Promise(setImmediate);
}
if(QUIESCE)lease.stop();
await new Promise(setImmediate);
const untrackedCaptured = [];

// ---------------------------------------------------------------- git bundles
const REPOS = [['kurumi-fusion', REPO_ROOT]];
for (const [name, dir] of REPOS) {
  const out = path.join(dest, 'git', `${name}.bundle`);
  const r = sh('git', ['-C', dir, 'bundle', 'create', out, '--all']);
  if (r.status !== 0) {
    fail(`git bundle ${name}`, r.stderr?.trim() || `git exit ${r.status}`);
    continue;
  }
  fs.chmodSync(out, 0o600);
  log(`bundle ${name}: ${(fs.statSync(out).size / 1048576).toFixed(1)} MiB  (${dir})`);

  untrackedCaptured.push(...captureWorkingTree(dir,path.join(dest,'patches'),name));
  await new Promise(setImmediate);
}
// ---------------------------------------------------------------- config plane
const CFG = path.join(dest, 'config');
const runtimeConfig=JSON.parse(fs.readFileSync(`${STATE_DIR}/openclaw.json`));
if(JSON.stringify(externalRuntimeAssets(runtimeConfig))!==JSON.stringify(externalRuntime))throw Error('Connector configuration changed during backup');
captureConnectorCredentials(externalRuntime,dest);
const sharedBusiness=runtimeConfig.plugins?.entries?.['personal-reminder-list']?.config;
const externalBusiness=sharedBusiness?.dataSource==='knowledgemap'?{
 name:'KnowledgeMap',baseUrl:sharedBusiness.bridgeBaseUrl,databaseCaptured:false,
 tokenCaptured:fs.existsSync(sharedBusiness.bridgeTokenFile),
 recovery:'Independent service; Fusion captures API settings and its token only. No KnowledgeMap database/source restore is performed.'
}:null;
const copies = [
  [`${STATE_DIR}/openclaw.json`, 'openclaw.json'],
  [`${STATE_DIR}/runtime-env.json`, 'runtime-env.json'],
  [`${STATE_DIR}/http-token`, 'http-token'],
  [`${STATE_DIR}/ws-token`, 'ws-token'],
  [`${STATE_DIR}/config-journal-fingerprint.key`, 'config-journal-fingerprint.key'],
  [`${STATE_DIR}/projects.json`, 'projects.json'],
  [`${STATE_DIR}/plugins/package.json`, 'plugins.package.json'],
  [`${STATE_DIR}/plugins/package-lock.json`, 'plugins.package-lock.json'],
  [`${REPO_ROOT}/config/runtime.config.json`, 'repo-runtime.config.json'],
  [`${REPO_ROOT}/config/access-control.json`, 'repo-access-control.json'],
  ...(externalBusiness?[[sharedBusiness.bridgeTokenFile,'knowledgemap-assistant-token']]:[])
];
if(externalBusiness&&!externalBusiness.tokenCaptured)fail('KnowledgeMap credential','configured token file missing');
fs.writeFileSync(path.join(dest,'meta/external-business.json'),JSON.stringify(externalBusiness),{mode:0o600});
const externalServices=[
 {name:'KnowledgeMap',sourceCaptured:false,databaseCaptured:false,credentialScope:'Fusion API token only'},
 {name:'DeepSeek Harness',installationCaptured:false,credentialsCaptured:false,interfaceConfigCaptured:true}
];
fs.writeFileSync(path.join(dest,'meta/external-services.json'),JSON.stringify(externalServices,null,2)+'\n',{mode:0o600});
for (const [src, name] of copies) {
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(CFG, name));
    fs.chmodSync(path.join(CFG, name), 0o600);
  }
}
const unitDir = path.join(CFG, 'systemd');
fs.mkdirSync(unitDir, { recursive: true, mode: 0o700 });
for (const src of ['kurumi-fusion','snowluma','snowluma-qq','qq-bridge','openclaw-gateway'].map(name=>'/home/afrangry/.config/systemd/user/'+name+'.service')) {
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(unitDir, path.basename(src)));
}
log(`config: ${fs.readdirSync(CFG).length} entries + ${fs.readdirSync(unitDir).length} unit(s)`);

// ---------------------------------------------------------------- consistent DBs
const STATE_OUT = path.join(dest, 'state', 'runtime');
const dbs=[...discoverDatabases(STATE_DIR),...discoverDatabases(PILOT_ROOT)].sort();
let ok = 0;
for (const src of dbs) {
  const out = path.join(STATE_OUT, src.replace(/^\//, ''));
  fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  try {
    const db = new DatabaseSync(src, { readOnly: true });
    db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
    db.close();
    ok++;
    await new Promise(setImmediate);
  } catch (e) {
    // A failed snapshot is a hard failure: the backup would silently lack a database.
    fail(`sqlite snapshot ${src}`, e.message);
  }
}
if (!dbs.length) fail('sqlite snapshot', 'no databases found under the runtime directory');
log(`databases: ${ok}/${dbs.length} consistent snapshots`);

// ------------------------------------------------- non-database runtime state
//
// This used to be an allowlist of four directories (channel, agents, migration, projects), which
// silently dropped live material: workspace/ (MEMORY.md, SOUL.md, USER.md, IDENTITY.md, AGENTS.md),
// project-checks/, research-workspace/, research-cache/, source-snapshots/, code-workspace/,
// media/ and plugin-skills/. An allowlist fails open — anything new is omitted without a word.
//
// It is now the inverse: copy EVERY top-level entry except an explicit, justified skip list, so a
// newly added runtime directory is captured by default. Databases are excluded here because they
// are snapshotted consistently above.
const SKIP_TOP_LEVEL = SKIP_RUNTIME;
const stateCopyRoot = STATE_OUT.replace(/\/runtime$/, '');
const copied = [];
for (const e of fs.readdirSync(STATE_DIR, { withFileTypes: true })) {
  if (skippedRuntime(e.name)) continue;
  // Host-specific credential material lives under config/ instead.
  if (['openclaw.json', 'runtime-env.json', 'http-token', 'ws-token', 'config-journal-fingerprint.key'].includes(e.name)) continue;
  await new Promise(setImmediate);
  const src = path.join(STATE_DIR, e.name);
  const rel = e.name;
  const out = path.join(stateCopyRoot, rel) + (e.isDirectory() ? '/' : '');
  if (e.isDirectory()) {
    const r = sh('rsync', ['-a', '--exclude=*.sqlite*', '--exclude=*.db', '--exclude=*.db-wal', '--exclude=*.db-shm', '--exclude=*.log', '--exclude=/proactive/trace.jsonl*', '--exclude=node_modules', '--exclude=__pycache__', '--exclude=.cache', `${src}/`, out]);
    if (r.status !== 0) fail(`state copy ${rel}`, r.stderr?.trim() || `rsync exit ${r.status}`);
    else copied.push(rel);
  } else if (/\.(sqlite|db)(?:-(?:wal|shm))?$/.test(e.name)) {
    continue; // already snapshotted
  } else {
    try {
      fs.copyFileSync(src, path.join(stateCopyRoot, rel));
      fs.chmodSync(path.join(stateCopyRoot, rel), 0o600);
      copied.push(rel);
    } catch (err) {
      fail(`state copy ${rel}`, err.message);
    }
  }
}
log(`runtime state copied (fail-safe, everything except skips): ${copied.sort().join(' ')}`);
for (const skipped of SKIP_TOP_LEVEL) if (fs.existsSync(path.join(STATE_DIR, skipped))) log(`  skipped by design: ${skipped}`);

// The coding pilot is the sole approved external writable project. Preserve its own Git and
// current control state, not generated DSH sessions. Its database was snapshotted above.
const pilotOut=path.join(dest,'external/pilot');
fs.mkdirSync(pilotOut,{recursive:true,mode:0o700});
const pilotCopy=sh('rsync',['-a','--exclude=*.sqlite*','--exclude=*.db*','--exclude=node_modules','--exclude=__pycache__',PILOT_ROOT+'/',pilotOut+'/']);
if(pilotCopy.status!==0)fail('coding pilot copy','rsync failed');

// Material that must exist for a restore to be usable. Missing entries are hard failures.
// Paths are relative to the backup root: database snapshots keep their absolute layout under
// state/runtime/, while copied runtime directories sit directly under state/.
const runtimeEntries = JSON.parse(fs.readFileSync(`${STATE_DIR}/openclaw.json`)).plugins?.entries;
const REQUIRED = [
  ...externalRuntime.credentials.map(c=>[c.backup,'dedicated production connector credential']),
  ...((runtimeEntries?.['kurumi-host-control']??runtimeEntries?.['kurumi-qq'])?.config?.proactive?.enabled
    ? [['state/runtime/home/afrangry/.openclaw-fusion/state/proactive/proactive.sqlite','N3 control, delivery and self-record database']] : []),
  ['external/pilot/source/.git/HEAD','coding pilot repository'],
  ['state/runtime/'+PILOT_ROOT.replace(/^\//,'')+'/state/coding.sqlite','coding control database'],
  ...(runtimeEntries?.['personal-reminder-list']?.enabled
    ? [['state/runtime/home/afrangry/.openclaw-fusion/state/personal-reminder-list/list.sqlite', 'reminder-list database']] : []),
  ['state/runtime/home/afrangry/.openclaw-fusion/state/openclaw.sqlite', 'core state database'],
  ['state/runtime/home/afrangry/.openclaw-fusion/state/personal-reminders/reminders.sqlite', 'reminders database'],
  ['state/runtime/home/afrangry/.openclaw-fusion/state/personal-weather/weather.sqlite', 'Profile/planning database'],
  ['state/runtime/home/afrangry/.openclaw-fusion/channel/channel.sqlite', 'channel ledger'],
  ['state/runtime/home/afrangry/.openclaw-fusion/agents/main/agent/openclaw-agent.sqlite', 'main agent database'],
  ['state/runtime/home/afrangry/.openclaw-fusion/workspace/.kurumi-memory/state.sqlite', 'personal memory continuity database'],
  ['state/workspace/MEMORY.md', 'long-term memory'],
  ['state/workspace/SOUL.md', 'persona'],
  ['state/workspace/AGENTS.md', 'behaviour rules'],
  ['state/workspace/IDENTITY.md', 'role identity'],
  ['state/workspace/USER.md', 'owner profile'],
  ['state/channel/stickers.json', 'sticker catalogue'],
  ['config/openclaw.json', 'runtime config'],
  ['config/runtime-env.json', 'credential plane']
];
for (const [rel, why] of REQUIRED) {
  if (!fs.existsSync(path.join(dest, rel))) fail(`required ${rel}`, `${why} missing from backup`);
}
log(`required-content check: ${REQUIRED.length} entries`);

// ---------------------------------------------------------------- metadata + manifest
const meta = [];
meta.push(`# Fusion backup ${stamp}-${label}`);
meta.push(`# host ${sh('hostname').stdout?.trim()}  node ${process.version}`);
for (const [name, dir] of REPOS) {
  if (!fs.existsSync(path.join(dir, '.git'))) continue;
  meta.push(`\n## ${name} (${dir})`);
  meta.push(`HEAD      ${sh('git', ['-C', dir, 'rev-parse', 'HEAD']).stdout?.trim()}`);
  meta.push(`branch    ${sh('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD']).stdout?.trim()}`);
  meta.push(`branches  ${sh('git', ['-C', dir, 'branch', '--format=%(refname:short)']).stdout?.trim().split('\n').join(' ')}`);
  meta.push(`remotes   ${sh('git', ['-C', dir, 'remote', '-v']).stdout?.trim().split('\n').join(' | ')}`);
  meta.push(`status    ${sh('git', ['-C', dir, 'status', '--porcelain=v1']).stdout?.trim() || '(clean)'}`);
}
for (const u of ['kurumi-fusion', 'snowluma', 'snowluma-qq', 'qq-bridge', 'openclaw-gateway']) {
  meta.push(`service ${u}: active=${sh('systemctl', ['--user', 'is-active', u]).stdout?.trim()} enabled=${sh('systemctl', ['--user', 'is-enabled', u]).stdout?.trim()}`);
}
meta.push(`\nsqlite snapshots: ${ok}/${dbs.length}`);
fs.writeFileSync(path.join(dest, 'meta', 'backup-meta.txt'), meta.join('\n') + '\n', { mode: 0o600 });

const files = [];
const collect = (dir, base = '') => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(dir, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    // A symlink to a directory reports isDirectory() === false here; record it as a link rather
    // than trying to read it as a file.
    if (e.isSymbolicLink()) {
      files.push(rel);
      continue;
    }
    if (e.isDirectory()) collect(p, rel);
    else if (!['MANIFEST.sha256','INCOMPLETE.json'].includes(e.name)) files.push(rel);
  }
};
collect(dest);
const lines = files.map((rel) => {
  const full = path.join(dest, rel);
  const st = fs.lstatSync(full);
  const h = st.isSymbolicLink()
    ? createHash('sha256').update(`symlink:${fs.readlinkSync(full)}`).digest('hex')
    : createHash('sha256').update(fs.readFileSync(full)).digest('hex');
  return `${h}  ${rel}`;
});
fs.writeFileSync(path.join(dest, 'MANIFEST.sha256'), lines.join('\n') + '\n', { mode: 0o600 });

// Expected-content record: what this backup is REQUIRED to contain, written independently of what
// was actually collected. The verifier compares against this instead of just hashing whatever
// happens to be present, so a missing required item cannot pass as "all files verified".
const expected = {
  formatVersion:3,
  scope:'fusion-only',
  approvedRelease:OPENCLAW_RELEASE,
  artifacts,
  externalRuntime,
  externalRoots:{pilot:PILOT_ROOT},
  externalServices,
  label,
  stamp,
  createdAt: new Date().toISOString(),
  repositories: REPOS.map(([name, dir]) => {
    const head = sh('git', ['-C', dir, 'rev-parse', 'HEAD']).stdout?.trim();
    const branches = (sh('git', ['-C', dir, 'branch', '--format=%(refname:short)']).stdout ?? '').trim().split('\n').filter(Boolean);
    const tags = (sh('git', ['-C', dir, 'tag']).stdout ?? '').trim().split('\n').filter(Boolean);
    return { name, dir, head, branches, tags };
  }),
  databases: dbs.map((p) => p.replace(/^\//, '')),
  requiredFiles: REQUIRED.map(([rel, why]) => ({ path: rel, why })),
  collectedTopLevel: copied.sort(),
  skippedByDesign: [...SKIP_TOP_LEVEL],
  sqliteSnapshots: { ok, total: dbs.length },
  // Cross-database consistency: per-database snapshots are each internally consistent, but
  // successive VACUUM INTO calls do not share one instant. `quiesced` records whether the writer
  // WAS ACTUALLY stopped for this backup, which is what a reminder-reconciliation rollback point
  // needs. The service lease retains this fact after normal restart.
  quiesced: QUIESCE && lease.quiesced,
  workingTreeFormat: "git-binary-patch",
  externalBusiness,
  quiescedRequested: QUIESCE,
  // Non-git working-tree state that `git diff HEAD` alone would have dropped.
  untrackedCaptured,
  binaryCaptured,
  failures
};
fs.writeFileSync(path.join(dest, 'EXPECTED.json'), JSON.stringify(expected, null, 2) + '\n', { mode: 0o600 });
// EXPECTED.json is written after the manifest; add it so the manifest stays complete.
const expectedHash = createHash('sha256').update(fs.readFileSync(path.join(dest, 'EXPECTED.json'))).digest('hex');
fs.appendFileSync(path.join(dest, 'MANIFEST.sha256'), `${expectedHash}  EXPECTED.json\n`);

lease.restore();
await new Promise(setImmediate);

if (failures.length) {
  console.error(`\nbackup FAILED: ${failures.length} problem(s); this backup is NOT a valid recovery point`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  `backup ok: every required item present (cross-database consistency: ${QUIESCE ? 'quiesced' : 'concurrent — snapshots are per-database consistent only'})`
);
console.log('Fusion material only: independent KnowledgeMap and DSH projects are not captured or restored.');
fs.unlinkSync(incomplete);
} finally {
 lease.restore();
 removeHandlers();
 releaseLock();
 process.removeListener('exit',releaseLock);
}
