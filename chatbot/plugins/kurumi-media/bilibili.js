import {execFile} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {MediaError, SHORT_HOST, videoLink} from './policy.js';

const defaultWorkerPath = fileURLToPath(new URL('./python/bilibili_worker.py', import.meta.url));
const unavailable = reason => ({status: 'unavailable', reason});

export function createBilibiliConnector({pythonPath, sessionPath, account, workerPath = defaultWorkerPath,
  speechModelPath, allowWrites = false}) {
  if (![pythonPath, sessionPath, workerPath].every(value => typeof value === 'string' && path.isAbsolute(value)) || !/^[1-9][0-9]{0,19}$/u.test(account)
      || (speechModelPath !== undefined && (typeof speechModelPath !== 'string' || !path.isAbsolute(speechModelPath)))
      || typeof account !== 'string' || typeof allowWrites !== 'boolean') throw new Error('Invalid Bilibili connector configuration');

  function request(operation, args, signal) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const worker = execFile(pythonPath, [workerPath], {
        cwd: path.dirname(workerPath), timeout: 26000, maxBuffer: 512 * 1024, signal,
        env: {PATH: '/usr/bin:/bin', PYTHONNOUSERSITE: '1', PYTHONUTF8: '1'},
      }, (error, output) => {
        if (error) return reject(new MediaError('provider_unavailable'));
        try { resolve(JSON.parse(output)); } catch { reject(new MediaError('invalid_response')); }
      });
      worker.stdin.on('error', () => reject(new MediaError('provider_unavailable')));
      worker.stdin.end(JSON.stringify({operation, account, sessionPath, ...args}));
    });
  }

  return {
    resolveShort: resolveBilibiliShort,
    resolveAid: (aid, {signal} = {}) => request('resolveAid', {aid}, signal),
    account: ({signal} = {}) => request('account', {}, signal),
    discover: ({source, keyword, signal} = {}) => request('discover', {source, keyword}, signal),
    read: ({id, part}, {signal} = {}) => request('read', {id, part}, signal),
    frames: ({id, part}, {signal} = {}) => request('frames', {id, part}, signal),
    audio: speechModelPath && (({id, part}, {signal} = {}) => request('audio', {id, part, speechModelPath}, signal)),
    discussion: ({id, parent, signal}) => request('discussion', {id, parent}, signal),
    async notifications({account: actor, ids, signal}) {
      if (actor !== account) throw new MediaError('account_mismatch');
      const result = await request('notifications', {ids}, signal);
      if (result.status !== 'ok') throw new MediaError(result.reason);
      return result.items;
    },
    async send(interaction, {signal, checkCurrent} = {}) {
      if (!allowWrites || interaction.account !== account || typeof checkCurrent !== 'function') {
        throw new MediaError('interaction_not_authorized');
      }
      const {id, action, parent, text} = interaction;
      const plan = await request('prepare', {id, action, parent, text}, signal);
      if (plan.status !== 'ok') throw new MediaError(plan.reason);
      checkCurrent();
      return request('send', {id, action, parent, text, plan}, signal);
    },
    readComment({account: actor, id, parent, commentId}, {signal} = {}) {
      if (actor !== account) throw new MediaError('account_mismatch');
      return request('readComment', {id, parent, commentId}, signal);
    },
  };
}

export async function resolveBilibiliShort(input, {signal, fetcher = fetch} = {}) {
  let {shortUrl} = videoLink(input);
  if (!shortUrl) throw new MediaError('invalid_link');
  const timeout = AbortSignal.timeout(10000);
  const requestSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
  for (let hop = 0; hop < 3; hop++) {
    let response;
    try { response = await fetcher(shortUrl, {method: 'GET', redirect: 'manual', signal: requestSignal}); }
    catch { return unavailable('provider_unavailable'); }
    await response.body?.cancel().catch(() => {});
    if (response.status === 403 || response.status === 412) return unavailable('challenge');
    if (response.status === 429) return unavailable('rate_limited');
    if (response.status === 404) return unavailable('not_found');
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return unavailable('provider_unavailable');
    const next = location.startsWith('/') && !location.startsWith('//') ? 'https://' + SHORT_HOST + location : location;
    const resolved = videoLink(next);
    if (!resolved.shortUrl) return {status: 'ok', location: resolved.url};
    shortUrl = resolved.shortUrl;
  }
  return unavailable('provider_unavailable');
}
