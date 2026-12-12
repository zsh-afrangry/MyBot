// Offline HTTP transport tests: injected guard/local HTTP only, no public API or production state.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {E7Client, endpoint, fetchPolicy, USER_AGENT} from '../../plugins/kurumi-e7/client.js';

const json = (data, status = 200, headers = {}) => new Response(data == null ? null : JSON.stringify(data), {status, headers: {'content-type': 'application/json', ...headers}});
function setup(respond, options = {}) {
  const calls = []; let releases = 0;
  const client = new E7Client({guardedFetch: async p => {calls.push(p); return {response: await respond(p), finalUrl: p.url, release: async () => {releases++;}};}, ...options});
  return {client, calls, releases: () => releases};
}
const rejects = (promise, code) => assert.rejects(promise, e => e.code === code);

test('v2 public endpoints use exact GET routes, encoded query names and no request bodies', async () => {
  const {client, calls, releases} = setup(() => json({data: [], meta: {page: 1, pageSize: 10, total: 0}}));
  await client.read('cards', {}, {validators: {etag: '"old"', lastModified: 'Wed, 01 Oct 2026 00:00:00 GMT'}});
  await client.read('gameNews', {page: 2, server: 2});
  assert.equal(calls[0].url, 'https://admin.e7.wiki/api/v2/public/characters');
  assert.equal(calls[0].init.headers['If-None-Match'], '"old"');
  assert.equal(calls[0].init.headers['User-Agent'], USER_AGENT);
  assert.equal(calls[0].mode, 'trusted_env_proxy'); assert.equal(calls[0].init.redirect, 'error'); assert.equal(calls[0].maxRedirects, 0);
  assert.deepEqual(calls[0].policy.hostnameAllowlist, ['admin.e7.wiki']);
  assert.equal(calls[0].init.method, 'GET'); assert.equal(calls[0].init.credentials, 'omit'); assert.equal(calls[0].init.body, undefined);
  assert.equal(calls[1].url, 'https://admin.e7.wiki/api/v2/public/game-announcements?page=2&pageSize=10&server=2');
  assert.equal(calls[1].init.method, 'GET'); assert.equal(calls[1].init.body, undefined);
  assert.equal(releases(), 2);
  for (const kind of ['https://evil.invalid/', 'image', 'toString', '__proto__']) await rejects(client.read(kind), 'unknown_resource');
  for (const kind of ['guides', 'codes']) await rejects(client.read(kind), 'unknown_resource');
  for (const heroCode of ['../tokens', 'x/../evil', '%2e%2e', 'x?y', 'https://evil.invalid']) assert.throws(() => endpoint('hero', {heroCode}));
  assert.throws(() => fetchPolicy('https://evil.invalid/a'));
  assert.equal(calls.length, 2);
});

test('all active public reads have fixed v2 paths and query parameter contracts', async () => {
  const {client, calls} = setup(() => json({data: [], meta: {page: 1, pageSize: 10, total: 0, totalPages: 0}}));
  const reads = [
    ['cards', {}, '/characters'], ['summary', {}, '/heroes/summary'], ['artifacts', {page: 2}, '/artifacts?page=2&pageSize=100'],
    ['items', {}, '/shop/items'], ['rankings', {}, '/tiers'], ['builds', {heroCode: 'test-hero-1'}, '/hero-schemes/by-hero?heroCode=test-hero-1'],
    ['reviews', {heroCode: 'test-hero-1'}, '/hero-reviews/by-hero?heroCode=test-hero-1'],
    ['faq', {page: 3, query: '火 龙'}, '/faqs?page=3&pageSize=10&keyword=%E7%81%AB%20%E9%BE%99'],
    ['gameNews', {page: 2, server: 1}, '/game-announcements?page=2&pageSize=10&server=1'],
    ['wikiUpdates', {}, '/updates?page=1&pageSize=50'], ['gvgHomework', {page: 2}, '/gvg/homework?page=2&pageSize=100'],
    ['gvgHot', {}, '/gvg/defenses?page=1&pageSize=100'], ['fates', {}, '/chaos/fates'],
    ['fateHeroes', {seasonId: 'season-1'}, '/chaos/recommend-heroes?seasonId=season-1'],
    ['heroFates', {seasonId: 'season-1', heroCode: 'test-hero-1'}, '/chaos/recommend-hero-fates?seasonId=season-1&heroCode=test-hero-1'],
    ['packs', {}, '/shop/gift-packs'],
  ];
  for (const [kind, params] of reads) await client.read(kind, params);
  assert.deepEqual(calls.map(({url}) => new URL(url).pathname + new URL(url).search), reads.map(([, , path]) => '/api/v2/public' + path));
  assert(calls.every(call => call.init.method === 'GET' && call.init.credentials === 'omit' && call.init.redirect === 'error'
    && call.maxRedirects === 0 && call.init.body === undefined));
  assert.equal(endpoint('artifacts', {page: 20}).url, 'https://admin.e7.wiki/api/v2/public/artifacts?page=20&pageSize=100');
  for (const page of [0, 21, '1', Infinity]) assert.throws(() => endpoint('artifacts', {page}), e => e.code === 'invalid_query');
});

test('304 releases the body without trying to parse JSON', async () => {
  const f = setup(() => json(null, 304));
  assert.equal((await f.client.read('cards')).status, 304); assert.equal(f.releases(), 1);
});

test('announcement PDFs require a listed relative path, PDF content type and signature, and a bounded response', async () => {
  const bytes = Buffer.from('%PDF-1.4 fixture');
  const f = setup(() => new Response(bytes, {headers: {'content-type': 'application/pdf'}}));
  const r = await f.client.read('announcementPdf', {relative: '/event/test.pdf'});
  assert.deepEqual(r.data, bytes);
  assert.equal(f.calls[0].url, 'https://assets2.e7.wiki/announcement/event/test.pdf');
  assert.equal(f.calls[0].init.headers.Accept, 'application/pdf');
  for (const relative of ['https://assets2.e7.wiki/event/test.pdf', '/../test.pdf', '/event/%2e%2e/test.pdf', '/test.pdf?a=1'])
    await rejects(f.client.read('announcementPdf', {relative}), 'invalid_query');
  assert.equal(f.calls.length, 1);
  for (const [contentType, body] of [['text/html', bytes], ['application/pdf', Buffer.from('invalid')]]) {
    const g = setup(() => new Response(body, {headers: {'content-type': contentType}}));
    await rejects(g.client.read('announcementPdf', {relative: '/test.pdf'}), 'invalid_response');
  }
  const large = setup(() => new Response(bytes, {headers: {'content-type': 'application/pdf', 'content-length': String(13 * 1024 * 1024)}}));
  await rejects(large.client.read('announcementPdf', {relative: '/test.pdf'}), 'response_too_large');
});

test('community endpoints use fixed encoded GET queries and refuse path input before IO', async () => {
  const f = setup(() => json({code: 1000, data: []}));
  await f.client.read('builds', {heroCode: 'test-hero-1'});
  await f.client.read('reviews', {heroCode: 'test-hero-1'});
  assert.equal(f.calls[0].url, 'https://admin.e7.wiki/api/v2/public/hero-schemes/by-hero?heroCode=test-hero-1');
  assert.equal(f.calls[1].url, 'https://admin.e7.wiki/api/v2/public/hero-reviews/by-hero?heroCode=test-hero-1');
  assert(f.calls.every(c => c.init.method === 'GET' && c.init.credentials === 'omit' && c.init.body === undefined && c.maxRedirects === 0));
  for (const heroCode of [undefined, '../secret', 'abc?url=evil', 'https://evil.invalid'])
    for (const kind of ['builds', 'reviews']) await rejects(f.client.read(kind, {heroCode}), 'invalid_query');
  assert.equal(f.calls.length, 2); assert.equal(f.releases(), 2);
});

test('faq uses lowercase keyword and bounded pages; retired routes are not routable', async () => {
  const f = setup(() => json({data: [], meta: {page: 1, pageSize: 10, total: 0}}));
  await f.client.read('rankings'); await f.client.read('faq', {page: 2, query: '测试'}); await f.client.read('faq', {page: 1});
  assert.deepEqual(f.calls.map(c => new URL(c.url).pathname + new URL(c.url).search), [
    '/api/v2/public/tiers', '/api/v2/public/faqs?page=2&pageSize=10&keyword=%E6%B5%8B%E8%AF%95', '/api/v2/public/faqs?page=1&pageSize=10',
  ]);
  for (const params of [{page: 0}, {page: 1001}, {page: '1'}, {query: ''}, {query: 'x'.repeat(129)}, {query: {url: 'evil'}}])
    await rejects(f.client.read('faq', params), 'invalid_query');
  for (const kind of ['guideDetail', 'increment-read', 'like', 'guides', 'codes']) await rejects(f.client.read(kind), 'unknown_resource');
  assert.equal(f.calls.length, 3);
});

test('v2 envelopes, page metadata, HTML, JSON and streamed decoded oversize fail closed', async () => {
  for (const response of [json({error: {code: 'NOT_FOUND'}}), json({not: 'envelope'}), new Response('HTML', {headers: {'content-type': 'text/html'}}), new Response('{', {headers: {'content-type': 'application/json'}})]) {
    const f = setup(() => response); await rejects(f.client.read('cards'), 'invalid_response'); assert.equal(f.releases(), 1);
  }
  for (const raw of [{data: []}, {data: [], meta: null}, {data: [], meta: {page: 1, pageSize: 10, total: 0}, error: {code: 'bad'}}]) {
    const f = setup(() => json(raw)); await rejects(f.client.read('faq'), 'invalid_response');
  }
  const pagedList = setup(() => json({data: [{id: 1}], meta: {page: 1, pageSize: 50, total: 1}}));
  assert.deepEqual((await pagedList.client.read('wikiUpdates')).data, [{id: 1}]);
  let cancelled = false;
  const stream = new ReadableStream({pull(c) {c.enqueue(new Uint8Array(1024));}, cancel() {cancelled = true;}});
  const huge = setup(() => new Response(stream, {headers: {'content-type': 'application/json'}}), {maxResponseBytes: 1500});
  await rejects(huge.client.read('summary'), 'response_too_large'); assert(cancelled); assert.equal(huge.releases(), 1);
});

test('403/429/5xx stop subsequent requests to that host, redirects and unrelated errors do not leak text', async () => {
  for (const [status, code] of [[403, 'upstream_forbidden'], [429, 'rate_limited'], [503, 'upstream_failed']]) {
    let now = 0;
    const f = setup(() => json({private: 'DO-NOT-ECHO'}, status, {'retry-after': '120'}), {clock: () => now});
    await rejects(f.client.read('cards'), code);
    await rejects(f.client.read('artifacts'), 'upstream_backoff'); assert.equal(f.calls.length, 1);
    now = 4000000; await rejects(f.client.read('cards'), code); assert.equal(f.calls.length, 2);
  }
  const redirect = setup(() => json(null, 302, {location: 'https://evil.invalid/'}));
  await rejects(redirect.client.read('cards'), 'redirect_refused'); assert.equal(redirect.calls.length, 1);
});

test('requests and queued callers are cancellable and concurrency never exceeds two', async () => {
  let active = 0, peak = 0;
  const f = setup(async () => {active++; peak = Math.max(peak, active); await new Promise(r => setTimeout(r, 10)); active--; return json({data: []});});
  await Promise.all(Array.from({length: 8}, () => f.client.read('summary'))); assert.equal(peak, 2);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.client.read('cards', {}, {signal: controller.signal})); assert.equal(f.calls.length, 8);
  const slow = setup(p => new Promise((resolve, reject) => {
    const hold = setTimeout(resolve, 1000); p.signal.addEventListener('abort', () => {clearTimeout(hold); reject(p.signal.reason);});
  }), {timeoutMs: 20});
  await rejects(slow.client.read('cards'), 'timeout');
});

test('an in-flight success or a shorter failure cannot clear a concurrent 403 cooldown', async () => {
  let now = 0;
  const first = Promise.withResolvers();
  const f = setup(request => {
    if (new URL(request.url).pathname.endsWith('/characters')) return first.promise;
    if (new URL(request.url).pathname.endsWith('/artifacts')) return json(null, 403);
    throw Error('unexpected request');
  }, {clock: () => now});
  const pending = f.client.read('cards');
  await rejects(f.client.read('artifacts'), 'upstream_forbidden');
  first.resolve(json({code: 1000, data: []}));
  await pending;
  now += 3599000;
  await rejects(f.client.read('summary'), 'upstream_backoff');
  assert.equal(f.calls.length, 2);

  const lateFailure = Promise.withResolvers();
  const g = setup(request => new URL(request.url).pathname.endsWith('/characters') ? lateFailure.promise : json(null, 403), {clock: () => now});
  const rateLimited = rejects(g.client.read('cards'), 'rate_limited');
  await rejects(g.client.read('artifacts'), 'upstream_forbidden');
  lateFailure.resolve(json(null, 429, {'retry-after': '30'}));
  await rateLimited;
  now += 31000;
  await rejects(g.client.read('summary'), 'upstream_backoff');
  assert.equal(g.calls.length, 2);
});

test('actual local HTTP streaming exercises GET, parsing and body limits through an injected test transport', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', b => body += b); req.on('end', () => {
      requests.push({method: req.method, body}); res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({data: [], meta: {page: 1, pageSize: 10, total: 0}}));
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close());
  const client = new E7Client({guardedFetch: async p => ({response: await fetch('http://127.0.0.1:' + server.address().port, {...p.init, signal: p.signal}), finalUrl: p.url, release: async () => {}})});
  const result = await client.read('gameNews'); assert.equal(result.data.pagination.total, 0);
  assert.equal(requests[0].method, 'GET'); assert.equal(requests[0].body, '');
});


test('HTTP telemetry includes the supplied host correlation and measured time for 304 without response content',async()=>{
 const events=[],trace={runId:'host-1',toolCallId:'call-1'};let now=100;
 const f=setup(()=>{now=125;return json(null,304);},{clock:()=>now,observe:e=>events.push(e)});
 await f.client.read('cards',{}, {trace});assert.equal(events[0].correlation,trace);assert.equal(events[0].durationMs,25);assert.equal(events[0].status,304);assert.equal(events[0].bytes,0);
});


test('2C uses only fixed bounded gameplay reads and validated season/hero query values',async()=>{
 const f=setup(()=>json({data:[],meta:{page:2,pageSize:100,total:0}}));
 for(const [kind,params] of [['gvgHomework',{page:2}],['gvgHot',{}],['fates',{}],['fateHeroes',{seasonId:'season-1'}],['heroFates',{seasonId:'season-1',heroCode:'test-hero-1'}],['packs',{}]])await f.client.read(kind,params);
 assert.equal(f.calls[0].url,'https://admin.e7.wiki/api/v2/public/gvg/homework?page=2&pageSize=100');assert(f.calls[1].url.endsWith('/gvg/defenses?page=1&pageSize=100'));
 assert(f.calls[3].url.endsWith('/chaos/recommend-heroes?seasonId=season-1'));assert(f.calls[4].url.endsWith('/chaos/recommend-hero-fates?seasonId=season-1&heroCode=test-hero-1'));
 assert(f.calls.every(c=>c.init.method==='GET'&&!c.init.body));
 for(const page of [0,31,'1',Infinity])await rejects(f.client.read('gvgHomework',{page}),'invalid_query');
 for(const seasonId of [undefined,'../secret','x&heroCode=other','https://evil.invalid'])await rejects(f.client.read('fateHeroes',{seasonId}),'invalid_query');
 await rejects(f.client.read('heroFates',{seasonId:'season-1',heroCode:'../x'}),'invalid_query');assert.equal(f.calls.length,6);
});
