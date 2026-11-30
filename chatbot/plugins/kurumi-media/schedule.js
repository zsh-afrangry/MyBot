import {randomUUID} from 'node:crypto';
import {exploreMedia} from './explore.js';
import {grantActive} from './interaction.js';
import {MediaError} from './policy.js';

// The host owns scheduling and configuration. The model receives data and returns
// a choice, with no authority to set a window, account, notification ID, or URL.
export function createMediaSchedule({media, interactions, store, getControl, decide, emit = () => {}, now = Date.now}) {
  const trace = (data) => { try {emit(data);} catch {} };
  return async function runWindow({windowStart, signal} = {}) {
    const runId = randomUUID();
    const control = structuredClone(getControl());
    if (control?.enabled !== true || control.paused === true) return {status: 'paused'};
    const configKey = JSON.stringify(control);
    const verify = () => {
      signal?.throwIfAborted();
      if (JSON.stringify(getControl()) !== configKey) throw new MediaError('schedule_changed');
    };
    if (typeof control.account !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/u.test(control.account)
        || !Number.isSafeInteger(control.intervalMs) || control.intervalMs < 60000
        || !Number.isSafeInteger(windowStart) || windowStart !== Math.floor(now() / control.intervalMs) * control.intervalMs) {
      throw new MediaError('invalid_schedule_window');
    }
    verify();
    if (!store.claimWindow(control.account, windowStart)) {
      trace({kind: 'media.window', runId, windowStart, status: 'duplicate_window'});
      return {status: 'duplicate_window'};
    }
    trace({kind: 'media.window', runId, windowStart, status: 'started'});
    const choose = async (stage, data) => {
      verify();
      const result = await decide(stage, data, {signal});
      verify();
      return result;
    };
    try {
      const reading = await exploreMedia({media, decide: choose, discovery: control.discovery, signal});
      trace({kind: 'media.explore', runId, windowStart, status: reading.status, bvid: reading.video?.id,
        code: reading.reason, source: control.discovery?.source, evidenceKinds: reading.evidence?.map(item => item.kind)});
      const finish = (status, fields = {}) => {
        trace({kind: 'media.window', runId, windowStart, status});
        return {status, runId, reading, ...fields};
      };
      const grant = control.grant;
      if (grant?.account !== control.account || !grantActive(grant, now())) return finish('read_only');
      const options = {signal, verify, runId};
      await interactions.reconcile?.(grant, options);
      const allowComment = grant.actions.includes('comment') && reading.status === 'read' && grant.videos.includes(reading.video.id);
      const eligible = grant.actions.includes('reply') ? await interactions.notifications(grant, options) : [];
      if (!allowComment && !eligible.length) return finish('silent');
      const choices = eligible.map((note, index) => ({choice: index + 1, text: note.text, inReplyTo: note.inReplyTo,
        author: note.author}));
      const decision = await choose('interact', {video: allowComment ? reading : null, notifications: choices});
      if (decision?.action === 'silent') return finish('silent');
      let target;
      if (decision?.action === 'comment' && allowComment) target = {id: reading.video.id};
      if (decision?.action === 'reply' && Number.isSafeInteger(decision.choice) && decision.choice > 0) {
        const row = eligible[decision.choice - 1];
        if (row) target = {id: row.id, parent: row.parent, eventId: row.eventId};
      }
      if (!target) throw new MediaError('invalid_interaction_choice');
      const receipt = await interactions.send(grant, {...target, action: decision.action,
        text: decision.text, windowStart}, options);
      return finish('interaction', {receipt, interaction: decision.action});
    } catch (error) {
      trace({kind: 'media.window', runId, windowStart, status: 'failed',
        code: error instanceof MediaError ? error.code : 'run_failed'});
      throw error;
    }
  };
}

// Each tick derives the current window from the same configured interval used
// by runWindow. The ledger owns duplicate suppression across service restarts.
export function createMediaTimer({runWindow, getControl, now = Date.now, onError = () => {}}) {
  let controller, timer, pending;
  function next(active, delay) {
    timer = setTimeout(() => {pending = tick(active);}, delay);
    timer.unref();
  }
  async function tick(active) {
    try {
      const {enabled, paused, intervalMs} = getControl() ?? {};
      if (!active.signal.aborted && enabled === true && paused !== true
          && Number.isSafeInteger(intervalMs) && intervalMs >= 60000) {
        const windowStart = Math.floor(now() / intervalMs) * intervalMs;
        await runWindow({windowStart, signal: active.signal});
      }
    } catch (error) {
      if (!active.signal.aborted) onError(error);
    } finally {
      if (!active.signal.aborted) next(active, 60000);
    }
  }
  return {
    start() {
      if (controller) return;
      controller = new AbortController();
      next(controller, 0);
    },
    async stop() {
      if (!controller) return;
      controller.abort();
      clearTimeout(timer);
      await pending;
      controller = undefined;
      pending = undefined;
    },
  };
}
