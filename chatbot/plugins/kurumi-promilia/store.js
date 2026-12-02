// Public HTTP cache and a separate private plan store. No browser state or account imports.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fail, identifier, integer, keysOnly, object, validateJSON} from './policy.js';
import {project} from './content.js';

export const digest = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
export function canonical(value) {
  return Array.isArray(value) ? value.map(canonical) : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
}
function database(root, filename) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) fail('invalid_config');
  let current = path.parse(root).root;
  for (const part of root.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {if (fs.lstatSync(current).isSymbolicLink() || !fs.lstatSync(current).isDirectory()) fail('invalid_config');}
    catch (error) {if (error.code !== 'ENOENT') throw error; fs.mkdirSync(current, {mode: 0o700});}
  }
  fs.chmodSync(root, 0o700);
  const file = path.join(root, filename);
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) fail('invalid_config');
  const db = new DatabaseSync(file); fs.chmodSync(file, 0o600);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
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
export class PlanStore {
  constructor(root, {clock = Date.now} = {}) {
    this.clock = clock; this.db = database(root, 'plans.sqlite');
    this.db.exec(`CREATE TABLE IF NOT EXISTS plans(owner TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS requests(owner TEXT NOT NULL,key TEXT NOT NULL,hash TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(owner,key));
      CREATE TABLE IF NOT EXISTS results(owner TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(owner,id));`);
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
  putResult(owner, payload) {
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text) > 16 * 1024 * 1024) fail('result_too_large');
    const id = digest(owner + '\n' + text);
    if (!this.db.prepare('SELECT 1 FROM results WHERE owner=? AND id=?').get(owner, id)) {
      if (this.db.prepare('SELECT COUNT(*) AS count FROM results WHERE owner=?').get(owner).count >= 10000) fail('result_limit');
      this.db.prepare('INSERT INTO results VALUES(?,?,?,?)').run(owner, id, text, this.clock());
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
