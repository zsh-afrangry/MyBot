import {createHash} from 'node:crypto';
import {MediaError, VIDEO_ID} from './policy.js';

const TOKEN = /^[a-zA-Z0-9_-]{1,96}$/u;
const isToken = value => typeof value === 'string' && TOKEN.test(value);
const isVideo = value => typeof value === 'string' && VIDEO_ID.test(value);
const VALID_RECEIPTS = new Set(['accepted', 'visible', 'pending_review', 'failed', 'unknown']);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function validMediaGrant(grant) {
  return grant?.enabled === true && isToken(grant.account) && isToken(grant.revision)
    && Number.isSafeInteger(grant.expiresAt) && Number.isSafeInteger(grant.dailyLimit)
    && grant.dailyLimit >= 1 && grant.dailyLimit <= 10
    && Array.isArray(grant.actions) && grant.actions.length > 0
    && grant.actions.every(action => action === 'comment' || action === 'reply')
    && Array.isArray(grant.videos) && grant.videos.length <= 20 && grant.videos.every(isVideo)
    && Number.isInteger(grant.startHourUtc) && Number.isInteger(grant.endHourUtc)
    && grant.startHourUtc >= 0 && grant.startHourUtc < grant.endHourUtc && grant.endHourUtc <= 24;
}

export function grantActive(grant, at) {
  if (!validMediaGrant(grant) || at >= grant.expiresAt) return false;
  const hour = new Date(at).getUTCHours();
  return hour >= grant.startHourUtc && hour < grant.endHourUtc;
}

export function readReplyNotifications(value, account, allowedVideos) {
  if (!Array.isArray(value) || value.length > 30) throw new MediaError('invalid_notifications');
  const seen = new Set(), results = [];
  for (const row of value) {
    if (row?.account !== account || !isToken(row.eventId) || !isToken(row.parent) || !isVideo(row.id)
        || typeof row.text !== 'string') throw new MediaError('invalid_notifications');
    if (!allowedVideos.includes(row.id) || seen.has(row.eventId)) continue;
    seen.add(row.eventId);
    results.push({eventId: row.eventId, id: row.id, parent: row.parent, text: row.text.slice(0, 1000)});
  }
  return results;
}

export function createInteractionService({connector, store, getGrant, now = Date.now, emit = () => {}}) {
  const trace = (data) => { try {emit(data);} catch {} };
  async function verifyAccount(account, signal) {
    signal?.throwIfAborted();
    const state = await connector.account({signal});
    signal?.throwIfAborted();
    if (state?.status !== 'ready') throw new MediaError('account_unavailable');
    if (state.account !== account) throw new MediaError('account_mismatch');
  }
  function verifyGrant(grant, verify) {
    verify?.();
    const current = getGrant();
    if (!grantActive(current, now()) || hash(current) !== hash(grant)) throw new MediaError('authorization_changed');
  }
  return {
    async notifications(grant, {signal, verify} = {}) {
      verifyGrant(grant, verify);
      await verifyAccount(grant.account, signal);
      const rows = await connector.notifications({account: grant.account, signal});
      signal?.throwIfAborted();
      verifyGrant(grant, verify);
      return readReplyNotifications(rows, grant.account, grant.videos);
    },
    async send(grant, {action, id, parent, eventId, text, windowStart}, {signal, verify, runId} = {}) {
      verifyGrant(grant, verify);
      if (!grant.actions.includes(action) || !grant.videos.includes(id)
          || typeof text !== 'string' || !text.trim() || Array.from(text).length > 500
          || !Number.isSafeInteger(windowStart) || windowStart < 0 || windowStart > now()
          || (action === 'reply' ? !isToken(parent) || !isToken(eventId) : parent != null || eventId != null)) {
        throw new MediaError('interaction_not_authorized');
      }
      await verifyAccount(grant.account, signal);
      signal?.throwIfAborted();
      verifyGrant(grant, verify);
      if (action === 'reply') {
        const rows = await connector.notifications({account: grant.account, signal});
        signal?.throwIfAborted();
        verifyGrant(grant, verify);
        if (!readReplyNotifications(rows, grant.account, grant.videos).some(row =>
          row.eventId === eventId && row.id === id && row.parent === parent)) throw new MediaError('notification_target_mismatch');
      }
      const operation = hash(action === 'reply' ? [action, eventId] : [action, id, windowStart]);
      const request = {account: grant.account, action, id, parent: parent ?? null, text: text.trim()};
      const day = new Date(now()).toISOString().slice(0, 10);
      const reserved = store.reserve({...request, operation, windowStart, day, dailyLimit: grant.dailyLimit});
      let result = reserved;
      if (reserved.status === 'reserved') {
        // The durable reservation starts unknown. Failure or exit after dispatch never permits retransmission.
        try {
          const checkCurrent = () => { signal?.throwIfAborted(); verifyGrant(grant, verify); };
          checkCurrent();
          const raw = await connector.send(request, {signal, checkCurrent});
          result = receiptFor(raw, request);
        } catch {
          result = {status: 'unknown'};
        }
        // Preserve a verified identifier before a second network call. A read
        // failure cannot erase evidence recorded at the dispatch boundary.
        store.finish(grant.account, operation, result);
        if (result.commentId) {
          const {commentId} = result;
          try {
            const readback = await connector.readComment({account: request.account, id, commentId}, {signal});
            result = {...receiptFor(readback, request, commentId), commentId};
          } catch {
            result = {status: 'unknown', commentId};
          }
          store.finish(grant.account, operation, result);
        }
      }
      trace({kind: 'media.interaction', runId, action, bvid: id, parent: parent ?? undefined,
        status: result.status, commentId: result.commentId});
      return result;
    },
  };
}

function receiptFor(row, request, commentId) {
  if (!row || !VALID_RECEIPTS.has(row.status) || row.account !== request.account
      || row.id !== request.id || (row.parent ?? null) !== request.parent
      || (commentId && row.commentId !== commentId)) return {status: 'unknown'};
  if (row.status === 'failed' || row.status === 'unknown') return {status: row.status};
  if (!isToken(row.commentId) || row.text !== request.text) return {status: 'unknown'};
  return {status: row.status, commentId: row.commentId};
}
