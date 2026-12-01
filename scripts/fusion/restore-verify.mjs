// Verify restoration into an isolated directory, including a Gateway boot with a hash-pinned SDK.
//
// Safety: this script is deliberately inert with respect to the live system.
//   - it starts only an isolated Gateway; it never touches host services or sends real QQ messages;
//   - it never starts the reminder scheduler, so no reminder can be delivered twice;
//   - it only reads the backup and writes inside --target.
//
// Design rule, learned the hard way: a check that inspects a PRODUCTION absolute path proves
// nothing about the restored copy. An earlier version assembled a partial runtime, verified
// `plugins.load.paths` against the live filesystem, and read memory through the live source — so it
// reported success while the restored copy was missing token files, the project registry, the
// plugin prefix and the research cache. Everything below is resolved INSIDE --target.
//
// Checks, in increasing order of strength:
//   1. MANIFEST.sha256 verifies for every file;
//   2. every required path recorded in EXPECTED.json is present;
//   3. git bundles are valid, clone, and match recorded HEAD/branches/tags exactly;
//   4. the uncommitted patch re-applies;
//   5. database snapshots pass integrity_check and foreign_key_check;
//   6. the runtime is FULLY assembled into --target: every runtime directory, the databases at
//      their runtime paths, and the third-party plugin prefix rebuilt from the versioned lockfile;
//   7. dependencies are installed INTO THE RESTORED REPO from its own committed lockfiles;
//   8. config plugin paths are rewritten to the restored locations and must resolve there;
//   9. memory is read using the RESTORED source, and every assembled database opens in place.
//
// Material checks alone do not prove startup. The sandbox probe boots the restored Gateway
// with inert credentials and cron disabled; QQ connects only to an in-namespace simulated OneBot.
// Live delivery is a separate acceptance.
//
// Usage:
//   node scripts/fusion/restore-verify.mjs --backup <dir> [--target <dir>] [--skip-deps]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {artifactKindsForRestore,hashFile,treeHash,discoverDatabases,extractArtifact} from './lib/backup-layout.mjs';
import {lockedPackages} from './lib/package-manifests.mjs';
import {assertOpenClawRelease} from './lib/openclaw-release.mjs';
import {newRecoveryTarget,remap,remapLinks,assertNoProduction,sandboxArgs,disablePaperRecovery,disableKnowledgeMapRecovery,disableOwnerFileRecovery,disableExternalCodingRecovery,disableProactiveRecovery,disableConnectorRecovery} from './lib/recovery-isolation.mjs';
import {carryDisabledHeartbeat,expectedAfterHeartbeatMigration,clearCopiedGatewayLeases,snapshotCronDefinitions,verifyCronMigration} from './lib/recovery-checks.mjs';

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const backup = arg('--backup');
if (!backup) throw new Error('usage: restore-verify.mjs --backup <backup-dir> [--target <dir>] [--skip-deps]');
if (!fs.existsSync(backup)) throw new Error(`backup not found: ${backup}`);
if(fs.existsSync(path.join(backup,'INCOMPLETE.json')))throw Error('Backup is incomplete or interrupted');
const target = newRecoveryTarget(arg('--target'));
const skipDeps = argv.includes('--skip-deps'); // material-only, never a runnable recovery pass
const adaptSource=arg('--adapt-source'),adaptSdk=arg('--adapt-sdk');
if(Boolean(adaptSource)!==Boolean(adaptSdk)||((adaptSource||adaptSdk)&&skipDeps))throw Error('Upgrade rehearsal requires both --adapt-source bundle and --adapt-sdk artifact, with dependencies');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer:128*1024*1024, timeout:180000, ...opts });
/** rsync whose failure is reported rather than ignored. */
const rsync = (from, to) => {
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  const r = sh('rsync', ['-a', `${from}/`, `${to}/`]);
  if (r.status !== 0) throw new Error(`rsync ${from} -> ${to} failed: ${r.stderr?.trim() || r.status}`);
};

console.log(`restoring ${backup}\n     into ${target}\n`);
fs.mkdirSync(target, { recursive: true, mode: 0o700 });

const expectedPath = path.join(backup, 'EXPECTED.json');
const expected = fs.existsSync(expectedPath) ? JSON.parse(fs.readFileSync(expectedPath, 'utf8')) : null;
const artifactKinds=artifactKindsForRestore(expected);
if(expected.scope==='fusion-only')check('independent project boundary',
 !expected.artifacts?.some(a=>a.kind==='dsh')&&!fs.existsSync(path.join(backup,'external/dsh-home'))
 &&!fs.existsSync(path.join(backup,'config/systemd/dsh-web.service')),
 'KnowledgeMap/DSH projects are outside the Fusion recovery scope');
// --- 1. manifest ----------------------------------------------------------------------
const manifestPath = path.join(backup, 'MANIFEST.sha256');
if (fs.existsSync(manifestPath)) {
  const entries = fs.readFileSync(manifestPath, 'utf8').split('\n').filter(Boolean);
  let bad = 0;
  for (const line of entries) {
    const [want, rel] = line.split(/\s{2,}/);
    if(!rel||path.isAbsolute(rel)||rel.split('/').includes('..'))throw Error('Invalid manifest path');
    const full = path.join(backup, rel);
    if (!fs.existsSync(full) && !fs.lstatSync(full,{throwIfNoEntry:false})?.isSymbolicLink()) {
      bad++;
      continue;
    }
    const st = fs.lstatSync(full);
    const got = st.isSymbolicLink()
      ? createHash('sha256').update(`symlink:${fs.readlinkSync(full)}`).digest('hex')
      : createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    if (got !== want) bad++;
  }
  check(`manifest (${entries.length} files)`, bad === 0, bad ? `${bad} mismatched` : 'all match');
} else {
  check('manifest', false, 'MANIFEST.sha256 missing');
}

// --- 2. required content --------------------------------------------------------------
if (expected?.requiredFiles?.length) {
  const missing = expected.requiredFiles.filter((r) => !fs.existsSync(path.join(backup, r.path)));
  check(`required content (${expected.requiredFiles.length} entries)`, missing.length === 0, missing.length ? `missing: ${missing.map((m) => m.path).join(', ')}` : 'all present');
  if (expected.failures?.length) check('backup recorded no failures', false, expected.failures.join('; '));
}
if (expected?.databases?.length) {
  const missingDbs = expected.databases.filter((p) => !fs.existsSync(path.join(backup, 'state/runtime', p)));
  check(`expected databases (${expected.databases.length})`, missingDbs.length === 0, missingDbs.length ? `${missingDbs.length} absent` : 'all present');
}

if(results.some(r=>!r.ok))throw Error('Backup material validation failed');
for(const rec of expected.repositories??[])if(!fs.existsSync(path.join(backup,'git',rec.name+'.bundle')))throw Error('Required repository bundle absent');
// --- 3. git bundles -------------------------------------------------------------------
const gitDir = path.join(backup, 'git');
const bundles = fs.existsSync(gitDir) ? fs.readdirSync(gitDir).filter((f) => f.endsWith('.bundle')) : [];
const clones = new Map();
for (const b of bundles) {
  const name = b.replace(/\.bundle$/, '');
  const file = path.join(gitDir, b);
  const v = sh('git', ['bundle', 'verify', file]);
  const valid = v.status === 0;
  check(`bundle ${name} valid`, valid, valid ? '' : v.stderr?.split('\n')[0]);
  if (!valid) continue;
  const clone = path.join(target, 'repos', name);
  fs.mkdirSync(path.dirname(clone), { recursive: true, mode: 0o700 });
  const c = sh('git', ['clone', '--quiet', file, clone]);
  if (c.status !== 0) {
    check(`clone ${name}`, false, c.stderr?.split('\n')[0]);
    continue;
  }
  clones.set(name, clone);
  const rec = expected?.repositories?.find((r) => r.name === name);
  const head = sh('git', ['-C', clone, 'rev-parse', 'HEAD']).stdout?.trim();
  // A bundle clone only creates a LOCAL branch for the bundle's HEAD; the rest land under
  // refs/remotes/origin/*. Counting local branches alone reports a false loss.
  const localBranches = (sh('git', ['-C', clone, 'branch', '--format=%(refname:short)']).stdout ?? '').trim().split('\n').filter(Boolean);
  const remoteBranches = (sh('git', ['-C', clone, 'branch', '-r', '--format=%(refname:short)']).stdout ?? '').trim().split('\n').filter(Boolean).map((x) => x.replace(/^origin\//, '')).filter((x) => x !== 'HEAD');
  const branches = [...new Set([...localBranches, ...remoteBranches])].sort();
  const tags = (sh('git', ['-C', clone, 'tag']).stdout ?? '').trim().split('\n').filter(Boolean).sort();
  if (!rec) {
    check(`clone ${name}`, true, `${branches.length} branch(es), ${tags.length} tag(s); no EXPECTED record`);
    continue;
  }
  const problems = [];
  if (rec.head && head !== rec.head) problems.push(`HEAD ${head} != ${rec.head}`);
  const wantBranches = [...(rec.branches ?? [])].sort();
  if (wantBranches.length && JSON.stringify(branches) !== JSON.stringify(wantBranches)) problems.push(`branches [${branches}] != [${wantBranches}]`);
  const wantTags = [...(rec.tags ?? [])].sort();
  if (wantTags.length && JSON.stringify(tags) !== JSON.stringify(wantTags)) {
    const missing = wantTags.filter((t) => !tags.includes(t));
    const extra = tags.filter((t) => !wantTags.includes(t));
    problems.push(`tags: missing [${missing}] extra [${extra}]`);
  }
  check(`clone ${name} matches expected refs`, problems.length === 0, problems.length ? problems.join('; ') : `HEAD ${head?.slice(0, 8)}, ${branches.length} branch(es), ${tags.length} tag(s)`);
}

// --- 4. uncommitted working-tree state -------------------------------------------------
// Three separate forms, because `git diff HEAD` alone covers only tracked text changes:
//   *.patch              tracked text modifications
//   *-binary-modified.tar binary modifications (a text patch cannot carry the content)
//   *-untracked.tar      untracked files (git diff HEAD does not include them at all)
const patchDir = path.join(backup, 'patches');
if (fs.existsSync(patchDir)) {
  for (const p of fs.readdirSync(patchDir).filter((f) => f.endsWith('.patch'))) {
    const repo = clones.get(p.replace(/-uncommitted\.patch$/, ''));
    if (!repo) {
      check(`patch ${p}`, false, 'no cloned repo');
      continue;
    }
    const r = sh('git', ['-C', repo, 'apply', path.join(patchDir, p)]);
    check(`patch ${p} applies`, r.status === 0, r.status === 0 ? '' : r.stderr?.split('\n')[0]);
  }

  for (const t of fs.readdirSync(patchDir).filter((f) => f.endsWith('.tar'))) {
    const repoName = t.replace(/-(untracked|binary-modified)\.tar$/, '');
    const repo = clones.get(repoName);
    if (!repo) {
      check(`archive ${t}`, false, 'no cloned repo');
      continue;
    }
    // `git apply` cannot restore these, so they were archived as files; extract them back.
    const listing = (sh('tar', ['-tf', path.join(patchDir, t)]).stdout ?? '').trim().split('\n').filter(Boolean);
    if(listing.some(p=>p.startsWith('/')||p.split('/').includes('..')))throw Error('Unsafe working-tree archive member');
    const x = sh('tar', ['-C', repo, '-xf', path.join(patchDir, t)]);
    const restored = listing.filter((rel) => fs.existsSync(path.join(repo, rel)));
    const missing = listing.filter((rel) => !fs.existsSync(path.join(repo, rel)));
    check(
      `archive ${t} restores ${listing.length} file(s)`,
      x.status === 0 && missing.length === 0,
      x.status !== 0 ? (x.stderr ?? '').split('\n')[0] : missing.length ? `missing after extract: ${missing.slice(0, 3).join(', ')}` : `${restored.length} restored`
    );
  }
}

// --- 5. database snapshots ------------------------------------------------------------
// Explicit adaptation replaces only the recovered code and SDK. The R1 input stays immutable,
// its old databases migrate in the isolated copy, and the result cannot attest a recovery point.
let adaptedHead=null;
if(adaptSource){
 const repo=clones.get('kurumi-fusion');
 const heads=sh('git',['bundle','list-heads',adaptSource]).stdout.trim().split('\n');
 const head=heads.find(x=>x.endsWith(' HEAD'))?.split(' ')[0];
 if(!head||!/^[a-f0-9]{40}$/.test(head))throw Error('Adaptation bundle must record HEAD');
 const fetch=sh('git',['-C',repo,'fetch','--no-tags',adaptSource,'HEAD']);
 const checkout=fetch.status===0?sh('git',['-C',repo,'checkout','--detach',head]):fetch;
 check('upgrade source bundle loaded',checkout.status===0);
 if(checkout.status!==0)throw Error('Adaptation source checkout failed');adaptedHead=head;
}
const snapshotRoot = path.join(backup, 'state', 'runtime');
const dbs=discoverDatabases(snapshotRoot,{skip:new Set()});
let healthy = 0;
const dbFailures = [];
for (const p of dbs) {
  try {
    const db = new DatabaseSync(p, { readOnly: true });
    const integ = Object.values(db.prepare('PRAGMA integrity_check').get())[0];
    const fk = db.prepare('PRAGMA foreign_key_check').all().length;
    db.close();
    if (integ === 'ok' && fk === 0) healthy++;
    else dbFailures.push(`${path.relative(backup, p)}: integrity=${integ} fk=${fk}`);
  } catch (e) {
    dbFailures.push(`${path.relative(backup, p)}: ${e.message}`);
  }
}
check(`database snapshots (${dbs.length})`, dbFailures.length === 0 && dbs.length > 0, dbFailures.length ? dbFailures.slice(0, 3).join('; ') : `${healthy} healthy`);

// =====================================================================================
// 6-9. Assemble the runtime completely, then load it — nothing from the live system.
// =====================================================================================
const runtime = path.join(target, 'runtime');
fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });

// 6a. EVERY directory captured under the backup's state/, not a hand-picked subset.
const backupState = path.join(backup, 'state');
const stateCopied = [];
const stateSkipped = [];
try {
  for (const e of fs.readdirSync(backupState, { withFileTypes: true })) {
    if (e.name === 'runtime') {
      stateSkipped.push('runtime (databases handled separately, placed at runtime paths)');
      continue;
    }
    if (e.isDirectory()) {
      rsync(path.join(backupState, e.name), path.join(runtime, e.name));
      stateCopied.push(e.name);
    } else {
      fs.copyFileSync(path.join(backupState, e.name), path.join(runtime, e.name));
      fs.chmodSync(path.join(runtime, e.name), 0o600);
      stateCopied.push(e.name);
    }
  }
  check('assemble: all runtime directories copied', stateCopied.length > 0, `${stateCopied.length} entr(ies): ${stateCopied.join(' ')}`);
} catch (e) {
  check('assemble: all runtime directories copied', false, e.message);
}

// 6b. Databases back to the paths the runtime expects (strip the absolute-path prefix).
// The pilot root is external to runtime. Restore it separately; never strip a guessed prefix.
rsync(path.join(backup,'external/pilot'),path.join(target,'pilot'));
if(expected.scope!=='fusion-only')rsync(path.join(backup,'external/dsh-home'),path.join(target,'dsh-home'));
const dbPlaced = [];
for (const p of dbs) {
  const original='/'+path.relative(snapshotRoot,p);
  const out=remap(original,runtime,clones.get('kurumi-fusion'));
  if(out===original||!out.startsWith(target+'/'))throw Error('Unknown database origin');
  const rel=path.relative(runtime,out);
  fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  fs.copyFileSync(p, out);
  fs.chmodSync(out, 0o600);
  dbPlaced.push(rel);
}
check('assemble: databases placed at runtime paths', dbPlaced.length === dbs.length && dbs.length > 0, `${dbPlaced.length} database(s)`);

// The copied state DB can retain the original gateway's leases. The recovery
// helper restricts cleanup to that copy and preserves unrelated lease scopes.
const clearedLeases = clearCopiedGatewayLeases(target);
check('assemble: restored gateway leases cleared', true, `${clearedLeases.gateway} gateway, ${clearedLeases.agent} agent lease(s)`);

// 6c. Config + credential plane.
let cfg = null;
try {
  cfg = JSON.parse(fs.readFileSync(path.join(backup, 'config/openclaw.json'), 'utf8'));
  if(adaptSource){
    const previous=structuredClone(cfg);
    const source=clones.get('kurumi-fusion');
    const intent=JSON.parse(fs.readFileSync(source+'/config/runtime.config.json'));
    const {compileAccessConfig}=await import('file://'+source+'/chatbot/packages/access-control/config.js');
    const canonical=compileAccessConfig(intent,JSON.parse(fs.readFileSync(source+'/config/access-control.json')));
    const {mergeRuntimeIntent}=await import('file://'+source+'/scripts/fusion/sync-config.mjs');
    cfg=mergeRuntimeIntent(canonical,cfg);
    carryDisabledHeartbeat(cfg,previous);
  }
  fs.copyFileSync(path.join(backup, 'config/openclaw.json'), path.join(runtime, 'openclaw.json'));
  check('assemble: runtime config loads', true, `${Object.keys(cfg).length} top-level keys`);
} catch (e) {
  check('assemble: runtime config loads', false, e.message);
}
for (const f of ['runtime-env.json', 'http-token', 'ws-token', 'config-journal-fingerprint.key', 'projects.json']) {
  const src = path.join(backup, 'config', f);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(runtime, f));
    fs.chmodSync(path.join(runtime, f), 0o600);
  }
}
const credFiles = ['runtime-env.json', 'http-token', 'ws-token'].filter((f) => fs.existsSync(path.join(runtime, f)));
check('assemble: token/credential files present', credFiles.length === 3, credFiles.join(', ') || 'none');


const sdk=path.join(target,'sdk/openclaw');
const release=adaptSource?JSON.parse(fs.readFileSync(clones.get('kurumi-fusion')+'/config/openclaw-release.json')):expected.approvedRelease;
if(!skipDeps){
 const destinations={'openclaw':path.dirname(sdk),'paper-python':runtime+'/venvs','dsh':target+'/dsh','exec-fence':runtime+'/tools',
  'media-python':target+'/external/media','media-speech-model':target+'/external/media/models','flyclaw':target+'/external'};
 for(const kind of artifactKinds){
  const rec=kind==='openclaw'&&adaptSdk?JSON.parse(fs.readFileSync(adaptSdk+'.json')):expected.artifacts?.find(a=>a.kind===kind);
  if(!rec||path.basename(rec.name)!==rec.name||!rec.name.endsWith('.tar.gz'))throw Error('Required immutable dependency missing');
  const archive=kind==='openclaw'&&adaptSdk?path.resolve(adaptSdk):path.join(path.dirname(backup),'artifacts',rec.name);
  if(hashFile(archive)!==rec.sha256)throw Error('Immutable dependency hash mismatch: '+kind);
  const listing=sh('tar',['-tzf',archive]);
  if(listing.status!==0||listing.stdout.split('\n').filter(Boolean).some(n=>n.startsWith('/')||n.split('/').includes('..')||!n.startsWith(rec.rootName+'/')))throw Error('Unsafe dependency archive');
  fs.mkdirSync(destinations[kind],{recursive:true,mode:0o700});
  try{extractArtifact(archive,destinations[kind]);}catch(error){throw Error('Dependency extraction failed: '+kind,{cause:error});}
  check('immutable dependency restored: '+kind,treeHash(path.join(destinations[kind],rec.rootName))===rec.treeHash);
 }
 assertOpenClawRelease(sdk,release);
 check('SDK matches approved source release',true);
}

// 6d. Third-party plugin prefix rebuilt from the versioned lockfile (not copied from production).
const pluginPrefix = path.join(runtime, 'plugins');
const manifestSrc = adaptSource?clones.get('kurumi-fusion')+'/config/plugins.package.json':path.join(backup, 'config/plugins.package.json');
const lockSrc = adaptSource?clones.get('kurumi-fusion')+'/config/plugins.package-lock.json':path.join(backup, 'config/plugins.package-lock.json');
if (skipDeps) {
  console.log('SKIP plugin installation: materials-only mode');
} else if (fs.existsSync(manifestSrc) && fs.existsSync(lockSrc)) {
  fs.mkdirSync(pluginPrefix, { recursive: true, mode: 0o700 });
  fs.copyFileSync(manifestSrc, path.join(pluginPrefix, 'package.json'));
  fs.copyFileSync(lockSrc, path.join(pluginPrefix, 'package-lock.json'));
  const r = sh('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: pluginPrefix });
  if (r.status === 0) {
    const declared = Object.keys(JSON.parse(fs.readFileSync(lockSrc, 'utf8')).packages ?? {}).filter((k) => k.startsWith('node_modules/') && !k.slice(13).includes('/node_modules/'));
    const missing = declared.filter((d) => !fs.existsSync(path.join(pluginPrefix, d)));
    check('assemble: plugin prefix rebuilt from lockfile', missing.length === 0, `${declared.length} package(s) via npm ci`);
  } else {
    check('assemble: plugin prefix rebuilt from lockfile', false, (r.stderr ?? '').split('\n')[0]);
  }
} else {
  check('assemble: plugin prefix rebuilt from lockfile', false, 'config/plugins.package*.json missing from backup');
}

// 7. Dependencies installed INTO THE RESTORED REPO from its own committed lockfiles.
const restoredRepo = clones.get('kurumi-fusion');
const packagePlan = restoredRepo ? lockedPackages(restoredRepo) : [];
const depPackages = packagePlan.map(p => p.relative);
if (skipDeps) {
  console.log('SKIP dependencies/build/Gateway: materials-only mode');
} else if (!restoredRepo) {
  check('load: restored repo dependencies installed', false, 'kurumi-fusion was not cloned');
} else {
  const depProblems = [];
  const installed = [];
  for (const rel of depPackages) {
    const dir = path.join(restoredRepo, rel);
    if (!fs.existsSync(path.join(dir, 'package-lock.json'))) {
      depProblems.push(`${rel}: no committed lockfile`);
      continue;
    }
    const r = sh('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir });
    if (r.status !== 0) depProblems.push(`${rel}: ${(r.stderr ?? '').split('\n')[0]}`);
    else installed.push(rel);
  }
  check('load: restored repo dependencies installed', depProblems.length === 0, depProblems.length ? depProblems.join('; ') : `${installed.length}/${depPackages.length} package(s) via npm ci from restored lockfiles`);
}

// Rewrite every active config tree and link; historical transcripts stay unchanged.
if(cfg&&restoredRepo){
 const fence=expected.scope==='fusion-only'?expected.artifacts.find(a=>a.kind==='exec-fence'):null;
 cfg=remap(cfg,runtime,restoredRepo,fence?{execFenceRoot:runtime+'/tools/'+fence.rootName}:{});
 disableOwnerFileRecovery(cfg);
 disableExternalCodingRecovery(cfg);
  disableProactiveRecovery(cfg);
  disableConnectorRecovery(cfg,target);
 disableKnowledgeMapRecovery(cfg,runtime);
 const registry=remap(JSON.parse(fs.readFileSync(runtime+'/projects.json')),runtime,restoredRepo);
 assertNoProduction(cfg);assertNoProduction(registry);
 fs.writeFileSync(runtime+'/projects.json',JSON.stringify(registry,null,2),{mode:0o600});
 remapLinks(runtime,runtime,restoredRepo);remapLinks(restoredRepo,runtime,restoredRepo);remapLinks(target+'/pilot',runtime,restoredRepo);
 // Legacy DSH material is disabled; Fusion-only points use an empty placeholder, never host auth.
 fs.mkdirSync(target+'/dsh-home',{recursive:true,mode:0o700});
 fs.writeFileSync(target+'/dsh-home/.credentials.yaml','{}\n',{mode:0o600});
 for(const root of [target+'/pilot/state/backend/dsh-home',target+'/dsh-home/profiles/web']){
  if(!fs.existsSync(root))continue;
  for(const name of ['cordis.patch.yml','cordis.yml']){
   const f=path.join(root,name);if(fs.existsSync(f))fs.writeFileSync(f,'[]\n',{mode:0o600});
  }
 }
 // A recovery verification copy cannot act as a live assistant, even outside the sandbox.
 cfg.cron={...cfg.cron,enabled:false};
 disablePaperRecovery(cfg,runtime);
 cfg.channels['kurumi-qq'].enabled=false;
 cfg.channels['kurumi-qq'].httpUrl='http://127.0.0.1:9';cfg.channels['kurumi-qq'].wsUrl='ws://127.0.0.1:9';
 cfg.gateway.port=18891;
 cfg.gateway.auth={mode:'token',token:'recovery-verification-only'};
 const inertEnv=Object.fromEntries(Object.keys(JSON.parse(fs.readFileSync(runtime+'/runtime-env.json'))).filter(k=>!k.toLowerCase().includes('proxy')).map(k=>[k,'recovery-disabled']));
 inertEnv.OPENCLAW_GATEWAY_TOKEN='recovery-verification-only';inertEnv.QWEATHER_API_HOST='example.invalid';
 fs.writeFileSync(runtime+'/runtime-env.json',JSON.stringify(inertEnv),{mode:0o600});
 for(const f of ['http-token','ws-token'])fs.writeFileSync(runtime+'/'+f,'recovery-disabled',{mode:0o600});
 fs.writeFileSync(runtime+'/openclaw.json',JSON.stringify(cfg,null,2),{mode:0o600});
 check('all active configuration roots remapped; delivery disabled',true);
 if(!skipDeps){
  fs.mkdirSync(restoredRepo+'/node_modules',{recursive:true});
  fs.symlinkSync(sdk,pluginPrefix+'/node_modules/openclaw');
  // Worker checks allow this immutable package prefix. Inside the namespace it is the archived
  // SDK bind mount, never the host installation. Rebuild only disposable dependency links.
  for(const project of registry.projects){
   if(!project.root.startsWith(runtime+'/projects/'))throw Error('Restored project outside recovery projects');
   if((project.readOnlyDependencies??[]).some(p=>p!=='/home/afrangry/.npm-global/lib/node_modules/openclaw'))throw Error('Unrecognized recovery dependency mount');
   fs.mkdirSync(project.root+'/node_modules',{recursive:true});
   for(const [name,to] of [['openclaw','/home/afrangry/.npm-global/lib/node_modules/openclaw'],['ws','/home/afrangry/.npm-global/lib/node_modules/openclaw/node_modules/ws']]){
    const link=project.root+'/node_modules/'+name;
    if(!fs.lstatSync(link,{throwIfNoEntry:false}))fs.symlinkSync(to,link);
   }
  }

  for(const [name,to] of [['openclaw',sdk],['ws',sdk+'/node_modules/ws']])fs.symlinkSync(to,restoredRepo+'/node_modules/'+name);
  for(const {relative: rel} of packagePlan.filter(p => p.build)){
   const build=sh('bwrap',[...sandboxArgs(target),'--chdir',restoredRepo+'/'+rel,'/usr/bin/npm','run','build']);
   check('sandbox build '+rel,build.status===0,build.status===0?'compiled':(build.stdout+build.stderr).slice(-1800));
  }
  if(results.some(r=>!r.ok))throw Error('Cannot start recovery probe: earlier check failed');
  if(adaptSource){
   const before=structuredClone(cfg);
   const cronBefore=snapshotCronDefinitions(runtime+'/state/openclaw.sqlite');
   const env=Object.entries(inertEnv).flatMap(([k,v])=>['--setenv',k,String(v)]);
   const doctor=sh('bwrap',[...sandboxArgs(target),'--setenv','OPENCLAW_STATE_DIR',runtime,'--setenv','OPENCLAW_CONFIG_PATH',runtime+'/openclaw.json','--setenv','OPENCLAW_AGENT_DIR',runtime+'/agents/main/agent',...env,'/usr/bin/node',sdk+'/openclaw.mjs','doctor','--fix','--non-interactive','--yes','--no-workspace-suggestions'],{timeout:120000});
   fs.writeFileSync(target+'/doctor.log',doctor.stdout+doctor.stderr,{mode:0o600});
   cfg=JSON.parse(fs.readFileSync(runtime+'/openclaw.json'));assertNoProduction(cfg);
   check('isolated official schema migration',doctor.status===0);
   const protectedKeys=['agents','tools','commands','bindings','plugins','channels'];
   const expectedConfig=expectedAfterHeartbeatMigration(before);
   const configProtected=protectedKeys.every(k=>isDeepStrictEqual(expectedConfig[k],cfg[k]));
   check('migration preserves authorization and plugin intent',configProtected);
   const cronProtected=verifyCronMigration(cronBefore,snapshotCronDefinitions(runtime+'/state/openclaw.sqlite'));
   check('migration preserves existing jobs and does not enable new jobs',cronProtected);
   const versions={};for(const name of fs.readdirSync(runtime+'/agents')){
    const file=runtime+'/agents/'+name+'/agent/openclaw-agent.sqlite';if(!fs.existsSync(file))continue;
    const db=new DatabaseSync(file,{readOnly:true});versions[name]=db.prepare('PRAGMA user_version').get().user_version;db.close();
   }
   fs.writeFileSync(target+'/migration-result.json',JSON.stringify({versions,configProtected,cronProtected}),{mode:0o600});
    check('all retained agent schemas reach approved version',Object.hasOwn(versions,'main')&&Object.values(versions).every(v=>v===release.agentSchemaVersion));
    if(release.stateSchemaVersion){
     const db=new DatabaseSync(runtime+'/state/openclaw.sqlite',{readOnly:true});
     const version=db.prepare('PRAGMA user_version').get().user_version;db.close();
     check('central state schema reaches approved version',version===release.stateSchemaVersion);
    }
   if(results.some(r=>!r.ok))throw Error('Upgrade migration validation failed; inspect private doctor.log');
  }
  const probe=path.join(target,'recovery-probe.mjs');
  fs.copyFileSync(fileURLToPath(new URL('./recovery-probe.mjs',import.meta.url)),probe);
  fs.mkdirSync(path.join(target,'lib'),{recursive:true,mode:0o700});
  fs.copyFileSync(fileURLToPath(new URL('./lib/recovery-checks.mjs',import.meta.url)),path.join(target,'lib/recovery-checks.mjs'));
  const result=sh('bwrap',[...sandboxArgs(target),'/usr/bin/node',probe,target,expected.scope??'legacy'],{timeout:120000});
  check('isolated Gateway startup, plugin imports and production exclusion',result.status===0,result.status===0?result.stdout.trim():(result.stderr+result.stdout).slice(-1800));
 }
}

// 9a. Memory read through the RESTORED source, not the live deployment.
const memPath = path.join(runtime, 'workspace/MEMORY.md');
const restoredStore = restoredRepo ? path.join(restoredRepo, 'chatbot/plugins/kurumi-memory/store.js') : null;
if (!fs.existsSync(memPath)) {
  check('load: restored memory readable via restored source', false, 'workspace/MEMORY.md absent');
} else if (!restoredStore || !fs.existsSync(restoredStore)) {
  check('load: restored memory readable via restored source', false, 'restored store.js not available');
} else {
  try {
    const { readMemory } = await import(`file://${restoredStore}`);
    const mem = readMemory(path.join(runtime, 'workspace'));
    const src = fs.readFileSync(memPath, 'utf8');
    // Legacy MEMORY.md embeds its revision in JSON. Continuity mode deliberately replaces
    // that file with a fixed notice and keeps the revision in the restored SQLite state.
    let srcRevision = Number(/(?:"revision"\s*:\s*)(\d+)/.exec(src)?.[1] ?? -1);
    if (srcRevision < 0) {
      const continuityDb = path.join(runtime, 'workspace/.kurumi-memory/state.sqlite');
      if (fs.existsSync(continuityDb)) {
        const db = new DatabaseSync(continuityDb, { readOnly: true });
        srcRevision = Number(db.prepare('SELECT revision FROM memory_state WHERE singleton = 1').get()?.revision ?? -1);
        db.close();
      }
    }
    check('load: restored memory readable via restored source', mem.revision === srcRevision && Array.isArray(mem.entries), `revision ${mem.revision}, ${mem.entries?.length ?? 0} entr(ies), source ${path.relative(target, restoredStore)}`);
  } catch (e) {
    check('load: restored memory readable via restored source', false, e.message);
  }
}

// 9b. Every assembled database opens in place, and the key ones have their expected tables.
const tableExpectations = {
  'state/openclaw.sqlite': ['sqlite_master'],
  'state/personal-reminders/reminders.sqlite': ['sqlite_master'],
  'state/personal-weather/weather.sqlite': ['sqlite_master'],
  'channel/channel.sqlite': ['inbound', 'outbound']
};
let opened = 0;
const openFailures = [];
for (const rel of dbPlaced) {
  const out = path.resolve(runtime, rel);
  if(!out.startsWith(target+'/'))throw Error('Assembled database outside target');
  try {
    const db = new DatabaseSync(out, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    db.close();
    opened++;
    for (const t of tableExpectations[rel] ?? []) {
      if (t !== 'sqlite_master' && !tables.includes(t)) openFailures.push(`${rel}: missing table ${t}`);
    }
  } catch (e) {
    openFailures.push(`${rel}: ${e.message}`);
  }
}
check('load: assembled databases open in place', openFailures.length === 0 && opened > 0, openFailures.length ? openFailures.slice(0, 3).join('; ') : `${opened} opened`);

// --- summary --------------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
console.log(`assembled runtime at: ${runtime}`);
console.log(`restored repo at    : ${restoredRepo ?? '(none)'}`);
console.log('No host service was changed; only an isolated Gateway probe may have run. No real QQ delivery.');
console.log('Recovery inputs: v3 backup, verifier harness and manifest-pinned dependency artifacts; isolated execution cannot see production.');
const verifierHead=sh('git',['-C',fileURLToPath(new URL('../../',import.meta.url)),'rev-parse','HEAD']).stdout?.trim()||null;
fs.writeFileSync(path.join(target,'verification.json'),JSON.stringify({backup,target,manifestHash:hashFile(manifestPath),expectedHash:hashFile(expectedPath),verifierHead,coreVersion:release.version,adaptedHead,level:adaptSource?'upgrade-rehearsal':skipDeps?'materials-only':'isolated-gateway',ok:!failed.length,results},null,2),{mode:0o600});
if (failed.length) {
  console.error('\nRESULT: restore verification FAILED');
  for (const f of failed) console.error(`  - ${f.name}: ${f.detail}`);
}
process.exit(failed.length ? 1 : 0);
