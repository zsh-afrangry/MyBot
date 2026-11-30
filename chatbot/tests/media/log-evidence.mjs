import {execFileSync} from 'node:child_process';
import path from 'node:path';

export function readLogEvents(repo, root, runId) {
  const result = JSON.parse(execFileSync(process.execPath, [path.join(repo, 'chatbot/scripts/log-query.mjs'),
    '--runtime-root', root, '--since', 'all', '--source', 'trace-events',
    ...(runId ? ['--run-id=' + runId] : []), '--no-text', '--json'],
  {encoding: 'utf8', timeout: 10000}));
  return result.events;
}
