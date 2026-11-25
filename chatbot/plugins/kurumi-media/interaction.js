import {createHash} from 'node:crypto';
import {DYNAMIC_ID, isBilibiliId, isMediaToken as isToken, MediaError, VIDEO_ID} from './policy.js';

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
    && (grant.posts === undefined || (Array.isArray(grant.posts) && grant.posts.length <= 20
        && grant.posts.every(id => typeof id === 'string' && DYNAMIC_ID.test(id))))
    && Number.isInteger(grant.startHourUtc) && Number.isInteger(grant.endHourUtc)
    && grant.startHourUtc >= 0 && grant.startHourUtc < grant.endHourUtc && grant.endHourUtc <= 24;
}

export function grantActive(grant, at) {
  if (!validMediaGrant(grant) || at >= grant.expiresAt) return false;
  const hour = new Date(at).getUTCHours();
  return hour >= grant.startHourUtc && hour < grant.endHourUtc;
}

export function readReplyNotifications(value, account, allowedIds) {
  if (!Array.isArray(value) || value.length > 30) throw new MediaError('invalid_notifications');
  const seen = new Set(), results = [];
  for (const row of value) {
    if (row?.account !== account || !isToken(row.eventId) || !isToken(row.parent) || !isBilibiliId(row.id)
        || typeof row.text !== 'string') throw new MediaError('invalid_notifications');
    if (!allowedIds.includes(row.id) || seen.has(row.eventId)) continue;
    seen.add(row.eventId);
    results.push({eventId: row.eventId, id: row.id, parent: row.parent, text: row.text.slice(0, 1000)});
  }
  return results;
}

export function createInteractionService({connector, store, getGrant, now = Date.now, emit = () => {}}) {
  const trace = (data) => { try {emit(data);} catch {} };
  function verifyGrant(grant, verify) {
    verify?.();
    const current = getGrant();
    if (!grantActive(current, now()) || hash(current) !== hash(grant)) throw new MediaError('authorization_changed');
  }
  return {
    async notifications(grant, {signal, verify} = {}) {
      verifyGrant(grant, verify);
      await verifyMediaAccount(connector, grant.account, signal);
      const allowed = [...grant.videos, ...(grant.posts ?? [])];
      const rows = await connector.notifications({account: grant.account, ids: allowed, signal});
      signal?.throwIfAborted();
      verifyGrant(grant, verify);
      return readReplyNotifications(rows, grant.account, allowed);
    },
    async send(grant, {action, id, parent, eventId, text, windowStart}, {signal, verify, runId} = {}) {
      verifyGrant(grant, verify);
      const allowed = [...grant.videos, ...(grant.posts ?? [])];
      if (!grant.actions.includes(action) || !allowed.includes(id)
          || typeof text !== 'string' || !text.trim() || Array.from(text).length > 500
          || !Number.isSafeInteger(windowStart) || windowStart < 0 || windowStart > now()
          || (action === 'reply' ? !isToken(parent) || !isToken(eventId) : parent != null || eventId != null)) {
        throw new MediaError('interaction_not_authorized');
      }
      await verifyMediaAccount(connector, grant.account, signal);
      signal?.throwIfAborted();
      verifyGrant(grant, verify);
      if (action === 'reply') {
        const rows = await connector.notifications({account: grant.account, ids: allowed, signal});
        signal?.throwIfAborted();
        verifyGrant(grant, verify);
        if (!readReplyNotifications(rows, grant.account, allowed).some(row =>
          row.eventId === eventId && row.id === id && row.parent === parent)) throw new MediaError('notification_target_mismatch');
      }
      const operation = hash(action === 'reply' ? [action, eventId] : [action, id, windowStart]);
      const request = {account: grant.account, action, id, parent: parent ?? null, text: text.trim()};
      const day = new Date(now()).toISOString().slice(0, 10);
      const reserved = store.reserve({...request, operation, windowStart, day, dailyLimit: grant.dailyLimit});
      let result = reserved;
      if (reserved.status === 'reserved') {
        const checkCurrent = () => { signal?.throwIfAborted(); verifyGrant(grant, verify); };
        result = await dispatchInteraction({connector, request, signal, checkCurrent,
          record: receipt => store.finish(grant.account, operation, receipt)});
      }
      trace({kind: 'media.interaction', runId, action, bvid: id, parentId: parent ?? undefined,
        status: result.status, commentId: result.commentId});
      return result;
    },
  };
}

export async function verifyMediaAccount(connector, account, signal) {
  signal?.throwIfAborted();
  const state = await connector.account({signal});
  signal?.throwIfAborted();
  if (state?.status !== 'ready') throw new MediaError('account_unavailable');
  if (state.account !== account) throw new MediaError('account_mismatch');
}

// The caller durably reserves the operation before dispatch. Preserve a verified
// identifier before readback so an interrupted read cannot lose it.
export async function dispatchInteraction({connector, request, signal, checkCurrent, record}) {
  let receipt;
  try {
    checkCurrent();
    receipt = receiptFor(await connector.send(request, {signal, checkCurrent}), request);
  } catch {
    receipt = {status: 'unknown'};
  }
  record(receipt);
  if (!receipt.commentId) return receipt;
  const {account, id} = request;
  const {commentId} = receipt;
  try {
    const row = await connector.readComment({account, id, commentId, parent: request.parent}, {signal});
    receipt = {...receiptFor(row, request, commentId), commentId};
  } catch {
    receipt = {status: 'unknown', commentId};
  }
  record(receipt);
  return receipt;
}

function receiptFor(row, request, commentId) {
  if (!row || !VALID_RECEIPTS.has(row.status) || row.account !== request.account
      || row.id !== request.id || (row.parent ?? null) !== request.parent
      || (commentId && row.commentId !== commentId)) return {status: 'unknown'};
  if (row.status === 'failed' || row.status === 'unknown') return {status: row.status};
  if (!isToken(row.commentId) || row.text !== request.text) return {status: 'unknown'};
  return {status: row.status, commentId: row.commentId};
}
