// Detached plugin-apply supervisor. CLI restarts the selected user service; unit tests inject all effects.
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {runPluginApply} from '../packages/host-control/plugin-apply.js';

export async function main(args) {
  const options = JSON.parse(args[0]);
  process.env.OPENCLAW_STATE_DIR = options.stateRoot;
  process.env.OPENCLAW_CONFIG_PATH = path.join(options.stateRoot, 'openclaw.json');
  // Let the confirmed caller persist its scheduled receipt before restart.
  await delay(1000);
  const result = await runPluginApply(options);
  return result.ok || result.recovered ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  }, error => {
    console.error(error?.message ?? error);
    process.exitCode = 1;
  });
}
