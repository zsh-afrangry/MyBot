// Separate public cache, private plans, and observed account storage.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {
  checkApprovalGrant, confirmationProposalMatchesScope, createNaturalConfirmationBackend, ensureConfirmationGateSchema,
  markConfirmationProposalCommitted, markConfirmationProposalExpired, registerConfirmationProposal,
} from '../../packages/confirmation-core/dist/index.js';
import {fail, identifier, integer, keysOnly, object, validateJSON} from './policy.js';
import {project} from './content.js';

export const digest = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
export function canonical(value) {
  return Array.isArray(value) ? value.map(canonical) : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
}
export function privateDirectory(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) === path.parse(root).root) fail('invalid_config');
  let current = path.parse(root).root;
  for (const part of path.resolve(root).slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {fs.mkdirSync(current, {mode: 0o700});}
    catch (error) {if (error.code !== 'EEXIST') throw error;}
    if (!fs.lstatSync(current).isDirectory()) fail('invalid_config');
  }
  fs.chmodSync(root, 0o700);
}
function database(root, filename) {
  privateDirectory(root);
  const file = path.join(root, filename);
  const existing = fs.lstatSync(file, {throwIfNoEntry: false});
  if (existing && !existing.isFile()) fail('invalid_config');
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_RDWR, 0o600);
  try {fs.fchmodSync(fd, 0o600);} finally {fs.closeSync(fd);}
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
  return db;
}
export class PublicCache {
  constructor(root, {clock = Date.now} = {}) {
    this.clock = clock; this.db = database(root, 'public-cache.sqlite');
    this.db.exec('CREATE TABLE IF NOT EXISTS resources(key TEXT PRIMARY KEY, value TEXT NOT NULL, bytes INTEGER NOT NULL, at INTEGER NOT NULL)');
  }
  get(key) {
    const row = this.db.prepare('SELECT value FROM resources WHERE key=?').get(key);
    if (!row) return null;
    try {const data = JSON.parse(row.value); if (data.hash !== digest(data.data)) fail('cache_corrupt'); return data;} catch {fail('cache_corrupt');}
  }
  put(key, snapshot) {
    const value = JSON.stringify(snapshot), bytes = Buffer.byteLength(value);
    if (bytes > 24 * 1024 * 1024) fail('response_too_large');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR REPLACE INTO resources VALUES(?,?,?,?)').run(key, value, bytes, this.clock());
      // Only derived public cache rows are replaceable. This never touches private plans or delivery ledgers.
      while (true) {
        const {count, size} = this.db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(bytes),0) AS size FROM resources').get();
        if (count <= 500 && size <= 256 * 1024 * 1024) break;
        this.db.prepare('DELETE FROM resources WHERE key=(SELECT key FROM resources ORDER BY at,key LIMIT 1)').run();
      }
      this.db.exec('COMMIT');
    } catch (error) {this.db.exec('ROLLBACK'); throw error;}
  }
  close() {this.db.close();}
}
class ResultStore {
  constructor(root, filename, clock) {
    this.clock = clock;
    this.db = database(root, filename);
    this.db.exec('CREATE TABLE IF NOT EXISTS results(owner TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(owner,id));');
  }
  putResult(owner, payload) {
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text) > 16 * 1024 * 1024) fail('result_too_large');
    const id = digest(owner + '\n' + text);
    if (!this.db.prepare('SELECT 1 FROM results WHERE owner=? AND id=?').get(owner, id)) {
      if (this.db.prepare('SELECT COUNT(*) AS count FROM results WHERE owner=?').get(owner).count >= 10000) fail('result_limit');
      this.db.prepare('INSERT OR IGNORE INTO results VALUES(?,?,?,?)').run(owner, id, text, this.clock());
    }
    return id;
  }
  getResult(owner, id) {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/u.test(id)) fail('invalid_input');
    const row = this.db.prepare('SELECT payload FROM results WHERE owner=? AND id=?').get(owner, id);
    if (!row) fail('result_not_found');
    return JSON.parse(row.payload);
  }
  close() {this.db.close();}
}
export class PlanStore extends ResultStore {
  constructor(root, {clock = Date.now} = {}) {
    super(root, 'plans.sqlite', clock);
    this.db.exec(`CREATE TABLE IF NOT EXISTS plans(owner TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS requests(owner TEXT NOT NULL,key TEXT NOT NULL,hash TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(owner,key));`);
  }
  get(owner, id) {
    identifier(id);
    const row = this.db.prepare('SELECT * FROM plans WHERE owner=? AND id=?').get(owner, id);
    if (!row) fail('plan_not_found');
    return {id: row.id, version: row.version, name: row.name, kind: row.kind, updatedAt: row.updated_at, payload: JSON.parse(row.payload),
      nature: 'hypothetical-private-plan', notice: '方案条件不是已观测账号事实；不读取或修改浏览器档案。payload摘要由模型填写，核对或续算须用其中resultId读取原始计算input/output，不能只抄摘要。'};
  }
  list(owner, {query = '', offset = 0, limit = 8} = {}) {
    integer(offset, 0, 100000); integer(limit, 1, 30);
    if (typeof query !== 'string' || query.length > 128) fail('invalid_input');
    const rows = this.db.prepare('SELECT id,version,name,kind,updated_at AS updatedAt FROM plans WHERE owner=? ORDER BY updated_at DESC,id').all(owner)
      .filter(row => row.name.includes(query));
    return {items: rows.slice(offset, offset + limit), total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null};
  }
  catalog(owner, query = '') {
    if (typeof query !== 'string' || query.length > 128) fail('invalid_input');
    return this.db.prepare('SELECT id,version,name,kind,updated_at AS updatedAt FROM plans WHERE owner=? ORDER BY updated_at DESC,id').all(owner).filter(row => row.name.includes(query));
  }
  save(owner, request) {
    keysOnly(request, ['id', 'expectedVersion', 'name', 'kind', 'payload', 'requestKey'], ['name', 'kind', 'payload', 'requestKey']);
    validateJSON(request);
    if (typeof owner !== 'string' || !owner || typeof request.name !== 'string' || !request.name.trim() || request.name.length > 160
      || typeof request.kind !== 'string' || !/^[a-z][a-z_-]{0,47}$/u.test(request.kind) || !object(request.payload)
      || typeof request.requestKey !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/u.test(request.requestKey)) fail('invalid_input');
    if (request.id) {identifier(request.id); integer(request.expectedVersion, 1, 1000000000);} else if (request.expectedVersion !== undefined) fail('invalid_input');
    const hash = digest(canonical(request));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.db.prepare('SELECT hash,result FROM requests WHERE owner=? AND key=?').get(owner, request.requestKey);
      if (previous) {
        if (previous.hash !== hash) fail('idempotency_conflict');
        this.db.exec('COMMIT'); return JSON.parse(previous.result);
      }
      const id = request.id ?? randomUUID(), at = this.clock();
      if (request.id) {
        const current = this.get(owner, id);
        if (current.version !== request.expectedVersion) fail('version_conflict', {currentVersion: current.version});
        this.db.prepare('UPDATE plans SET version=version+1,name=?,kind=?,payload=?,updated_at=? WHERE owner=? AND id=? AND version=?')
          .run(request.name.trim(), request.kind, JSON.stringify(request.payload), at, owner, id, request.expectedVersion);
      } else {
        if (this.db.prepare('SELECT COUNT(*) AS count FROM plans WHERE owner=?').get(owner).count >= 1000) fail('plan_limit');
        this.db.prepare('INSERT INTO plans VALUES(?,?,1,?,?,?,?)').run(owner, id, request.name.trim(), request.kind, JSON.stringify(request.payload), at);
      }
      const result = this.get(owner, id);
      this.db.prepare('INSERT INTO requests VALUES(?,?,?,?)').run(owner, request.requestKey, hash, JSON.stringify(result));
      this.db.exec('COMMIT'); return result;
    } catch (error) {this.db.exec('ROLLBACK'); throw error;}
  }
  compare(owner, ids, paths) {
    if (!Array.isArray(ids) || ids.length < 2 || ids.length > 8 || new Set(ids).size !== ids.length || !Array.isArray(paths) || !paths.length || paths.length > 16) fail('invalid_input');
    return {items: ids.map(id => {const plan = this.get(owner, id); return {id, name: plan.name, version: plan.version, values: project(plan, paths)};}),
      notice: '仅比较选定方案与字段，不保证最优；字段缺失不是0。'};
  }
}

export const ACCOUNT_DOMAIN = 'promilia_account';
const accountSubject = 'owner';
const accountDb = 'accounts.sqlite';

export class AccountStore extends ResultStore {
  constructor(root, {clock = Date.now} = {}) {
    super(root, accountDb, clock);
    this.root = root;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS archives(owner TEXT PRIMARY KEY, revision TEXT NOT NULL, archive TEXT NOT NULL, skipped TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS account_requests(owner TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(owner,key));
      CREATE TABLE IF NOT EXISTS account_proposals(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, action TEXT NOT NULL, revision TEXT NOT NULL,
        hash TEXT NOT NULL, expires_at INTEGER NOT NULL, archive TEXT, skipped TEXT, receipt TEXT
      );
      CREATE INDEX IF NOT EXISTS account_proposals_owner ON account_proposals(owner);
    `);
    ensureConfirmationGateSchema(this.db);
  }
  nowUtc() {return Math.floor(this.clock() / 1000);}
  confirmationBackend() {
    return {id: 'kurumi-promilia-account', open: () => {
      const db = database(this.root, accountDb);
      try {
        return {natural: createNaturalConfirmationBackend(db, {domains: [ACCOUNT_DOMAIN], subjectId: accountSubject, now: () => this.nowUtc()}),
          listInboundConfirmationCandidates: () => [], recordInboundConfirmation: () => false, close: () => db.close()};
      } catch (error) {db.close(); throw error;}
    }};
  }
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {this.db.exec('ROLLBACK'); throw error;}
  }
  get(owner) {
    const row = this.db.prepare('SELECT revision,archive,skipped FROM archives WHERE owner=?').get(owner);
    return row ? {...row, doc: JSON.parse(row.archive), skippedSections: JSON.parse(row.skipped)} : null;
  }
  replace(owner, next, committedId = '') {
    if (next) this.db.prepare('INSERT OR REPLACE INTO archives VALUES(?,?,?,?)').run(owner, randomUUID(), next.archive, JSON.stringify(next.skippedSections));
    else this.db.prepare('DELETE FROM archives WHERE owner=?').run(owner);
    this.expireProposals(owner, committedId, true);
  }
  expireProposals(owner, except = '', all = false) {
    const now = this.nowUtc();
    const rows = this.db.prepare(`SELECT p.id FROM account_proposals p JOIN confirmation_proposals c ON c.proposal_id=p.id
      WHERE p.owner=? AND p.id<>? AND c.status='pending' AND (? OR p.expires_at<=?)`).all(owner, except, Number(all), now);
    for (const {id} of rows) {
      markConfirmationProposalExpired(this.db, {proposalId: id, subjectId: accountSubject, atUtc: now});
      this.db.prepare('UPDATE account_proposals SET archive=NULL,skipped=NULL WHERE id=?').run(id);
    }
  }
  previous(owner, key, hash) {
    const row = this.db.prepare('SELECT hash,receipt FROM account_requests WHERE owner=? AND key=?').get(owner, key);
    if (!row) return null;
    if (row.hash !== hash) fail('idempotency_conflict');
    return JSON.parse(row.receipt);
  }
  remember(owner, key, hash, receipt) {
    this.db.prepare('INSERT INTO account_requests VALUES(?,?,?,?)').run(owner, key, hash, JSON.stringify(receipt));
  }
  propose(owner, action, current, next, scope) {
    if (!scope) fail('confirmation_context_mismatch');
    this.expireProposals(owner);
    const proposalId = randomUUID(), createdAtUtc = this.nowUtc(), expiresAtUtc = createdAtUtc + 600;
    const archive = next?.archive ?? null, skipped = next ? JSON.stringify(next.skippedSections) : null;
    const payloadHash = digest([action, current.revision, archive, skipped]);
    registerConfirmationProposal(this.db, {proposalId, domain: ACCOUNT_DOMAIN, subjectId: accountSubject,
      actionKind: action, payloadHash, scope, createdAtUtc, expiresAtUtc});
    this.db.prepare('INSERT INTO account_proposals VALUES(?,?,?,?,?,?,?,?,NULL)')
      .run(proposalId, owner, action, current.revision, payloadHash, expiresAtUtc, archive, skipped);
    return {proposalId, payloadHash};
  }
  commit(owner, action, proposalId, scope, apply) {
    const row = this.db.prepare('SELECT * FROM account_proposals WHERE id=? AND owner=? AND action=?').get(proposalId, owner, action);
    if (!row) fail('invalid_proposal');
    const gate = {proposalId, domain: ACCOUNT_DOMAIN, subjectId: accountSubject, payloadHash: row.hash, scope};
    if (!scope || !confirmationProposalMatchesScope(this.db, gate)) fail('confirmation_context_mismatch');
    if (row.receipt) return JSON.parse(row.receipt);
    const nowUtc = this.nowUtc();
    if (row.expires_at <= nowUtc) fail('grant_expired');
    const current = this.get(owner);
    if (current?.revision !== row.revision) fail('account_snapshot_changed');
    if (row.hash !== digest([action, row.revision, row.archive, row.skipped])) fail('invalid_proposal');
    const authorization = checkApprovalGrant(this.db, {...gate, nowUtc, consume: true});
    if (!authorization.ok) fail(authorization.code);
    const next = row.archive === null ? null : {archive: row.archive, doc: JSON.parse(row.archive), skippedSections: JSON.parse(row.skipped)};
    const receipt = apply(current, next);
    this.replace(owner, next, proposalId);
    markConfirmationProposalCommitted(this.db, {proposalId, subjectId: accountSubject, atUtc: nowUtc});
    this.db.prepare('UPDATE account_proposals SET archive=NULL,skipped=NULL,receipt=? WHERE id=?').run(JSON.stringify(receipt), proposalId);
    return receipt;
  }
}
