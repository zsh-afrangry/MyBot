// Layer 1 credentials compiler CLI: credentials.env -> runtime-env.json & paper-credentials.json.
// Modes:
//   --init    Generate initial credentials.env (0600) from existing runtime-env.json + paper-credentials.json
//   --check   (default) Validate credentials.env and verify alignment with derived runtime files (read-only)
//   --diff    Show key-level diff & missing/invalid keys without ever printing plaintext values (read-only)
//   --apply   Atomically write runtime-env.json and narrow-injected paper-credentials.json (0600)
// Security: NEVER prints plaintext secret values to stdout/stderr. Contract: config/README.md
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {REPO_ROOT, STATE_DIR} from './lib/runtime-paths.mjs';
import {
  assertRegularPrivateFile,
  compileCredentials,
  diffSecretMaps,
  parseCredentialsEnv,
  renderInitialCredentialsEnv,
  writeFileAtomic0600,
} from './lib/credentials-compiler.mjs';
import {extractRoutingEnvRefs} from './lib/model-routing.mjs';

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  assertRegularPrivateFile(filePath);
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function readRoutingInfo(repoRoot) {
  const routingPath = path.join(repoRoot, 'config/model-routing.json');
  if (!fs.existsSync(routingPath)) {
    return {paperCredentialMap: {}, runtimeRequiredKeys: [], urlKeys: []};
  }
  const routing = JSON.parse(fs.readFileSync(routingPath, 'utf8'));
  return extractRoutingEnvRefs(routing);
}

export function syncCredentials({
  repoRoot = REPO_ROOT,
  stateRoot = STATE_DIR,
  rollbackRoot = '/home/afrangry/kurumi-backups/.working/credentials-sync',
  args = [],
  log = console,
} = {}) {
  const argv = new Set(args);
  const INIT = argv.has('--init');
  const FORCE = argv.has('--force');
  const DIFF = argv.has('--diff');
  const APPLY = argv.has('--apply');

  const masterFile = path.join(stateRoot, 'credentials.env');
  const runtimeEnvFile = path.join(stateRoot, 'runtime-env.json');
  const paperCredsFile = path.join(stateRoot, 'paper-credentials.json');

  if (INIT) {
    if (fs.existsSync(masterFile) && !FORCE) {
      log.error(`credentials.env already exists at ${masterFile}; pass --force to overwrite`);
      return 1;
    }
    const existingRuntime = readJsonIfExists(runtimeEnvFile) ?? {};
    const existingPaper = readJsonIfExists(paperCredsFile) ?? {};
    const content = renderInitialCredentialsEnv({runtimeEnv: existingRuntime, paperCredentials: existingPaper});
    writeFileAtomic0600(masterFile, content);
    const parsed = parseCredentialsEnv(content);
    log.log(`initialized ${masterFile} (mode 0600, ${parsed.keyCount} key(s), secrets not printed)`);
    return 0;
  }

  if (!fs.existsSync(masterFile)) {
    log.error(`Missing credentials master file: ${masterFile}`);
    log.error('Run `node scripts/fusion/sync-credentials.mjs --init` to bootstrap from existing runtime-env.json and paper-credentials.json.');
    return 1;
  }

  assertRegularPrivateFile(masterFile);
  const {entries, keyCount} = parseCredentialsEnv(fs.readFileSync(masterFile, 'utf8'));
  const {paperCredentialMap, runtimeRequiredKeys, urlKeys} = readRoutingInfo(repoRoot);
  const compiled = compileCredentials(entries, {paperCredentialMap, runtimeRequiredKeys, urlKeys});

  const existingRuntime = readJsonIfExists(runtimeEnvFile);
  const existingPaper = readJsonIfExists(paperCredsFile);
  const runtimeDiff = diffSecretMaps(compiled.runtimeEnv, existingRuntime ?? {});
  const paperDiff = Object.keys(paperCredentialMap).length
    ? diffSecretMaps(compiled.paperCredentials, existingPaper ?? {})
    : {aligned: true, added: [], changed: [], removed: []};

  if (DIFF || !APPLY) {
    const printDiff = (name, diff) => {
      for (const k of diff.added) log.log(`  ADDED    ${name} :: ${k}`);
      for (const k of diff.changed) log.log(`  CHANGED  ${name} :: ${k} (value hash differs)`);
      for (const k of diff.removed) log.log(`  REMOVED  ${name} :: ${k}`);
    };
    if (DIFF) {
      printDiff('runtime-env.json', runtimeDiff);
      if (Object.keys(paperCredentialMap).length) printDiff('paper-credentials.json', paperDiff);
    }
    if (compiled.missingRuntime.length) {
      log.error(`  MISSING runtime key(s) required by model-routing.json: ${compiled.missingRuntime.join(', ')}`);
    }
    if (compiled.invalidUrls.length) {
      log.error(`  INVALID URL value for key(s): ${compiled.invalidUrls.join(', ')}`);
    }
    if (compiled.missingPaper.length) {
      log.error(`  MISSING paper credential key(s): ${compiled.missingPaper.map(m => `${m.targetId}<-${m.sourceKey}`).join(', ')}`);
    }
  }

  const hasErrors = compiled.missingRuntime.length > 0 || compiled.invalidUrls.length > 0;
  if (hasErrors) {
    log.error('credentials validation failed; fix credentials.env before applying');
    return 1;
  }

  if (runtimeDiff.aligned && paperDiff.aligned) {
    log.log(`credentials in sync (${keyCount} key(s) in credentials.env -> runtime-env.json & paper-credentials.json)`);
    return 0;
  }

  if (!APPLY) {
    log.error('credentials DRIFT: run with --diff to inspect key names, or --apply to compile into runtime-env.json & paper-credentials.json');
    return 1;
  }

  fs.mkdirSync(rollbackRoot, {recursive: true, mode: 0o700});
  if (fs.existsSync(runtimeEnvFile)) {
    fs.copyFileSync(runtimeEnvFile, path.join(rollbackRoot, 'runtime-env.before.json'));
    fs.chmodSync(path.join(rollbackRoot, 'runtime-env.before.json'), 0o600);
  }
  if (fs.existsSync(paperCredsFile)) {
    fs.copyFileSync(paperCredsFile, path.join(rollbackRoot, 'paper-credentials.before.json'));
    fs.chmodSync(path.join(rollbackRoot, 'paper-credentials.before.json'), 0o600);
  }

  writeFileAtomic0600(runtimeEnvFile, JSON.stringify(compiled.runtimeEnv, null, 2) + '\n');
  if (Object.keys(paperCredentialMap).length && Object.keys(compiled.paperCredentials).length) {
    writeFileAtomic0600(paperCredsFile, JSON.stringify(compiled.paperCredentials, null, 2) + '\n');
  }

  log.log(`applied credentials.env (${keyCount} master key(s))`);
  log.log(`  runtime-env.json       : ${Object.keys(compiled.runtimeEnv).length} key(s) (+${runtimeDiff.added.length} ~${runtimeDiff.changed.length} -${runtimeDiff.removed.length})`);
  if (Object.keys(paperCredentialMap).length) {
    log.log(`  paper-credentials.json : ${Object.keys(compiled.paperCredentials).length} narrow-injected key(s) (+${paperDiff.added.length} ~${paperDiff.changed.length} -${paperDiff.removed.length})`);
  }
  log.log(`  backup                 : ${rollbackRoot}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const val = flag => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  process.exitCode = syncCredentials({
    repoRoot: path.resolve(val('--source') ?? REPO_ROOT),
    stateRoot: path.resolve(val('--runtime') ?? STATE_DIR),
    args,
  });
}
