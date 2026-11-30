import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createInteractionService} from '../../plugins/kurumi-media/interaction.js';
import {createMediaStore} from '../../plugins/kurumi-media/store.js';
import {interactionFixture, videoId} from './fixture.mjs';

const now = 2000000000000;
const grant = {enabled: true, account: 'kurumi-test', revision: 'initial', expiresAt: now + 99999,
  actions: ['comment', 'reply'], videos: [videoId], startHourUtc: 0, endHourUtc: 24, dailyLimit: 3};
const candidate = {action: 'comment', id: videoId, text: '港口灯光真好看。', windowStart: now};
const reply = {...candidate, action: 'reply', parent: 'floor-1', eventId: 'event-1'};
const notification = {account: grant.account, eventId: reply.eventId, id: reply.id, parent: reply.parent, text: '好看'};

test('account mismatch, expired grant, invalid target and in-flight revocation cannot dispatch', async () => {
  const {state, connector} = interactionFixture();
  const store = createMediaStore(':memory:');
  let current = grant;
  try {
    const service = createInteractionService({connector, store, getGrant: () => current, now: () => now});
    state.account = 'wrong-account';
    await assert.rejects(service.send(grant, candidate), {code: 'account_mismatch'});
    state.account = grant.account;
    state.accountStatus = 'expired';
    await assert.rejects(service.send(grant, candidate), {code: 'account_unavailable'});
    state.accountStatus = 'ready';
    await assert.rejects(service.send(grant, {...candidate, id: 'BV0000000000'}), {code: 'interaction_not_authorized'});
    state.beforeDispatch = () => { current = {...grant, enabled: false}; };
    assert.equal((await service.send(grant, candidate)).status, 'unknown');
    assert.equal(state.sent.length, 0);
    await assert.rejects(service.send(grant, candidate), {code: 'authorization_changed'});
  } finally { store.close(); }
});

test('reads and validates notifications, distinguishes pending review and wrong readback', async () => {
  const {state, connector} = interactionFixture();
  const store = createMediaStore(':memory:');
  try {
    const service = createInteractionService({connector, store, getGrant: () => grant, now: () => now});
    state.events = [notification, notification];
    assert.equal((await service.notifications(grant)).length, 1);
    state.events = [{...notification, account: 'wrong-account'}];
    await assert.rejects(service.notifications(grant), {code: 'invalid_notifications'});
    state.mode = 'pending_review';
    assert.equal((await service.send(grant, candidate)).status, 'pending_review');
    state.events = [notification];
    await assert.rejects(service.send(grant, {...reply, parent: 'wrong-floor'}), {code: 'notification_target_mismatch'});
    state.mode = 'wrong_parent';
    const unknown = await service.send(grant, reply);
    assert.deepEqual(unknown, {status: 'unknown', commentId: 'comment-2'});
    assert.equal(state.sent.at(-1).parent, reply.parent);
  } finally { store.close(); }
});

test('dynamic notifications need an explicit post grant and retain the reply target', async () => {
  const {state, connector} = interactionFixture();
  const store = createMediaStore(':memory:');
  const id = 'opus-100000000000000001';
  const allowed = {...grant, posts: [id]};
  let current = grant;
  try {
    const service = createInteractionService({connector, store, getGrant: () => current, now: () => now});
    state.events = [{...notification, id}];
    assert.deepEqual(await service.notifications(grant), []);
    await assert.rejects(service.send(grant, {...reply, id}), {code: 'interaction_not_authorized'});
    current = allowed;
    assert.deepEqual(await service.notifications(allowed), [{eventId: reply.eventId, id, parent: reply.parent, text: notification.text}]);
    assert.equal((await service.send(allowed, {...reply, id})).status, 'visible');
    assert.equal(state.sent[0].parent, reply.parent);
  } finally {store.close();}
});

test('unknown dispatch survives restart; idempotency and quota hold across connections', async () => {
  const {state, connector} = interactionFixture();
  const root = mkdtempSync(join(tmpdir(), 'kurumi-media-test-'));
  const path = join(root, 'interactions.sqlite');
  let store = createMediaStore(path);
  try {
    state.events = [notification, {...notification, eventId: 'event-copy'},
      {...notification, eventId: 'event-2', parent: 'floor-2'}, {...notification, eventId: 'event-3', parent: 'floor-3'}];
    state.mode = 'timeout';
    let service = createInteractionService({connector, store, getGrant: () => grant, now: () => now});
    assert.equal((await service.send(grant, reply)).status, 'unknown');
    store.close();
    store = createMediaStore(path);
    service = createInteractionService({connector, store, getGrant: () => grant, now: () => now});
    const secondStore = createMediaStore(path);
    try {
      const second = createInteractionService({connector, store: secondStore, getGrant: () => grant, now: () => now});
      const retry = await Promise.all([service.send(grant, reply), second.send(grant, {...reply, windowStart: now - 60000})]);
      assert.deepEqual(retry.map(result => result.receipt.status), ['unknown', 'unknown']);
      assert.equal((await second.send(grant, {...reply, eventId: 'event-copy'})).status, 'duplicate');
      state.mode = 'visible';
      assert.equal((await service.send(grant, candidate)).status, 'visible');
      assert.equal((await service.send(grant, {...reply, eventId: 'event-2', parent: 'floor-2'})).status, 'visible');
      assert.equal((await service.send(grant, {...reply, eventId: 'event-3', parent: 'floor-3'})).status, 'rate_limited');
      assert.equal(state.sent.length, 3);
    } finally {secondStore.close();}
  } finally { store.close(); rmSync(root, {recursive: true, force: true}); }
});

test('known unknown receipts reconcile by exact public readback after a restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'kurumi-media-readback-'));
  const path = join(root, 'interactions.sqlite');
  const {state, connector} = interactionFixture();
  const publicRead = connector.readComment;
  let store = createMediaStore(path);
  const service = () => createInteractionService({connector, store, getGrant: () => grant, now: () => now});
  try {
    state.mode = 'read_timeout';
    const first = await service().send(grant, candidate);
    assert.equal(first.status, 'unknown');
    store.close();
    store = createMediaStore(path);
    state.mode = 'visible';
    connector.readComment = async request => ({...await publicRead(request), status: 'visible', text: '另一条评论'});
    await service().reconcile(grant);
    assert.equal((await service().send(grant, candidate)).receipt.status, 'unknown');
    connector.readComment = async request => ({...await publicRead(request), status: 'visible'});
    await service().reconcile(grant);
    assert.deepEqual({...((await service().send(grant, candidate)).receipt)}, {status: 'visible', commentId: first.commentId});
    assert.equal(state.sent.length, 1);
  } finally { store.close(); rmSync(root, {recursive: true, force: true}); }
});


test('readback failure retains the accepted comment identifier without allowing another send', async () => {
  const {state, connector} = interactionFixture();
  const store = createMediaStore(':memory:');
  try {
    const service = createInteractionService({connector, store, getGrant: () => grant, now: () => now});
    state.mode = 'read_timeout';
    const first = await service.send(grant, candidate);
    const retry = await service.send(grant, candidate);
    assert.deepEqual(first, {status: 'unknown', commentId: 'comment-1'});
    assert.deepEqual({...retry.receipt}, first);
    assert.equal(state.sent.length, 1);
  } finally {store.close();}
});
