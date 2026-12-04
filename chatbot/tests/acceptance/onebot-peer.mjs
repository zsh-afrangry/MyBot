import assert from 'node:assert/strict';
import {once} from 'node:events';
import {constants, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {basename, extname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket, WebSocketServer} from 'ws';
import {scenarioSignal} from './scenario-lifecycle.mjs';

export async function waitForAcceptance(read, description, {timeoutMs = 15000, pollMs = 30, signal = scenarioSignal} = {}) {
  const deadline = performance.now() + timeoutMs;
  do {
    signal?.throwIfAborted();
    const value = await read();
    if (value) return value;
    if (performance.now() >= deadline) break;
    await delay(pollMs, undefined, {signal});
  } while (true);
  throw Error('Timed out waiting for ' + description);
}

export function textOfSend(entry) {
  return entry.message.filter(segment => segment.type === 'text').map(segment => segment.data.text).join('');
}

// Test-only peer. It accepts only its own loopback connection and identities.
export function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return {ext: 'png', contentType: 'image/png'};
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return {ext: 'jpg', contentType: 'image/jpeg'};
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) return {ext: 'gif', contentType: 'image/gif'};
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return {ext: 'webp', contentType: 'image/webp'};
  return {ext: 'bin', contentType: 'application/octet-stream'};
}

export function readBoundedFile(file, maxBytes) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    assert(stat.isFile() && stat.size <= maxBytes, 'Fixture file exceeds its bound');
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!count) break;
      offset += count;
    }
    assert.equal(offset, stat.size, 'Fixture file changed during capture');
    return buffer.subarray(0, offset);
  } finally {closeSync(fd);}
}

export async function createOneBotPeer({token, botId, subjects, reply, methods = {}, maxSends = 200, mediaOutDir, fileOutDir}) {
  const allowed = new Set(subjects.map(String));
  assert(typeof token === 'string' && token.length > 0 && /^[0-9]{5,12}$/.test(botId));
  assert(allowed.size > 0 && !allowed.has(String(botId)) && [...allowed].every(id => /^[0-9]{5,12}$/.test(id)));
  const authorized = req => req.headers.authorization === 'Bearer ' + token;
  const sends = [], uploads = [], messages = new Map();
  const defaults = {
    get_msg(args) {
      return messages.get(String(args.message_id));
    },
    upload_private_file(args) {
      assert(allowed.has(String(args.user_id)), 'Upload targeted an unregistered fixture subject');
      const entry = {user_id: args.user_id, name: args.name, file: args.file, receivedAt: Date.now()};
      if (fileOutDir && typeof args.file === 'string' && existsSync(args.file)) {
        const bytes = readBoundedFile(args.file, 55 * 1024 * 1024);
        mkdirSync(fileOutDir, {recursive: true, mode: 0o700});
        const name = basename(String(args.name ?? 'file').replaceAll('\\', '/')).replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 180) || 'file';
        entry.path = join(fileOutDir, `upload-${uploads.length + 1}-${name}`);
        entry.bytes = bytes.length;
        writeFileSync(entry.path, bytes, {mode: 0o600, flag: 'wx'});
      }
      uploads.push(entry);
      return {};
    },
  };
  let socket, fault, sequence = 100;
  const server = createServer(async (req, res) => {
    if (!authorized(req)) {res.writeHead(401).end(); return;}
    try {
      assert.equal(req.method, 'POST');
      const method = req.url.slice(1);
      const custom = Object.hasOwn(methods, method) ? methods[method] : Object.hasOwn(defaults, method) ? defaults[method] : undefined;
      if (!['get_login_info', 'send_private_msg'].includes(method) && !custom) {res.writeHead(404).end(); return;}
      const chunks = [];
      let rawBytes = 0;
      for await (const chunk of req) {
        rawBytes += chunk.length;
        assert(rawBytes <= 16 * 1024 * 1024, 'Fixture payload exceeds its bound');
        chunks.push(chunk);
      }
      const args = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let data = {user_id: Number(botId)};
      if (method === 'send_private_msg') {
        assert(allowed.has(String(args.user_id)), 'Send targeted an unregistered fixture subject');
        assert(Array.isArray(args.message) && args.message.length > 0, 'Expected OneBot segments');
        assert(sends.length < maxSends, 'Fixture send budget exceeded');
        const messageId = String(20001 + sends.length);
        const record = {...args, messageId, receivedAt: Date.now()};
        const responseMode = reply?.(record);
        const entry = {...record, accepted:responseMode !== 'reject'};
        if (mediaOutDir) {
          entry.savedImages = [];
          entry.savedRecords = [];
          for (const [index, segment] of args.message.entries()) {
            if (segment.type === 'image' && typeof segment.data?.file === 'string' && segment.data.file.startsWith('base64://')) {
              const bytes = Buffer.from(segment.data.file.slice(9), 'base64'), {ext, contentType} = imageFormat(bytes);
              mkdirSync(mediaOutDir, {recursive: true, mode: 0o700});
              const file = join(mediaOutDir, `msg-${messageId}-${index}.${ext}`);
              writeFileSync(file, bytes, {mode: 0o600, flag: 'wx'});
              entry.savedImages.push({path: file, bytes: bytes.length, contentType});
            } else if (segment.type === 'record' && typeof segment.data?.file === 'string') {
              const rawFile = segment.data.file;
              let bytes, ext = 'bin';
              if (rawFile.startsWith('base64://')) {
                bytes = Buffer.from(rawFile.slice(9), 'base64');
              } else {
                const localPath = rawFile.startsWith('file://') ? fileURLToPath(rawFile) : rawFile;
                if (!existsSync(localPath)) continue;
                bytes = readBoundedFile(localPath, 12 * 1024 * 1024);
                ext = extname(localPath).replace(/^\./, '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
              }
              mkdirSync(mediaOutDir, {recursive: true, mode: 0o700});
              const file = join(mediaOutDir, `record-${messageId}-${index}.${ext}`);
              writeFileSync(file, bytes, {mode: 0o600, flag: 'wx'});
              entry.savedRecords.push({path: file, bytes: bytes.length, source: rawFile.startsWith('base64://') ? 'base64' : 'file'});
            }
          }
        }
        sends.push(entry);
        messages.set(messageId, {message_id: Number(messageId), message_type: 'private',
          sender: {user_id: Number(botId)}, user_id: Number(botId), target_id: args.user_id,
          time: Math.floor(entry.receivedAt / 1000), message: args.message});
        if (responseMode === 'lose-receipt') {
          req.socket.destroy();
          return;
        }
        if (!entry.accepted) {
          res.end(JSON.stringify({status: 'failed', retcode: 100, data: null}));
          return;
        }
        data = {message_id: Number(messageId)};
      } else if (custom) data = await custom(args);
      res.setHeader('content-type', 'application/json');
      if (method === 'get_msg' && !Object.hasOwn(methods, method) && !data) {
        res.end(JSON.stringify({status: 'failed', retcode: 100, data: null}));
        return;
      }
      res.end(JSON.stringify({status: 'ok', retcode: 0, data}));
    } catch (error) {
      fault ??= error;
      res.writeHead(400).end();
    }
  });
  const ws = new WebSocketServer({noServer: true});
  server.on('upgrade', (req, connection, head) => {
    if (!authorized(req) || req.url !== '/events' || socket?.readyState === WebSocket.OPEN) {
      connection.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    ws.handleUpgrade(req, connection, head, client => {socket = client; client.on('error', () => {});});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  const check = () => {if (fault) throw fault;};
  return {
    httpUrl: 'http://127.0.0.1:' + port,
    wsUrl: 'ws://127.0.0.1:' + port + '/events',
    sends,
    uploads,
    check,
    connected: () => socket?.readyState === WebSocket.OPEN,
    message(subject, segments) {
      assert(allowed.has(String(subject)), 'Unknown fixture sender');
      return {post_type: 'message', message_type: 'private', self_id: Number(botId), user_id: Number(subject),
        message_id: ++sequence, time: Math.floor(Date.now() / 1000),
        message: typeof segments === 'string' ? [{type: 'text', data: {text: segments}}] : segments};
    },
    async send(event) {
      check();
      assert(socket?.readyState === WebSocket.OPEN, 'OneBot fixture not connected');
      assert.equal(String(event.self_id), String(botId));
      assert(allowed.has(String(event.user_id)), 'Unknown fixture sender');
      if (event.message_id != null) messages.set(String(event.message_id), {...event,
        sender: {...event.sender, user_id: event.user_id}, target_id: Number(botId)});
      await new Promise((resolve, reject) => socket.send(JSON.stringify(event), error => error ? reject(error) : resolve()));
      return [event.self_id, event.user_id, event.message_id].join(':');
    },
    async close() {
      for (const client of ws.clients) client.terminate();
      server.closeAllConnections();
      await Promise.all([new Promise(resolve => ws.close(resolve)), new Promise(resolve => server.close(resolve))]);
    },
  };
}

export function readOneBotLedger(stateDir, read) {
  const filename = join(stateDir, 'channel.sqlite');
  if (!existsSync(filename) || !existsSync(filename + '-shm')) return undefined;
  const db = new DatabaseSync(filename, {readOnly: true});
  try {
    db.exec('PRAGMA busy_timeout=1000');
    // Ledger creation and the origin migration are separate statements.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('inbound') WHERE name='origin'").get()) return undefined;
    return read(db);
  } finally {db.close();}
}

export function waitForOneBotTurn(stateDir, ids, {check, timeoutMs, status = 'completed'} = {}) {
  const statuses = Array.isArray(status) ? status : [status];
  return waitForAcceptance(() => {
    check?.();
    const rows = readOneBotLedger(stateDir, db => {
      const find = db.prepare('SELECT id,status,origin FROM inbound WHERE id=?');
      return ids.map(id => find.get(id));
    });
    for (const row of rows ?? []) {
      if (!row) continue;
      assert.equal(row.origin, 'onebot', 'Turn did not enter through the OneBot socket');
      if (row.status !== 'admitted') assert(statuses.includes(row.status), 'Unexpected terminal inbound status');
    }
    return rows?.every(row => row && statuses.includes(row.status)) ? rows : undefined;
  }, 'terminal OneBot turn ' + ids.join(', '), {timeoutMs});
}
