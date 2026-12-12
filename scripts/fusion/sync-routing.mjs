// Layer 2 routing compiler CLI: config/model-routing.json -> config/runtime.config.json.
// Modes:
//   --check   (default) Validate model-routing.json and verify runtime.config.json is in sync (read-only)
//   --diff    Show routing diffs between model-routing.json and runtime.config.json (read-only)
//   --apply   Atomically update routing-owned sections of config/runtime.config.json
// Contract: config/README.md
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {REPO_ROOT} from './lib/runtime-paths.mjs';
import {diffRoutingAgainstRuntime} from './lib/model-routing.mjs';

export function syncRouting({
  repoRoot = REPO_ROOT,
  args = [],
  log = console,
} = {}) {
  const argv = new Set(args);
  const DIFF = argv.has('--diff');
  const APPLY = argv.has('--apply');

  const routingFile = path.join(repoRoot, 'config/model-routing.json');
  const runtimeFile = path.join(repoRoot, 'config/runtime.config.json');
  if (!fs.existsSync(routingFile)) {
    log.error(`Missing routing table: ${routingFile}`);
    return 1;
  }
  if (!fs.existsSync(runtimeFile)) {
    log.error(`Missing runtime config: ${runtimeFile}`);
    return 1;
  }

  const routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
  const runtimeConfig = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  const {aligned, diffs, compiled} = diffRoutingAgainstRuntime(runtimeConfig, routing);

  if (DIFF) {
    for (const d of diffs) {
      log.log(`  DIFFERS  ${d.path}`);
      log.log(`            routing : ${JSON.stringify(d.desired)}`);
      log.log(`            runtime : ${JSON.stringify(d.current)}`);
    }
  }

  if (aligned) {
    log.log(`model-routing in sync with config/runtime.config.json (${Object.keys(routing.channels).length} channel(s))`);
    return 0;
  }

  if (!APPLY) {
    log.error(`model-routing DRIFT: ${diffs.length} section(s) differ between config/model-routing.json and config/runtime.config.json`);
    log.error('Run `node scripts/fusion/sync-routing.mjs --diff` to inspect, or `--apply` to compile into config/runtime.config.json.');
    return 1;
  }

  const tmp = `${runtimeFile}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(compiled, null, 2) + '\n', {flag: 'wx'});
    fs.renameSync(tmp, runtimeFile);
  } finally {
    fs.rmSync(tmp, {force: true});
  }
  log.log(`applied config/model-routing.json -> config/runtime.config.json (${diffs.length} section(s) updated)`);
  log.log('Next: run `node scripts/fusion/sync-config.mjs --diff` -> `--apply` and restart kurumi-fusion.service.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const val = flag => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  process.exitCode = syncRouting({
    repoRoot: path.resolve(val('--source') ?? REPO_ROOT),
    args,
  });
}
