import assert from 'node:assert/strict';
import {test} from 'node:test';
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
