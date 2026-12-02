// Offline transport contract only; injected responses, no public Wiki or production state.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {PromiliaClient, endpoint} from '../../plugins/kurumi-promilia/client.js';
const json = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), {status, headers: {'content-type': 'application/json', ...headers}});
function setup(respond, options = {}) {
  const calls = []; let releases = 0;
  const client = new PromiliaClient({...options, guardedFetch: async args => {calls.push(args); return {response: await respond(args), finalUrl: args.url, release() {releases++;}};}});
  return {client, calls, releases: () => releases};
}
test('fixed HTTPS GET, no redirects/cookies/arbitrary endpoint; safe conditional headers', async () => {
  const h = setup(() => json({ok: true}));
  await h.client.read('catalog', {module: 'hero'}, {validators: {etag: '"a"', lastModified: 'bad\r\ninjection'}});
  const call = h.calls[0]; assert.equal(call.url, 'https://promilia.wiki/content/v2/catalogs/hero.json.gz');
  assert.equal(call.init.method, 'GET'); assert.equal(call.init.credentials, 'omit'); assert.equal(call.maxRedirects, 0); assert.equal(call.init.redirect, 'error');
  assert.equal(call.init.headers['If-None-Match'], '"a"'); assert.equal(call.init.headers['If-Modified-Since'], undefined);
  assert.deepEqual(call.policy.hostnameAllowlist, ['promilia.wiki']); assert.equal(h.releases(), 1);
  for (const module of ['constructor', '__proto__', '../home', 'https://evil.invalid']) assert.throws(() => endpoint('catalog', {module}), {code: 'unknown_resource'});
  for (const id of ['../token', 'x?a', '%2e', 'https://evil']) assert.throws(() => endpoint('detail', {module: 'hero', id}), {code: 'invalid_input'});
  await assert.rejects(h.client.read('media', {}), {code: 'unknown_resource'}); assert.equal(h.calls.length, 1);
});
test('gzip, ordinary JSON, MIME/UTF8, corrupt expansion and streamed size boundaries', async () => {
  const gz = setup(() => new Response(gzipSync('{"zero":0}'), {headers: {'content-type': 'application/gzip'}}));
  const response = await gz.client.read('search', {});
  assert.deepEqual(response.data, {zero: 0});
  assert.equal(response.rawSha256, createHash('sha256').update('{"zero":0}').digest('hex'));
  for (const response of [new Response('html', {headers: {'content-type': 'text/html'}}), new Response('{bad', {headers: {'content-type': 'application/json'}}), new Response(Buffer.from([31, 139, 0]), {headers: {'content-type': 'application/gzip'}})]) {
    const h = setup(() => response); await assert.rejects(h.client.read('search', {})); assert.equal(h.releases(), 1);
  }
  const zipbomb = setup(() => new Response(gzipSync('x'.repeat(10000)), {headers: {'content-type': 'application/gzip'}}), {maxExpandedBytes: 100});
  await assert.rejects(zipbomb.client.read('search', {}), {code: 'invalid_compression'});
  let cancelled = false;
  const stream = new ReadableStream({pull(controller) {controller.enqueue(new Uint8Array(1024));}, cancel() {cancelled = true;}});
  const huge = setup(() => new Response(stream, {headers: {'content-type': 'application/json'}}), {maxBytes: 1500});
  await assert.rejects(huge.client.read('search', {}), {code: 'response_too_large'}); assert(cancelled);
});
test('static script data require reviewed raw hash; changed code is never executed', async () => {
  const h = setup(() => new Response('globalThis.PROBE_SHOULD_NOT_RUN=true;JSON.parse("{}")', {headers: {'content-type': 'application/javascript'}}));
  await assert.rejects(h.client.read('resource', {resource: 'break-rules'}), {code: 'adapter_update_required'});
  assert.equal(globalThis.PROBE_SHOULD_NOT_RUN, undefined); assert.equal(h.releases(), 1);
});
test('304 skips parsing; refusal/backoff and shorter concurrent failure cannot erase 403 cooldown', async () => {
  const h = setup(() => json(null, 304)); assert.equal((await h.client.read('search', {})).status, 304); assert.equal(h.releases(), 1);
  const wait = Promise.withResolvers(); let now = 0;
  const g = setup(args => args.url.includes('search-index') ? wait.promise : json(null, 403), {clock: () => now});
  const late = assert.rejects(g.client.read('search', {}), {code: 'rate_limited'});
  await assert.rejects(g.client.read('catalog', {module: 'hero'}), {code: 'upstream_forbidden'});
  wait.resolve(json(null, 429, {'retry-after': '30'})); await late; now += 31000;
  await assert.rejects(g.client.read('search', {}), {code: 'upstream_backoff'}); assert.equal(g.calls.length, 2);
});
test('two request slots, cancelled queue waiter and timed-out requests release resources', async () => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()]; let count = 0;
  const h = setup(async () => {const i = count++; if (i < 2) await gates[i].promise; return json({});});
  const first = h.client.read('search', {}), second = h.client.read('search', {}), controller = new AbortController();
  const third = assert.rejects(h.client.read('search', {}, {signal: controller.signal}), {code: 'cancelled'}); controller.abort(); await third;
  assert.equal(h.calls.length, 2); for (const gate of gates) gate.resolve(); await Promise.all([first, second]); assert.equal(h.releases(), 2);
  const slow = setup(args => new Promise((_, reject) => {args.signal.addEventListener('abort', () => reject(args.signal.reason), {once: true});}), {timeoutMs: 20});
  const hold = setTimeout(() => {}, 200); try {await assert.rejects(slow.client.read('search', {}), {code: 'timeout'});} finally {clearTimeout(hold);}
});
