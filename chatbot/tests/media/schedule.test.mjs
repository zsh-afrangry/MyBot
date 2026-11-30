import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createMediaHost} from '../../plugins/kurumi-media/host.js';
import {createMediaSchedule} from '../../plugins/kurumi-media/schedule.js';
import {createInteractionService} from '../../plugins/kurumi-media/interaction.js';
import {createMediaService} from '../../plugins/kurumi-media/service.js';
import {createMediaStore} from '../../plugins/kurumi-media/store.js';
import {withAccess} from '../access-control/fixtures.mjs';
import {interactionFixture, mediaFixture, subtitleFact, videoId} from './fixture.mjs';

test('a claimed window runs once; paused and revoked policies prevent public effects', async () => {
  const store = createMediaStore(':memory:');
  const {state, connector} = interactionFixture();
  let time = 1800000000000;
  let control = {enabled: true, paused: false, account: 'kurumi-test', intervalMs: 60000,
    grant: {enabled: true, account: 'kurumi-test', revision: 'v1', dailyLimit: 3, startHourUtc: 0,
      endHourUtc: 24, expiresAt: time + 240000, videos: [videoId], actions: ['comment', 'reply']}};
  const getControl = () => control, now = () => time;
  let revoke = false;
  const decide = async stage => {
    if (stage === 'select') return videoId;
    if (stage === 'understand') return {observation: subtitleFact, evidenceId: 'e1'};
    if (revoke) control = {...control, grant: {...control.grant, enabled: false}};
    return {action: 'comment', text: '新的港口纪事。'};
  };
  const schedule = createMediaSchedule({store, media: createMediaService(mediaFixture()), getControl, now, decide,
    interactions: createInteractionService({store, connector, getGrant: () => control.grant, now})});
  try {
    assert.equal((await schedule({windowStart: time})).receipt.status, 'visible');
    assert.equal((await schedule({windowStart: time})).status, 'duplicate_window');
    time += 60000;
    control.paused = true;
    assert.equal((await schedule({windowStart: time})).status, 'paused');
    control.paused = false;
    revoke = true;
    await assert.rejects(schedule({windowStart: time}), {code: 'schedule_changed'});
    assert.equal(state.sent.length, 1);
  } finally {store.close();}
});

test('the configured host never transfers a scheduled grant to another Bilibili account', () => {
  const grant = {enabled: true, account: '810101', revision: 'v1', dailyLimit: 1, startHourUtc: 0,
    endHourUtc: 24, expiresAt: 1800000000000, videos: [videoId], actions: ['comment']};
  function loadControl(account, allowInteraction) {
    const bilibili = {account};
    const entry = {enabled: true, config: {bilibili, schedule: {enabled: true, intervalMs: 60000, grant}}};
    const config = withAccess({plugins: {entries: {'kurumi-media': entry}}});
    config.channels['kurumi-qq'].accessControl.subjects[0].permissions['media.interact'] = allowInteraction;
    const api = {config, runtime: {state: {resolveStateDir: () => '/unused-media-state'}}};
    return createMediaHost({api, bilibili}).schedule.getControl();
  }
  assert.deepEqual(loadControl(grant.account, true).grant, grant);
  const otherAccount = loadControl('810102', true);
  assert.equal(otherAccount.enabled, true);
  assert.equal(otherAccount.grant, undefined);
  assert.equal(loadControl(grant.account, false).grant, undefined);
});

test('the host timer dispatches a current window and aborts pending work on stop', async t => {
  const {createMediaTimer} = await import('../../plugins/kurumi-media/schedule.js');
  const {setTimeout: wait} = await import('node:timers/promises');
  let started, stopped = false;
  const entry = new Promise(resolve => {started = resolve;});
  const timer = createMediaTimer({getControl: () => ({enabled: true, intervalMs: 60000}), now: () => 1800000030000,
    async runWindow({windowStart, signal}) {
      assert.equal(windowStart, 1800000000000);
      started();
      await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
      stopped = true;
    }});
  t.after(() => timer.stop());
  timer.start();
  const timeout = new AbortController();
  try {
    await Promise.race([entry, wait(1000, null, {signal: timeout.signal}).then(() => assert.fail('timer did not run'))]);
  } finally {timeout.abort();}
  await timer.stop();
  assert(stopped);
});
