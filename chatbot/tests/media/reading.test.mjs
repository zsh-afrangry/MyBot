import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolveBilibiliShort} from '../../plugins/kurumi-media/bilibili.js';
import {videoLink} from '../../plugins/kurumi-media/policy.js';
import {createMediaService} from '../../plugins/kurumi-media/service.js';
import {toolPermission} from '../../packages/access-control/permissions.js';
import {mediaFixture, restrictedId, shortUrl, subtitleFact, videoId, visualId, visualFact} from './fixture.mjs';

test('canonical links strip tracking and preserve part and video identity', async () => {
  for (const host of ['www.bilibili.com', 'm.bilibili.com', 'bilibili.com']) {
    assert.deepEqual(videoLink('https://' + host + '/video/' + videoId + '/?p=2&share_source=qq#ignored'),
      {id: videoId, part: 2, url: 'https://www.bilibili.com/video/' + videoId + '/?p=2'});
  }
  const result = await createMediaService(mediaFixture()).read(shortUrl);
  assert.equal(result.video.part, 4);
  assert.equal(result.evidence[0].text, subtitleFact);
  assert.equal(result.evidence[0].kind, 'subtitle');
});

test('dynamic links are canonical and short redirects stop before leaving Bilibili', async () => {
  const url = 'https://www.bilibili.com/opus/100000000000000001';
  assert.deepEqual(videoLink('https://t.bilibili.com/100000000000000001?share_source=qq'),
    {id: 'opus-100000000000000001', part: 1, url});
  assert.throws(() => videoLink(url + '?p=1'), {code: 'invalid_link'});
  const requests = [];
  const redirects = locations => async (requested, options) => {
    requests.push(requested);
    assert.equal(options.redirect, 'manual');
    return new Response(null, {status: 302, headers: {location: locations.shift()}});
  };
  assert.deepEqual(await resolveBilibiliShort('https://b23.tv/abc', {fetcher: redirects(['/next', url])}),
    {status: 'ok', location: url});
  assert.deepEqual(requests, ['https://b23.tv/abc', 'https://b23.tv/next']);
  await assert.rejects(resolveBilibiliShort('https://b23.tv/abc', {fetcher: redirects(['https://example.net/'])}),
    {code: 'invalid_link'});
  assert.equal(requests.length, 3);
});

test('legacy av links and short redirects use the same canonical BV and part', async () => {
  const legacy = 'https://www.bilibili.com/video/av86616901/?p=4';
  const short = 'https://b23.tv/av86616901';
  const media = createMediaService({...mediaFixture(),
    resolveShort: url => resolveBilibiliShort(url, {fetcher: async () => new Response(null, {
      status: 302, headers: {location: legacy + '&share_source=qq'},
    })}),
    resolveAid: async aid => {
      assert.equal(aid, '86616901');
      return {status: 'ok', aid, id: videoId};
    },
  });
  for (const input of [legacy, short]) {
    const {video} = await media.read(input);
    assert.equal(video.url, 'https://www.bilibili.com/video/' + videoId + '/?p=4');
  }
  await assert.rejects(createMediaService({resolveAid: async () => ({status: 'ok', aid: '1', id: videoId})})
    .read(legacy), {code: 'invalid_response'});
  assert.throws(() => videoLink('https://www.bilibili.com/video/av9999999999999999'), {code: 'invalid_link'});
});

test('strict link and permission boundary rejects other origins and actions', async () => {
  for (const input of ['http://b23.tv/x', 'https://b23.tv@localhost/x', 'https://b23.tv.attacker.test/x',
    'https://www.bilibili.com/video/' + videoId + '?p=1&p=2', 'https://www.bilibili.com/a/../video/' + videoId,
    'https://www.bilibili.com/video/' + videoId + '?p=0', 'https://b23.tv/%2fabc']) {
    assert.throws(() => videoLink(input), {code: 'invalid_link'});
  }
  const fixture = mediaFixture();
  await assert.rejects(createMediaService({...fixture, read: () => assert.fail('unexpected upstream read')})
    .read('https://b23.tv/outside'), {code: 'invalid_link'});
  assert.equal(toolPermission('kurumi_media', {action: 'read'}), 'media.read');
  assert.equal(toolPermission('kurumi_media', {action: 'comment'}), undefined);
});

test('reading keeps access limitations separate from content evidence', async () => {
  const service = createMediaService(mediaFixture());
  const limited = await service.read('https://www.bilibili.com/video/' + restrictedId);
  assert.equal(limited.status, 'metadata_only');
  assert.equal(limited.reason, 'login_required');
  assert.deepEqual(limited.evidence, []);
  const visual = await service.read('https://www.bilibili.com/video/' + visualId);
  assert.equal(visual.evidence[0].kind, 'visual');
  assert.equal(visual.evidence[0].text, visualFact);
  const candidate = await service.discover();
  assert.equal(candidate.source, 'popular');
  assert.equal(candidate.items.length, 2);
  assert.equal((await createMediaService().discover()).reason, 'provider_unavailable');
});

test('discovery binds the requested source and supplies a keyword only for search', async () => {
  const queries = [];
  const media = createMediaService({async discover({signal, ...query}) {
    queries.push(query);
    return {status: 'ok', source: query.source, items: [{id: videoId, title: '港口纪事', author: '拍摄者'}]};
  }});
  for (const source of ['popular', 'recommendations', 'following']) assert.equal((await media.discover({source})).source, source);
  assert.equal((await media.discover({source: 'search', keyword: ' 渡轮 '})).source, 'search');
  for (const args of [{source: 'search'}, {source: 'following', keyword: '渡轮'}, {source: 'other'}]) {
    await assert.rejects(media.discover(args), {code: 'invalid_discovery'});
  }
  assert.deepEqual(queries, [{source: 'popular'}, {source: 'recommendations'}, {source: 'following'}, {source: 'search', keyword: '渡轮'}]);
  await assert.rejects(createMediaService(mediaFixture()).discover({source: 'following'}), {code: 'invalid_response'});
});

test('no-subtitle reading uses timed local audio or a frame without claiming a transcript', async () => {
  const fixture = mediaFixture();
  const result = async ({id, part}) => ({
    status: 'ok', id, part, title: '画面试片', author: '合成作者', evidence: [], evidenceReason: 'no_subtitles',
  });
  const media = createMediaService({...fixture, read: result});
  const url = 'https://www.bilibili.com/video/' + visualId;
  const frame = await media.read(url, {fallbacks: true});
  assert.equal(frame.status, 'frame_available');
  assert.equal(frame.atSeconds, 12);
  assert.deepEqual(frame.evidence, []);
  const missing = await media.read(url + '?p=4', {fallbacks: true});
  assert.equal(missing.status, 'metadata_only');
  assert.equal(missing.fallback.frame, 'no_storyboard');
  const withAudio = createMediaService({...fixture, read: result, audio: async ({id, part}) => ({
    status: 'ok', id, part, evidence: [{kind: 'audio', fromSeconds: 2, toSeconds: 4, text: '这是转写证据。'}],
  })});
  const audio = await withAudio.read(url + '?p=4', {fallbacks: true});
  assert.equal(audio.status, 'read');
  assert.deepEqual(audio.evidence[0], {id: 'e1', kind: 'audio', fromSeconds: 2, toSeconds: 4, text: '这是转写证据。'});
  assert.equal(toolPermission('kurumi_media', {action: 'notifications'}), 'media.read');
});

test('automatic browsing uses image bytes for a frame description and cites its original timestamp', async () => {
  const {exploreMedia} = await import('../../plugins/kurumi-media/explore.js');
  const fixture = mediaFixture();
  const media = createMediaService({...fixture, async read({id, part}) {
    return {status: 'ok', id, part, title: '夜景试片', author: '合成作者', evidence: [], evidenceReason: 'no_subtitles'};
  }});
  const stages = [];
  const reading = await exploreMedia({media, async decide(stage, data) {
    stages.push(stage);
    if (stage === 'select') return visualId;
    if (stage === 'describe') {
      assert.equal(data.atSeconds, 12);
      assert.match(data.image, /^\/9j/u);
      return visualFact;
    }
    assert.equal(data.image, undefined);
    return {evidenceId: data.evidence[0].id, observation: visualFact};
  }});
  assert.deepEqual(stages, ['select', 'describe', 'understand']);
  assert.equal(reading.decision.observation, visualFact);
  assert.deepEqual(reading.evidence[0], {id: 'e1', kind: 'visual', text: visualFact, fromSeconds: 12, toSeconds: 12});
});

test('a storyboard frame remains bound to its video and requested part', async () => {
  const result = {status: 'ok', id: videoId, part: 1, atSeconds: 12, data: '/9j/AAAA'};
  const media = createMediaService({frames: async () => result});
  const url = 'https://www.bilibili.com/video/' + videoId;
  assert.equal((await media.frames(url)).status, 'frame_available');
  await assert.rejects(media.frames(url + '?p=2'), {code: 'invalid_response'});
  result.data = 'data:image/png;base64,AAAA';
  await assert.rejects(media.frames(url), {code: 'invalid_response'});
  assert.equal(toolPermission('kurumi_media', {action: 'frames'}), 'media.read');
});

test('discussion requires the requested video and floor, and reports missing floors', async () => {
  const fixture = mediaFixture(), media = createMediaService(fixture);
  const url = 'https://www.bilibili.com/video/' + videoId;
  assert.equal((await media.discussion(url)).items[0].id, 'floor-original');
  assert.deepEqual((await media.discussion(url, {parent: 'missing'})).items, []);
  await assert.rejects(createMediaService({...fixture, discussion: () => fixture.discussion({id: videoId})})
    .discussion(url, {parent: 'missing'}), {code: 'invalid_response'});
  await assert.rejects(createMediaService({...fixture, discussion: () => fixture.discussion({id: visualId})})
    .discussion(url), {code: 'invalid_response'});
});

test('rejects mismatched parts, preserves challenges, and checks cancellation after I/O', async () => {
  const url = 'https://www.bilibili.com/video/' + videoId;
  const connector = mediaFixture();
  await assert.rejects(createMediaService({...connector, read: async id => ({...await connector.read(id), part: 2})})
    .read(url), {code: 'invalid_response'});
  assert.equal((await createMediaService(connector).read('https://www.bilibili.com/video/BV0000000000')).reason, 'challenge');
  const controller = new AbortController();
  await assert.rejects(createMediaService({...connector, read: async id => {
    controller.abort();
    return connector.read(id);
  }}).read(url, {signal: controller.signal}), {name: 'AbortError'});
});

test('autonomous selection can stop, must use a listed video and cites actual evidence', async () => {
  const {exploreMedia} = await import('../../plugins/kurumi-media/explore.js');
  const media = createMediaService(mediaFixture());
  assert.equal((await exploreMedia({media, decide: async () => null})).status, 'silent');
  await assert.rejects(exploreMedia({media, decide: async () => restrictedId}), {code: 'invalid_selection'});
  await assert.rejects(exploreMedia({media, decide: async stage => stage === 'select' ? videoId : {
    observation: subtitleFact, evidenceId: 'invented',
  }}), {code: 'invalid_evidence_reference'});
  for (const [id, observation, kind] of [[videoId, subtitleFact, 'subtitle'], [visualId, visualFact, 'visual']]) {
    const result = await exploreMedia({media, decide: async stage => stage === 'select' ? id : {observation, evidenceId: 'e1'}});
    assert.equal(result.evidence[0].kind, kind);
    assert(!result.video.description.includes(observation));
    assert.equal(result.decision.observation, observation);
  }
});
