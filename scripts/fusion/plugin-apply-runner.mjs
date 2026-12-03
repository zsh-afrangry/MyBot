// Operator entry point. CLI restarts the selected user service; offline tests inject effects.
import {pathToFileURL} from 'node:url';
import {main} from '../../chatbot/scripts/plugin-apply.mjs';
export {readPluginSnapshot, runPluginApply} from '../../chatbot/packages/host-control/plugin-apply.js';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  }, error => {
    console.error(error?.message ?? error);
    process.exitCode = 1;
  });
}
