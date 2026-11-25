import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolveBilibiliShort} from '../../plugins/kurumi-media/bilibili.js';
import {videoLink} from '../../plugins/kurumi-media/policy.js';
import {createMediaService} from '../../plugins/kurumi-media/service.js';
import {toolPermission} from '../../packages/access-control/permissions.js';
import {mediaFixture, restrictedId, shortUrl, subtitleFact, videoId, visualId, visualFact} from './fixture.mjs';

test('canonical links strip tracking and preserve part and video identity', async () => {
  assert.deepEqual(videoLink('https://www.bilibili.com/video/' + videoId + '/?p=2&share_source=qq#ignored'),
    {id: videoId, part: 2, url: 'https://www.bilibili.com/video/' + videoId + '/?p=2'});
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
