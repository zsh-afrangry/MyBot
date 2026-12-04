// Public Wiki and delivery fixtures use synthetic data. FFmpeg reads and writes only temp files.
import assert from 'node:assert/strict';
import {execFile, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {OWNER_PERMISSIONS, toolPermission} from '../../packages/access-control/index.js';
import {PromiliaClient} from '../../plugins/kurumi-promilia/client.js';
import {createPromiliaPlugin} from '../../plugins/kurumi-promilia/index.js';
import {transcodeMedia} from '../../plugins/kurumi-promilia/media.js';
import {PromiliaError, MODULES} from '../../plugins/kurumi-promilia/policy.js';
import {context, memberRow, ownerPolicy, OWNER} from '../access-control/fixtures.mjs';
import {setup} from './fixtures.mjs';

const MiB = 1024 * 1024;
const exec = promisify(execFile);
const actor = {owner: true, id: OWNER, key: 'qq:user:' + OWNER};
const hero = {module: 'hero', id: '1'};
const videos = {resource: 'videos'};
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
const JPEG = Buffer.from([255, 216, 255, 1]);
const GIF = Buffer.from('GIF89a1');
const WEBP = Buffer.from('RIFF0000WEBP');
const OGG = Buffer.from('OggS-test');
const MP3 = Buffer.from('ID3-test');
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1]);
const MP4 = Buffer.from('0000ftypisom');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const large = (signature, size) => {
  const bytes = Buffer.alloc(size);
  signature.copy(bytes);
  return bytes;
};
const checkKey = ({key}) => assert.match(key, /^promilia:media:[a-f0-9]{64}$/u);
const video = ({id = 'story-720', width = 1280, height = 720, bytes = WEBM} = {}) => ({
  id, sha256: sha(bytes), url: '/api/video/v1/' + sha(bytes), posterUrl: '/api/media/v1/story-poster',
  duration: 12.5, width, height, fps: 30, title: '雨夜回忆', groupLabel: '主线剧情', sourceGroup: 'story',
  sourcePackageVersion: 3292500, audioNote: '双声道', targets: [{href: '/task/task1', title: '白塔的约定'}, {href: '/hero/1', label: '星原甲'}],
});
function flight(items, outlined = false) {
  const model = JSON.stringify(['$', '$L3', null, {items: outlined ? '$b' : items}]);
  const rows = 'a:' + model + '\n' + (outlined ? 'b:' + JSON.stringify(items.map((_, i) => '$' + (32 + i).toString(16))) + '\n'
    + items.map((item, i) => (32 + i).toString(16) + ':' + JSON.stringify(item) + '\n').join('') : '');
  return '<script>globalThis.promiliaFlightExecuted = true</script>' + [rows.slice(0, 62), rows.slice(62)]
    .map(part => '<script>self.__next_f.push(' + JSON.stringify([1, part]) + ')</script>').join('');
}
function harness(t, {deliver = true, adapter = {}, transcoder, rows = [video()], outlined = true, ...dependencies} = {}) {
  const requests = [], sent = [], conversions = [], blobs = new Map([
    ['/media/hero.png', PNG], ['/media/hero-full.webp', WEBP], ['/api/media/v1/class-icon', JPEG],
    ['/media/portrait.gif', GIF], ['/media/fifth.png', Buffer.concat([PNG, Buffer.from([2])])],
    ['/api/media/v1/voice-hi', OGG], ['/media/long.ogg', OGG], ['/media/unknown.ogg', OGG],
    ['/api/video/v1/' + sha(WEBM), WEBM],
  ]);
  const receipt = (method, result) => async args => {
    checkKey(args);
    args.assertDirectAdapterHandoff();
    sent.push({method, ...args});
    return {channel: 'kurumi-qq', ...result};
  };
  const delivery = deliver ? {sendImages: receipt('images', {messageIds: ['img1', 'img2']}), sendFile: receipt('file', {fileId: 'file1'}),
    sendVoice: receipt('voice', {messageId: 'voice1'}), ...adapter} : undefined;
  const h = setup(t, {dependencies: {delivery, transcoder: async args => {
    conversions.push(args);
    if (transcoder) return transcoder(args);
    fs.writeFileSync(args.outputPath, {audio: MP3, video: MP4, image: PNG}[args.kind]);
  }, ...dependencies}, read: async (kind, params, _options, data) => {
    const body = kind === 'resource' && params.resource === 'videos' ? flight(rows, outlined)
      : kind === 'catalog' ? data.catalogs[params.module] : data.details[params.module + ':' + params.id];
    return {status: 200, data: structuredClone(body)};
  }});
  h.client.downloadMedia = async (url, {maxBytes}) => {
    requests.push({url, maxBytes});
    const bytes = blobs.get(url);
    assert(bytes, url);
    if (bytes.length > maxBytes) throw new PromiliaError('response_too_large');
    return bytes;
  };
  Object.assign(h.data.details['hero:1'], {
    image: {url: '/media/hero.png', width: 100, height: 200},
    heroFullImage: 'https://promilia.wiki/media/hero-full.webp',
    classes: [{name: '星使', icon: '/api/media/v1/class-icon'}, {illustration: {src: '/media/portrait.gif'}}],
    gallery: ['/media/fifth.png'],
    voices: [{name: '互动', lines: [{title: '问候', text: '你好，旅人', audio: '/api/media/v1/voice-hi', duration: 2.5},
      {title: '长台词', audio: {url: '/media/long.ogg', duration: 71}}, {title: '未知时长', audio: '/media/unknown.ogg'}]}],
    other: ['https://evil.invalid/media/unsafe.png', 'https://promilia.wiki.evil.invalid/media/no.png', '/media/%2e%2e/escape.png',
      '/media/redirect.png?next=https://evil.invalid', '/media/a%252fb.png', '//promilia.wiki/media/abs.png', '/api/video/v1/fake'],
  });
  h.data.details['pet:1'].illustrations = [{asset: '/media/pet-art.webp', icon: '/media/paw.png'}];
  h.data.details['items:1'].properties = {icon: {url: '/api/media/v1/item-icon'}};
  const list = (target = hero, extra = {}) => h.service.query({action: 'media_list', target, ...extra});
  const send = (args, options = {}) => h.service.query({action: 'media_send', ...args}, {actor, ...options});
  return {...h, requests, sent, conversions, blobs, delivery, list, send, mediaDir: path.join(h.config.cacheRoot, 'media')};
}
const imageArgs = (mediaIds, extra = {}) => ({target: hero, mediaIds, ...extra});
const images = async h => (await h.list(hero, {kind: 'image'})).items.map(item => item.mediaId);
const audioId = async (h, query = '问候') => (await h.list(hero, {kind: 'audio', query})).items[0].mediaId;

test('media discovery traverses all modules and pages stable image and voice IDs', async t => {
  const h = harness(t);
  const first = await h.list(hero, {kind: 'image', limit: 2});
  const second = await h.list(hero, {kind: 'image', limit: 2, cursor: first.nextCursor});
  const third = await h.list(hero, {kind: 'image', limit: 2, cursor: second.nextCursor});
  assert.deepEqual([...first.items, ...second.items, ...third.items], (await h.list(hero, {kind: 'image'})).items);
  assert.equal(third.nextCursor, null);
  assert.deepEqual(first.items.map(item => item.role), ['image', 'heroFullImage']);
  assert.equal(first.items[0].width, 100);
  assert.equal(second.items[0].label, '星使');
  assert.equal(first.total, 5);
  assert.equal((await h.list({module: 'pet', id: '1'})).total, 2);
  assert.equal((await h.list({module: 'items', id: '1'})).items[0].role, 'icon');
  const voice = (await h.list(hero, {query: '你好旅人'})).items;
  assert.equal(voice.length, 0);
  const {items: [line]} = await h.list(hero, {kind: 'audio', query: '你好'});
  assert.equal(line.text, '你好，旅人');
  assert.equal(line.duration, 2.5);
  assert.match(line.mediaId, /^[a-f0-9]{64}$/u);
  assert(!Object.hasOwn(line, 'url'));
  for (const module of Object.keys(MODULES)) await h.list({module, id: '1'});
  await assert.rejects(h.list(hero, {kind: 'audio', cursor: first.nextCursor}), {code: 'invalid_cursor'});
  await assert.rejects(h.list({module: 'hero', id: 'not-in-catalog'}), {code: 'entity_not_in_catalog'});
  assert.equal(h.requests.length, 0);
});

test('Next Flight videos support text, linked target search, filtering and preferred resolutions', async t => {
  const rows = [video({id: 'story-4k', width: 3840, height: 2160}), video({id: 'story-1080', width: 1920, height: 1080}), video()];
  const h = harness(t, {rows});
  const found = await h.service.query({action: 'search', resource: 'videos', query: '白塔的约定', limit: 2});
  assert.deepEqual(found.items.map(row => row.id), ['story-720', 'story-1080']);
  assert.equal((await h.service.query({action: 'search', resource: 'videos', query: '白塔的约定', cursor: found.nextCursor})).items[0].id, 'story-4k');
  const row = found.items[0];
  assert.deepEqual({...row, kind: undefined, videoId: undefined, resolution: undefined}, {
    ...rows[2], targets: [{href: '/task/task1', module: 'task', id: 'task1', title: '白塔的约定'},
      {href: '/hero/1', module: 'hero', id: '1', title: '星原甲', label: '星原甲'}], kind: undefined, videoId: undefined, resolution: undefined,
  });
  assert.equal(row.videoId, row.id);
  assert.equal(row.resolution, '1280×720');
  const where = [{path: '/height', op: 'gte', value: 1000}, {path: '/targets', op: 'contains', value: '白塔'}];
  assert.equal((await h.service.query({action: 'read', target: videos, query: '双声道', where})).total, 2);
  assert.equal((await h.service.query({action: 'read', resource: 'videos', fields: ['/posterUrl']})).items[0]['/posterUrl'], row.posterUrl);
  assert.equal((await h.list(videos, {kind: 'video'})).total, 3);
  assert.equal((await h.list(videos, {kind: 'audio'})).total, 0);
  assert.equal((await h.service.query({action: 'schema', target: videos, path: '/items'})).structure.length, 3);
  assert.equal(globalThis.promiliaFlightExecuted, undefined);
  assert.throws(() => h.service.validate('resource', videos, flight([{...video(), url: '/api/video/v1/' + 'a'.repeat(64)}])), {code: 'invalid_response'});
  assert.throws(() => h.service.validate('resource', videos, flight([video(), video()])), {code: 'invalid_response'});
});

test('image batches supply typed bytes, recheck access, reuse cached data and enforce per-turn cap', async t => {
  const h = harness(t, {mediaDailyLimit: 11});
  const ids = await images(h);
  const trace = {sessionKey: 'host-session', runId: 'host-run'};
  let checks = 0;
  const options = {trace, assertDirectAdapterHandoff() {checks++;}};
  const args = imageArgs(ids.slice(0, 4), {text: '图鉴', requestKey: 'media:1'});
  assert.equal((await h.send(args, options)).status, 'sent');
  assert.equal((await h.send(args, options)).status, 'sent');
  assert.equal(h.requests.length, 4);
  assert.equal(h.sent[0].key, h.sent[1].key);
  assert.equal(h.sent[0].dailyLimit, 11);
  assert.equal(h.sent[0].to, 'user:' + OWNER);
  assert.equal(h.sent[0].text, '图鉴');
  assert.deepEqual(h.sent[0].images.map(image => image.contentType), ['image/png', 'image/webp', 'image/jpeg', 'image/gif']);
  assert(h.sent[0].images.every(image => Buffer.isBuffer(image.bytes)));
  assert(checks >= 4);
  await assert.rejects(h.send(imageArgs([ids[4]]), options), {code: 'media_image_turn_limit'});
  await h.send(imageArgs([ids[4]]), {...options, trace: {...trace, runId: 'different'}});
  assert.equal(h.sent[2].images.length, 1);
  const priorSends = h.sent.length;
  for (const args of [imageArgs(ids), imageArgs([ids[0], ids[0]]), imageArgs(['https://promilia.wiki/media/hero.png']),
    imageArgs([ids[0]], {deliveryMode: 'voice'}), {target: hero, mediaIds: [ids[0]], videoId: 'story-720'},
    imageArgs([ids[0], await audioId(h)])]) await assert.rejects(h.send(args), {code: 'invalid_input'});
  await assert.rejects(h.send(imageArgs(['a'.repeat(64)])), {code: 'media_not_found'});
  const petMedia = (await h.list({module: 'pet', id: '1'})).items[0].mediaId;
  await assert.rejects(h.send(imageArgs([petMedia])), {code: 'media_not_found'});
  assert.equal(h.sent.length, priorSends);
});

test('media LRU evicts the oldest entry and keeps a touched file', async t => {
  const h = harness(t, {mediaCacheMaxBytes: PNG.length + WEBP.length});
  const [first, second, third] = await images(h);
  await h.send(imageArgs([first]));
  const cached = path.join(h.mediaDir, fs.readdirSync(h.mediaDir)[0]);
  fs.utimesSync(cached, new Date(1000), new Date(1000));
  await h.send(imageArgs([second]));
  const oldWebp = path.join(h.mediaDir, fs.readdirSync(h.mediaDir).find(file => file.endsWith('.webp')));
  fs.utimesSync(oldWebp, new Date(2000), new Date(2000));
  await h.send(imageArgs([first]));
  await h.send(imageArgs([third]));
  assert(fs.existsSync(cached));
  assert(!fs.existsSync(oldWebp));
  await h.send(imageArgs([second]));
  assert.deepEqual(h.requests.map(request => request.url), ['/media/hero.png', '/media/hero-full.webp', '/api/media/v1/class-icon', '/media/hero-full.webp']);
});

test('image limits reject oversized PNG and fake bytes and convert oversized WebP to PNG', async t => {
  const h = harness(t);
  const [png, webp, jpeg] = await images(h);
  h.blobs.set('/media/hero.png', large(PNG, 8 * MiB + 1));
  h.blobs.set('/media/hero-full.webp', large(WEBP, 8 * MiB + 1));
  h.blobs.set('/api/media/v1/class-icon', Buffer.from('<html>'));
  await assert.rejects(h.send(imageArgs([png])), {code: 'media_image_too_large'});
  await assert.rejects(h.send(imageArgs([jpeg])), {code: 'media_invalid_response'});
  assert.equal(h.sent.length, 0);
  await h.send(imageArgs([webp]));
  assert.equal(h.conversions[0].kind, 'image');
  assert.equal(h.sent[0].images[0].contentType, 'image/png');
  assert(h.sent[0].images[0].bytes.equals(PNG));
  const compatibility = harness(t, {transcodeWebp: true});
  await compatibility.send(imageArgs([(await images(compatibility))[1]]));
  assert.equal(compatibility.sent[0].images[0].contentType, 'image/png');
});

test('voice delivery modes preserve Ogg or convert to MP3 with scoped adapter paths', async t => {
  const h = harness(t);
  const id = await audioId(h);
  assert.equal((await h.send(imageArgs([id], {deliveryMode: 'file'}))).deliveryMode, 'file');
  const file = h.sent[0];
  assert.equal(file.kind, 'audio');
  assert.equal(file.contentType, 'audio/mpeg');
  assert.match(file.fileName, /\.mp3$/u);
  assert.deepEqual(file.allowedRoots, [h.mediaDir]);
  assert(fs.readFileSync(file.filePath).equals(MP3));
  assert.equal((await h.send(imageArgs([id], {deliveryMode: 'voice'}))).deliveryMode, 'voice');
  const voice = h.sent[1];
  assert.deepEqual(Object.keys(voice).sort(), ['allowedRoots', 'assertDirectAdapterHandoff', 'contentType', 'dailyLimit', 'filePath', 'key', 'method', 'signal', 'to']);
  assert.equal(voice.contentType, 'audio/ogg');
  assert.deepEqual(voice.allowedRoots, [h.mediaDir]);
  assert(fs.readFileSync(voice.filePath).equals(OGG));
  assert.notEqual(file.key, voice.key);
  assert.equal((await h.send(imageArgs([id]))).deliveryMode, 'voice');
  assert.equal(h.sent[2].key, voice.key);
  for (const query of ['长台词', '未知时长']) assert.equal((await h.send(imageArgs([await audioId(h, query)]))).deliveryMode, 'file');
  assert.equal(h.conversions.length, 1);
});

test('explicit voice channel errors never fall back and auto can use file without voice support', async t => {
  const missing = harness(t, {adapter: {sendVoice: undefined}});
  const id = await audioId(missing);
  await assert.rejects(missing.send(imageArgs([id], {deliveryMode: 'voice'})), {code: 'voice_channel_not_ready'});
  assert.equal(missing.requests.length, 0);
  assert.equal((await missing.send(imageArgs([id]))).deliveryMode, 'file');
  const unready = harness(t, {adapter: {async sendVoice() {throw Object.assign(Error('voice offline'), {code: 'voice_channel_not_ready'});}}});
  await assert.rejects(unready.send(imageArgs([await audioId(unready)], {deliveryMode: 'voice'})), {code: 'voice_channel_not_ready'});
  assert.equal(unready.sent.length, 0);
  assert.equal(unready.conversions.length, 0);
  const unconfigured = harness(t, {deliver: false});
  await assert.rejects(unconfigured.send({videoId: 'story-720'}), {code: 'media_delivery_not_configured'});
  assert.equal(unconfigured.calls.length, 0);
});

test('video sends checked WebM as MP4, reuses conversion, and refuses spoofed IDs and hashes', async t => {
  const h = harness(t);
  const receipt = await h.send({videoId: 'story-720', text: '主线片段'});
  assert.equal(receipt.fileId, 'file1');
  const file = h.sent[0];
  assert.equal(file.kind, 'video');
  assert.equal(file.contentType, 'video/mp4');
  assert.match(file.fileName, /\.mp4$/u);
  assert.deepEqual(file.allowedRoots, [h.mediaDir]);
  assert(fs.readFileSync(file.filePath).equals(MP4));
  await h.send({videoId: 'story-720', text: '主线片段'});
  assert.equal(h.sent[1].key, file.key);
  assert.equal(h.requests.length, 1);
  assert.equal(h.conversions.length, 1);
  await assert.rejects(h.send({videoId: 'unknown'}), {code: 'media_not_found'});
  await assert.rejects(h.send({videoId: 'https://promilia.wiki/api/video/v1/' + sha(WEBM)}), {code: 'invalid_input'});
  const modified = harness(t);
  modified.blobs.set('/api/video/v1/' + sha(WEBM), Buffer.concat([WEBM, Buffer.from('wrong bytes')]));
  await assert.rejects(modified.send({videoId: 'story-720'}), {code: 'media_invalid_response'});
  assert.equal(modified.sent.length, 0);
});

test('oversized video inputs and outputs return the metadata and remove partial files', async t => {
  const expected = {title: '雨夜回忆', groupLabel: '主线剧情', duration: 12.5, width: 1280, height: 720,
    posterUrl: '/api/media/v1/story-poster', wikiUrl: 'https://promilia.wiki/videos'};
  const error = {code: 'media_video_too_large', detail: expected};
  const input = harness(t);
  input.blobs.set('/api/video/v1/' + sha(WEBM), large(WEBM, 50 * MiB + 1));
  await assert.rejects(input.send({videoId: 'story-720'}), error);
  assert.equal(input.requests[0].maxBytes, 50 * MiB);
  assert.deepEqual(fs.readdirSync(input.mediaDir), []);
  const output = harness(t, {transcoder({outputPath}) {
    fs.writeFileSync(outputPath, MP4);
    fs.truncateSync(outputPath, 50 * MiB + 1);
  }});
  await assert.rejects(output.send({videoId: 'story-720'}), error);
  assert.deepEqual(fs.readdirSync(output.mediaDir).map(file => path.extname(file)), ['.webm']);
  assert.equal(output.sent.length, 0);
  const tool = registered(output);
  const {error: detail} = JSON.parse((await tool.execute('too-large', {action: 'media_send', videoId: 'story-720'})).content[0].text);
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, detail[key]])), expected);
});

test('failed and missing FFmpeg return a clean error with no partial artifacts', async t => {
  let fail = true;
  const h = harness(t, {transcoder({outputPath}) {
    fs.writeFileSync(outputPath, fail ? 'corrupt partial' : MP4);
    if (fail) throw Error('failed after writing output');
  }});
  await assert.rejects(h.send({videoId: 'story-720'}), {code: 'media_transcode_failed'});
  assert.deepEqual(fs.readdirSync(h.mediaDir).map(file => path.extname(file)), ['.webm']);
  fail = false;
  await h.send({videoId: 'story-720'});
  assert.equal(h.requests.length, 1);
  const missing = harness(t, {transcoder: args => transcodeMedia(args, {binary: '/nonexistent-ffmpeg-for-test'})});
  await assert.rejects(missing.send(imageArgs([await audioId(missing)], {deliveryMode: 'file'})), {code: 'media_transcode_failed'});
  assert.deepEqual(fs.readdirSync(missing.mediaDir).map(file => path.extname(file)), ['.ogg']);
  assert.equal(missing.sent.length, 0);
});

test('fixed HTTPS media GET drops redirects, credentials, arbitrary paths and oversized streamed bodies', async () => {
  let response = new Response(PNG), finalUrl, releases = 0;
  const calls = [], client = new PromiliaClient({guardedFetch: async args => {
    calls.push(args);
    return {response, finalUrl: finalUrl ?? args.url, release: () => {releases++;}};
  }});
  assert((await client.downloadMedia('/media/hero.png', {maxBytes: 32})).equals(PNG));
  assert.equal(calls[0].url, 'https://promilia.wiki/media/hero.png');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].maxRedirects, 0);
  assert.equal(calls[0].init.headers.Cookie, undefined);
  for (const target of ['/content/v2/anything', '/media/%2e%2e/private', '/media/a%2Fb', '/media/a?query=value', 'https://promilia.wiki/media/y']) {
    await assert.rejects(client.downloadMedia(target, {maxBytes: 32}), {code: 'invalid_input'});
  }
  assert.equal(calls.length, 1);
  response = new Response(null, {status: 302, headers: {location: '/media/other.png'}});
  await assert.rejects(client.downloadMedia('/media/hero.png', {maxBytes: 32}), {code: 'redirect_refused'});
  response = new Response(PNG);
  finalUrl = 'https://promilia.wiki/media/other.png';
  await assert.rejects(client.downloadMedia('/media/hero.png', {maxBytes: 32}), {code: 'redirect_refused'});
  finalUrl = undefined;
  let cancelled = false;
  response = new Response(new ReadableStream({pull(controller) {controller.enqueue(new Uint8Array(20));}, cancel() {cancelled = true;}}));
  await assert.rejects(client.downloadMedia('/media/hero.png', {maxBytes: 32}), {code: 'response_too_large'});
  assert(cancelled);
  response = new Response(null, {headers: {'content-length': '33'}});
  await assert.rejects(client.downloadMedia('/media/hero.png', {maxBytes: 32}), {code: 'response_too_large'});
  assert.equal(releases, 5);
});

function registered(h, policy = ownerPolicy()) {
  const config = {channels: {'kurumi-qq': {ownerId: OWNER, accessControl: policy}}};
  let tool;
  const hooks = [];
  createPromiliaPlugin({delivery: h.delivery, serviceFactory: (_, {delivery}) => {
    assert.equal(delivery, h.delivery);
    return h.service;
  }}).register({config, runtime: {state: {resolveStateDir: () => h.root}}, registerService() {}, registerTool(value) {tool = value;}, on(name, fn) {
    if (name === 'before_tool_call') hooks.push(fn);
  }});
  const forActor = row => {
    const ctx = context(row), instance = tool.create(ctx);
    return {...instance, execute(callId, args, runId = 'test-run') {
      if (runId) for (const fn of hooks) fn({toolName: 'kurumi_promilia', toolCallId: callId}, {...ctx, runId});
      return instance.execute(callId, args);
    }};
  };
  return {...forActor(policy.subjects[0]), forActor};
}
test('host enforces separate read and send capabilities and revocation before adapter invocation', async t => {
  assert(OWNER_PERMISSIONS.includes('promilia.media.send'));
  assert.equal(toolPermission('kurumi_promilia', {action: 'media_list'}), 'promilia.read');
  assert.equal(toolPermission('kurumi_promilia', {action: 'media_send'}), 'promilia.media.send');
  const h = harness(t);
  const [mediaId] = await images(h);
  const policy = ownerPolicy();
  policy.subjects.push(memberRow());
  const tool = registered(h, policy), perms = policy.subjects[0].permissions;
  const action = {action: 'media_send', ...imageArgs([mediaId])};
  const list = {action: 'media_list', target: hero};
  const code = async (entry, args) => JSON.parse((await entry.execute('call', args)).content[0].text).error.code;
  const member = tool.forActor(policy.subjects[1]);
  assert.equal(await code(member, action), 'access_denied');
  assert.equal(await code(member, list), 'access_denied');
  assert.equal(await code(tool.forActor(memberRow('800099')), action), 'access_denied');
  perms['promilia.read'] = false;
  assert.equal(await code(tool, list), 'access_denied');
  perms['promilia.media.send'] = false;
  assert.equal(await code(tool, action), 'access_denied');
  assert.equal(h.requests.length, 0);
  perms['promilia.media.send'] = true;
  assert.equal(JSON.parse((await tool.execute('no-turn', action, null)).content[0].text).error.code, 'media_turn_required');
  assert.equal(h.requests.length, 0);
  const download = h.client.downloadMedia;
  h.client.downloadMedia = async (...args) => {
    perms['promilia.media.send'] = false;
    return download(...args);
  };
  assert.equal(await code(tool, action), 'access_denied');
  assert.equal(h.sent.length, 0);
  perms['promilia.media.send'] = true;
  assert.match((await tool.execute('allowed', action)).content[0].text, /"status":"sent"/u);
  assert.equal(h.sent.length, 1);
});

test('adapter handoff can veto the side effect after an awaited adapter step', async t => {
  let current = true, physicalSends = 0;
  const h = harness(t, {adapter: {async sendImages({assertDirectAdapterHandoff}) {
    await Promise.resolve();
    current = false;
    assertDirectAdapterHandoff();
    physicalSends++;
  }}});
  await assert.rejects(h.send(imageArgs([(await images(h))[0]]), {assertCurrent() {if (!current) throw new PromiliaError('access_denied');}}),
    {code: 'access_denied'});
  assert.equal(physicalSends, 0);
});

const ffmpegAvailable = spawnSync('ffmpeg', ['-version'], {stdio: 'ignore'}).status === 0;
test('real FFmpeg converts synthetic Ogg and WebM into MP3 and H.264/AAC MP4', {skip: !ffmpegAvailable}, async t => {
  const make = (output, ...args) => exec('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args, output]);
  const h = harness(t, {transcoder: transcodeMedia});
  const ogg = path.join(h.root, 'synthetic.ogg'), webm = path.join(h.root, 'synthetic.webm'), webp = path.join(h.root, 'synthetic.webp');
  await make(ogg, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.2', '-c:a', 'libopus');
  await make(webm, '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=10:d=0.3', '-i', ogg, '-c:v', 'libvpx', '-c:a', 'libopus');
  await make(webp, '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=0.1', '-frames:v', '1', '-c:v', 'libwebp');
  const videoBytes = fs.readFileSync(webm);
  const wiki = harness(t, {transcoder: transcodeMedia, rows: [video({bytes: videoBytes})]});
  wiki.blobs.set('/api/video/v1/' + sha(videoBytes), videoBytes);
  wiki.blobs.set('/media/unknown.ogg', fs.readFileSync(ogg));
  const audio = await audioId(wiki, '未知时长');
  assert.equal((await wiki.send(imageArgs([audio]))).deliveryMode, 'voice');
  await wiki.send(imageArgs([audio], {deliveryMode: 'file'}));
  await wiki.send({videoId: 'story-720'});
  const probe = async file => JSON.parse((await exec('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'json', file])).stdout)
    .streams.map(stream => stream.codec_name);
  assert.deepEqual(await probe(wiki.sent[1].filePath), ['mp3']);
  assert.deepEqual(await probe(wiki.sent[2].filePath), ['h264', 'aac']);
  const png = path.join(h.root, 'converted.png');
  await transcodeMedia({kind: 'image', inputPath: webp, outputPath: png, maxBytes: 8 * MiB});
  assert.deepEqual(await probe(png), ['png']);
});
