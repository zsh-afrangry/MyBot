// Read-only native transcript adapter shared by diagnostics and domain readers.
// No identity inference, memory masks, plugin imports or writes to the host database.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {brotliDecompressSync, zstdDecompressSync} from 'node:zlib';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const MAX_DECOMPRESS_BYTES = 64 * 1024 * 1024;
const decodeTranscriptEvent = (json, zstd) => {
  if (typeof json === 'string' && json.trim()) return json;
  if (zstd == null || zstd.byteLength === 0) return '';
  return zstdDecompressSync(Buffer.from(zstd), {maxOutputLength: MAX_DECOMPRESS_BYTES}).toString('utf8');
};
function decodeTrajectoryPayload(json, payload, codec) {
  if (typeof json === 'string' && json.trim()) return json;
  if (!payload) return '';
  const bytes = Buffer.from(payload);
  if (codec === 'br') return brotliDecompressSync(bytes, {maxOutputLength: MAX_DECOMPRESS_BYTES}).toString('utf8');
  if (codec === 'zstd') return zstdDecompressSync(bytes, {maxOutputLength: MAX_DECOMPRESS_BYTES}).toString('utf8');
  if (!codec || codec === 'identity' || codec === 'plain' || codec === 'json') return bytes.toString('utf8');
  throw Error(`Unsupported trajectory codec: ${codec}`);
}
export function readHostRecords(file, {from = 0, to = Number.MAX_SAFE_INTEGER, sessionKey, sessionId, archives = false, afterSessionSeq, knownArchives, onIssue} = {}) {
  const emptyWatermarks = {sessionSeq: {}, archives: {}};
  if (!fs.existsSync(file)) return {rows: [], windows: [], watermarks: emptyWatermarks};
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA busy_timeout=2000; BEGIN');
    let windows = [];
    try {windows = db.prepare(`SELECT session_id AS sessionId, session_key AS sessionKey, created_at AS createdAt,
      updated_at AS updatedAt, channel, account_id AS accountId, chat_type AS chatType,
      primary_conversation_id AS conversationId FROM session_windows${sessionId ? ' WHERE session_id=?' : ''}`).all(...(sessionId ? [sessionId] : []));} catch { /* legacy diagnostics */ }
    const windowMap = new Map(windows.map(w => [w.sessionId, w]));
    const getValue = (value, key) => value instanceof Map ? value.get(key) : value?.[key];
    const getAfterSeq = sid => { const raw = getValue(afterSessionSeq, sid); if (raw === undefined || raw === null) return null; const value = Number(raw); return Number.isInteger(value) ? value : null; };
    const watermarks = {sessionSeq: Object.fromEntries(afterSessionSeq instanceof Map ? afterSessionSeq : Object.entries(afterSessionSeq ?? {})), archives: {}};
    const rows = [], seen = new Set();
    const add = (id, seq, raw, createdAt, window, source) => {
      const record = JSON.parse(raw), eventHash = hash(raw), at = Date.parse(record.timestamp) || Number(record.timestamp) || createdAt;
      if (at < from || at > to || (sessionKey && window?.sessionKey !== sessionKey) || (sessionId && id !== sessionId)) return;
      const key = JSON.stringify([id, seq, eventHash]); if (seen.has(key)) return; seen.add(key);
      rows.push({sessionId: id, seq, eventHash, record, raw, createdAt: at, window, source});
    };
    const readRows = (query, params) => {
      for (const row of db.prepare(query).iterate(...params)) {
        watermarks.sessionSeq[row.session_id] = watermarks.sessionSeq[row.session_id] === undefined ? row.seq : Math.max(Number(watermarks.sessionSeq[row.session_id]), row.seq);
        try {
          const raw = decodeTranscriptEvent(row.event_json, row.event_zstd);
          if (!raw || !raw.trim()) continue;
          add(row.session_id, row.seq, raw, row.created_at, windowMap.get(row.session_id), 'transcript_events');
        } catch (error) { if (typeof onIssue === 'function') { onIssue(error); continue; } throw error; }
      }
    };
    const select = 'SELECT session_id, seq, event_json, event_zstd, created_at FROM transcript_events WHERE ';
    const readSession = sid => {
      const after = getAfterSeq(sid);
      if (after !== null) readRows(`${select}session_id=? AND seq>? AND created_at BETWEEN ? AND ? ORDER BY created_at,seq`, [sid, after, from, to]);
      else readRows(`${select}session_id=? AND created_at BETWEEN ? AND ? ORDER BY created_at,seq`, [sid, from, to]);
    };
    if (sessionId) readSession(sessionId);
    else if (sessionKey) {
      const sessionIds = windows.filter(w => w.sessionKey === sessionKey).map(w => w.sessionId);
      for (const sid of sessionIds) readSession(sid);
    } else {
      for (const row of db.prepare(`${select}created_at BETWEEN ? AND ? ORDER BY created_at,seq`).iterate(from, to)) {
        const after = getAfterSeq(row.session_id);
        if (after !== null && row.seq <= after) continue;
        watermarks.sessionSeq[row.session_id] = watermarks.sessionSeq[row.session_id] === undefined ? row.seq : Math.max(Number(watermarks.sessionSeq[row.session_id]), row.seq);
        try { const raw = decodeTranscriptEvent(row.event_json, row.event_zstd); if (raw?.trim()) add(row.session_id, row.seq, raw, row.created_at, windowMap.get(row.session_id), 'transcript_events'); }
        catch (error) { if (typeof onIssue === 'function') onIssue(error); else throw error; }
      }
    }
    if (archives && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_transcript_archives'").get()) {
      const filter = sessionId ? ' WHERE session_id=?' : sessionKey ? ' WHERE session_key=?' : '';
      const query = `SELECT rowid, archive_name,session_id,session_key,archive_sha256,encoding,created_at,length(archive_blob) AS archive_bytes FROM session_transcript_archives${filter} ORDER BY created_at`;
      const selector = sessionId || sessionKey;
      for (const row of db.prepare(query).iterate(...(selector ? [selector] : []))) {
        if (sessionKey && row.session_key !== sessionKey) continue;
        const known = getValue(knownArchives, row.archive_name);
        if (known && known.sha256 === row.archive_sha256 && known.bytes === row.archive_bytes) { watermarks.archives[row.archive_name] = known; continue; }
        const bytes = Buffer.from(db.prepare('SELECT archive_blob FROM session_transcript_archives WHERE rowid=?').get(row.rowid).archive_blob); if (hash(bytes) !== row.archive_sha256) throw Error('Transcript archive hash mismatch');
        if (!['zstd', 'identity', 'jsonl', 'plain'].includes(row.encoding)) throw Error('Unsupported transcript archive encoding');
        const text = (row.encoding === 'zstd' ? zstdDecompressSync(bytes, {maxOutputLength: 64 * 1024 * 1024}) : bytes).toString('utf8');
        const lines = text.trimEnd().split('\n'), header = JSON.parse(lines.shift());
        if (header.type !== 'session' || header.id !== row.session_id) throw Error('Transcript archive identity mismatch');
        const window = windowMap.get(row.session_id) ?? {sessionId: row.session_id, sessionKey: row.session_key};
        lines.forEach((line, i) => add(row.session_id, i + 1, line, row.created_at, window, 'session_transcript_archives'));
        watermarks.archives[row.archive_name] = {sha256: row.archive_sha256, bytes: bytes.byteLength};
      }
    }
    db.exec('COMMIT'); return {rows: rows.sort((a,b) => a.createdAt - b.createdAt || a.seq - b.seq), windows, watermarks};
  } finally {db.close();}
}
export function readTrajectoryRecords(file, {from = 0, to = Number.MAX_SAFE_INTEGER, sessionKey, sessionId, runId, onIssue} = {}) {
  if (!fs.existsSync(file)) return {rows: [], windows: []};
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    db.exec('PRAGMA busy_timeout=2000; BEGIN');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trajectory_runtime_events'").get()) {
      db.exec('COMMIT');
      return {rows: [], windows: []};
    }
    let windows = [];
    try {
      windows = db.prepare(`SELECT session_id AS sessionId, session_key AS sessionKey, created_at AS createdAt,
        updated_at AS updatedAt, channel, account_id AS accountId, chat_type AS chatType,
        primary_conversation_id AS conversationId FROM session_windows${sessionId ? ' WHERE session_id=?' : ''}`).all(...(sessionId ? [sessionId] : []));
    } catch { /* legacy diagnostics */ }
    const windowMap = new Map(windows.map(w => [w.sessionId, w]));
    const cols = new Set(db.prepare('PRAGMA table_info(trajectory_runtime_events)').all().map(c => c.name));
    const selectCols = ['session_id', 'seq', 'run_id', 'event_json', 'created_at',
      cols.has('event_payload') ? 'event_payload' : 'NULL AS event_payload',
      cols.has('event_codec') ? 'event_codec' : 'NULL AS event_codec'];
    const where = ['created_at BETWEEN ? AND ?'];
    const params = [from, to];
    if (sessionId) { where.push('session_id=?'); params.push(sessionId); }
    if (runId) { where.push('run_id=?'); params.push(runId); }
    const rows = [];
    for (const row of db.prepare(`SELECT ${selectCols.join(', ')} FROM trajectory_runtime_events WHERE ${where.join(' AND ')} ORDER BY created_at, seq`).iterate(...params)) {
      const window = windowMap.get(row.session_id);
      if (sessionKey && window?.sessionKey && window.sessionKey !== sessionKey) continue;
      try {
        const raw = decodeTrajectoryPayload(row.event_json, row.event_payload, row.event_codec);
        if (!raw) continue;
        const record = JSON.parse(raw);
        const resolvedSessionKey = record.sessionKey ?? window?.sessionKey;
        if (sessionKey && resolvedSessionKey !== sessionKey) continue;
        const at = Date.parse(record.ts ?? record.timestamp) || Number(row.created_at);
        if (at < from || at > to) continue;
        rows.push({
          sessionId: row.session_id,
          seq: row.seq,
          runId: row.run_id ?? record.runId ?? undefined,
          eventHash: hash(raw),
          record,
          createdAt: at,
          window,
        });
      } catch (error) {
        onIssue?.(error);
      }
    }
    db.exec('COMMIT');
    return {rows: rows.sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq), windows};
  } finally { db.close(); }
}
export function messageText(content) {
  return typeof content === 'string' ? content : Array.isArray(content) ? content.filter(p => p?.type === 'text').map(p => p.text ?? '').join('\n') : '';
}
