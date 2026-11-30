import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {
  checkApprovalGrant, createNaturalConfirmationBackend, markConfirmationProposalCommitted,
  registerConfirmationProposal,
} from '../../packages/confirmation-core/dist/index.js';
import {dispatchInteraction, needsReadback, readPublicReceipt, verifyMediaAccount} from './interaction.js';
import {isMediaToken, MEDIA_CONFIRMATION_DOMAIN as domain, MediaError} from './policy.js';
import {schema} from './schema.js';

const subjectId = 'owner';
const hash = value => createHash('sha256').update(value).digest('hex');
const refusal = code => ({ok: false, code});

export function createMediaConfirmation({dbPath, connector, media, getPolicy, emit = () => {}, now = Date.now}) {
  const nowUtc = () => Math.floor(now() / 1000);
  const open = () => {
    const db = new DatabaseSync(dbPath, {timeout: 5000});
    try { db.exec(schema); return db; }
    catch (error) { db.close(); throw error; }
  };
  function withDb(fn, transaction = false) {
    const db = open();
    try {
      if (transaction) db.exec('BEGIN IMMEDIATE');
      const result = fn(db);
      if (transaction) db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    } finally { db.close(); }
  }
  function requirePolicy() {
    const policy = getPolicy();
    if (policy?.enabled !== true || !isMediaToken(policy.account) || !isMediaToken(policy.revision)) {
      throw new MediaError('interaction_disabled');
    }
    return {account: policy.account, revision: policy.revision};
  }
  const verifyCurrent = (plan, options) => {
    options.verify();
    const active = requirePolicy();
    if (plan.account !== active.account || plan.revision !== active.revision) throw new MediaError('authorization_changed');
  };
  async function inspect({url, parent}, signal) {
    if (parent === null) {
      const result = await media.read(url, {signal});
      if (!['read', 'metadata_only'].includes(result.status)) throw new MediaError(result.reason);
      return result.video;
    }
    const result = await media.discussion(url, {parent, signal});
    if (result.status !== 'listed') throw new MediaError(result.reason);
    if (result.items.length !== 1) throw new MediaError('floor_not_found');
    return result.video;
  }
  function approve(db, proposalId, scope, consume) {
    const row = db.prepare('SELECT plan, payload_hash, receipt FROM media_proposal WHERE id=?').get(proposalId);
    if (!row || hash(row.plan) !== row.payload_hash) return refusal('invalid_proposal');
    if (row.receipt) return {ok: true, status: 'duplicate', receipt: JSON.parse(row.receipt), previous: row};
    const authorization = checkApprovalGrant(db, {proposalId, domain, subjectId, payloadHash: row.payload_hash,
      scope, nowUtc: nowUtc(), consume});
    if (!authorization.ok) return authorization;
    if (consume) {
      db.prepare('UPDATE media_proposal SET receipt=? WHERE id=?').run('{"status":"unknown"}', proposalId);
      markConfirmationProposalCommitted(db, {proposalId, subjectId, atUtc: nowUtc()});
    }
    return {ok: true, plan: JSON.parse(row.plan)};
  }

  return {
    backend: {id: 'kurumi-media-interaction', open() {
      const db = open();
      try {
        return {natural: createNaturalConfirmationBackend(db, {subjectId, domains: [domain], now: nowUtc}),
          listInboundConfirmationCandidates: () => [], recordInboundConfirmation: () => false, close: () => db.close()};
      } catch (error) { db.close(); throw error; }
    }},
    async propose({url, parent = null, text}, options) {
      const {scope, signal} = options;
      if (typeof text !== 'string' || !text.trim() || Array.from(text).length > 500
          || (parent !== null && !isMediaToken(parent))) return refusal('invalid_arguments');
      const policy = requirePolicy();
      await verifyMediaAccount(connector, policy.account, signal);
      const video = await inspect({url, parent}, signal);
      const action = parent === null ? 'comment' : 'reply';
      const plan = {...policy, action, id: video.id, url: video.url, parent, text: text.trim()};
      verifyCurrent(plan, options);
      const proposalId = randomUUID();
      const frozen = JSON.stringify(plan);
      const payloadHash = hash(frozen), createdAtUtc = nowUtc();
      const presentationFacts = ['B 站账号：' + plan.account, '作品：' + plan.url,
        plan.parent ? '回复楼层：' + plan.parent : '操作：发表评论', '正文：' + plan.text];
      withDb(db => {
        registerConfirmationProposal(db, {proposalId, domain, subjectId, actionKind: 'media.' + action, payloadHash,
          scope, createdAtUtc, expiresAtUtc: createdAtUtc + 600});
        db.prepare('INSERT INTO media_proposal(id, plan, payload_hash) VALUES (?,?,?)').run(proposalId, frozen, payloadHash);
      }, true);
      return {ok: true, status: 'pending', proposalId, payloadHash, presentationFacts, previewText: presentationFacts.join('\n')};
    },
    async commit(proposalId, options) {
      const {scope, signal, runId} = options;
      if (typeof proposalId !== 'string' || !/^[a-f0-9-]{36}$/u.test(proposalId)) return refusal('invalid_proposal');
      const candidate = withDb(db => approve(db, proposalId, scope, false));
      if (candidate.previous) {
        let {receipt} = candidate;
        const {plan, receipt: prior} = candidate.previous;
        if (needsReadback(receipt)) {
          const request = JSON.parse(plan);
          verifyCurrent(request, options);
          const recovered = await readPublicReceipt({connector, request, commentId: receipt.commentId, signal});
          verifyCurrent(request, options);
          if (recovered?.status === 'visible') {
            const saved = withDb(db => db.prepare('UPDATE media_proposal SET receipt=? WHERE id=? AND receipt=?')
              .run(JSON.stringify(recovered), proposalId, prior));
            receipt = recovered;
            if (saved.changes) {
              try {emit({source: 'media', kind: 'media.reconcile', correlation: {runId},
                data: {bvid: request.id, parentId: request.parent ?? undefined, status: receipt.status,
                  commentId: receipt.commentId}});} catch {}
            }
          }
        }
        return {ok: true, status: 'duplicate', receipt};
      }
      if (!candidate.plan) return candidate;
      const {plan} = candidate;
      const checkCurrent = () => verifyCurrent(plan, options);
      checkCurrent();
      const video = await inspect(plan, signal);
      if (video.id !== plan.id) return refusal('interaction_target_mismatch');
      await verifyMediaAccount(connector, plan.account, signal);
      checkCurrent();
      const authorization = withDb(db => approve(db, proposalId, scope, true), true);
      if (!authorization.plan) {
        const {previous, ...result} = authorization;
        return result;
      }
      const {account, action, id, parent, text} = plan;
      const receipt = await dispatchInteraction({connector, request: {account, action, id, parent, text}, signal, checkCurrent,
        record: value => withDb(db => db.prepare('UPDATE media_proposal SET receipt=? WHERE id=?').run(JSON.stringify(value), proposalId))});
      try { emit({source: 'media', kind: 'media.interaction', correlation: {runId},
        data: {action, bvid: id, parentId: parent ?? undefined, status: receipt.status, commentId: receipt.commentId}}); } catch {}
      return {ok: true, status: receipt.status, receipt};
    },
  };
}
