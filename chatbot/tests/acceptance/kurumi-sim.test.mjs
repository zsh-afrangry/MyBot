import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {WebSocket} from 'ws';
import {createJsonSchemaValidatorProvider} from 'openclaw/plugin-sdk/json-schema-validator';
import {ownerPolicy, memberRow} from '../access-control/fixtures.mjs';
import {ensureWorkspaceSubdir} from '../../packages/host-paths/index.js';
import {snapshotProdState} from './sim-snapshot.mjs';
import {buildSimConfig, buildSimEnv, createSimController, guardSimExternal, SIM_REPO, stopSimSession} from './sim-channel.mjs';
import {createOneBotPeer, imageFormat, readBoundedFile, waitForOneBotTurn} from './onebot-peer.mjs';
import {readFixtureJson} from './fixture-model.mjs';

const exec = promisify(execFile);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXx0AAAAASUVORK5CYII=', 'base64');
const put = (file, bytes) => {fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700}); fs.writeFileSync(file, bytes, {mode: 0o600});};
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'kurumi-sim-test-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function fixtureRepo(t) {
  const repo = temporary(t), cfg = readJson(path.join(SIM_REPO, 'config/runtime.config.json'));
  const persona = readJson(path.join(SIM_REPO, 'config/persona.json'));
  const policy = ownerPolicy('810001'); policy.subjects.push(memberRow('810002'), {...memberRow('810004'), enabled: false});
  persona.userFile = 'Synthetic simulator user';
  put(path.join(repo, 'config/runtime.config.json'), JSON.stringify(cfg));
  put(path.join(repo, 'config/access-control.json'), JSON.stringify(policy));
  put(path.join(repo, 'config/persona.json'), JSON.stringify(persona));
  for (const file of [persona.roleFile, ...Object.values(persona.relationshipFiles ?? {}), 'scripts/fusion/templates/AGENTS.md', 'scripts/fusion/templates/MEMBER_AGENTS.md']) {
    put(path.join(repo, file), fs.readFileSync(path.join(SIM_REPO, file)));
  }
  return repo;
}

test('snapshot includes committed WAL frames, memory and safe JSON without changing any source bytes or mtimes', t => {
  const root = temporary(t), sourceRoot = path.join(root, 'source'), targetRoot = path.join(root, "target'quoted");
  fs.mkdirSync(sourceRoot);
  const file = path.join(sourceRoot, 'state/personal-reminders/reminders.sqlite');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE sample(value TEXT); INSERT INTO sample VALUES (\'in-wal\');');
  assert(fs.statSync(file + '-wal').size > 0);
  // An uncommitted transaction is deliberately excluded from a consistent snapshot.
  db.exec("BEGIN; INSERT INTO sample VALUES ('not-committed')");
  const memoryDb = path.join(sourceRoot, 'workspace/.kurumi-memory/state.sqlite');
  fs.mkdirSync(path.dirname(memoryDb), {recursive: true});
  const memory = new DatabaseSync(memoryDb);
  memory.exec("PRAGMA journal_mode=WAL; CREATE TABLE facts(value TEXT); INSERT INTO facts VALUES ('closed-wal-db')"); memory.close();
  assert(!fs.existsSync(memoryDb + '-wal'));
  put(path.join(sourceRoot, 'workspace/MEMORY.md'), 'Synthetic memory, never a production transcript');
  put(path.join(sourceRoot, 'workspace/memory/nested/day.md'), 'Synthetic daily memory');
  put(path.join(sourceRoot, 'state/kurumi-e7/cache.json'), '{"synthetic":true}');
  for (const forbidden of ['channel/channel.sqlite', 'openclaw.json', 'openclaw.json.bak', 'runtime-env.json', 'http-token',
    'credentials/key', 'agents/main/sessions/private.jsonl', 'runtime.log', 'state/personal-reminder-list/data-source.json', 'workspace/SOUL.md',
    'state/kurumi-e7/runtime-env.json', 'state/kurumi-e7/openclaw.json', 'workspace/memory/credentials/private.md']) put(path.join(sourceRoot, forbidden), 'must-not-copy');
  fs.symlinkSync(path.join(sourceRoot, 'runtime-env.json'), path.join(sourceRoot, 'state/kurumi-e7/linked.json'));
  fs.symlinkSync(path.join(sourceRoot, 'workspace/MEMORY.md'), path.join(sourceRoot, 'workspace/memory/linked.md'));
  const sourceEntries = fs.readdirSync(sourceRoot, {recursive: true}).sort();
  const sources = sourceEntries.map(name => path.join(sourceRoot, name)).filter(name => fs.lstatSync(name).isFile());
  const before = sources.map(file => ({file, bytes: fs.readFileSync(file), mtime: fs.statSync(file).mtimeMs}));
  const result = snapshotProdState({sourceRoot, targetRoot});
  const cloned = new DatabaseSync(path.join(targetRoot, 'state/personal-reminders/reminders.sqlite'), {readOnly: true});
  assert.deepEqual(cloned.prepare('SELECT value FROM sample').all().map(row => row.value), ['in-wal']); cloned.close();
  assert(result.clonedDatabases.includes('workspace/.kurumi-memory/state.sqlite'));
  assert.equal(fs.readFileSync(path.join(targetRoot, 'workspace/MEMORY.md'), 'utf8'), 'Synthetic memory, never a production transcript');
  assert(fs.existsSync(path.join(targetRoot, 'workspace/memory/nested/day.md')));
  assert(fs.existsSync(path.join(targetRoot, 'state/kurumi-e7/cache.json')));
  const copied = fs.readdirSync(targetRoot, {recursive: true});
  for (const forbidden of ['channel', 'openclaw.json', 'openclaw.json.bak', 'runtime-env.json', 'http-token', 'credentials', 'agents', 'runtime.log', 'state/personal-reminder-list/data-source.json', 'workspace/SOUL.md', 'state/kurumi-e7/linked.json', 'workspace/memory/linked.md',
    'state/kurumi-e7/runtime-env.json', 'state/kurumi-e7/openclaw.json', 'workspace/memory/credentials/private.md']) assert(!copied.includes(forbidden), forbidden);
  for (const row of before) {
    assert.deepEqual(fs.readFileSync(row.file), row.bytes, 'source contents changed: ' + path.relative(sourceRoot, row.file));
    assert.equal(fs.statSync(row.file).mtimeMs, row.mtime, 'source mtime changed');
  }
  assert.equal(fs.statSync(path.join(targetRoot, result.clonedDatabases[0])).mode & 0o777, 0o600);
  assert.equal(fs.statSync(targetRoot).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(sourceRoot, {recursive: true}).sort(), sourceEntries, 'snapshot created production sidecar files');
  const memoryClone = new DatabaseSync(path.join(targetRoot, 'workspace/.kurumi-memory/state.sqlite'), {readOnly: true});
  assert.equal(memoryClone.prepare('SELECT value FROM facts').get().value, 'closed-wal-db'); memoryClone.close();
  db.exec('ROLLBACK');
});

test('snapshot rejects overlapping roots and symlinks and supports database-free snapshots', t => {
  const root = temporary(t), sourceRoot = path.join(root, 'source'); fs.mkdirSync(sourceRoot);
  assert.throws(() => snapshotProdState({sourceRoot, targetRoot: 'relative'}), /absolute/);
  assert.throws(() => snapshotProdState({sourceRoot, targetRoot: path.join(sourceRoot, 'nested')}), /overlap/);
  assert.throws(() => snapshotProdState({sourceRoot, targetRoot: root}), /overlap/);
  fs.symlinkSync(sourceRoot, path.join(root, 'link'));
  assert.throws(() => snapshotProdState({sourceRoot: path.join(root, 'link'), targetRoot: path.join(root, 'target')}), /symlink/);
  put(path.join(sourceRoot, 'state/flights/flights.sqlite'), 'not-a-database');
  const result = snapshotProdState({sourceRoot, targetRoot: path.join(root, 'without-dbs'), includePersonalDatabases: false});
  assert.equal(result.clonedDatabases.length, 0);
  assert(result.skipped.some(row => row.reason === 'databases_disabled'));
  const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(sourceRoot, 'workspace'));
  snapshotProdState({sourceRoot, targetRoot: path.join(root, 'no-links'), includePersonalDatabases: false});
  assert(!fs.existsSync(path.join(root, 'no-links/workspace')));
});

test('snapshot retries a concurrent checkpoint and fails closed for a continuously changing database', t => {
  const root = temporary(t), sourceRoot = path.join(root, 'source'), file = path.join(sourceRoot, 'state/flights/flights.sqlite');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const db = new DatabaseSync(file); t.after(() => db.close());
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE sample(value); INSERT INTO sample VALUES (1)');
  const read = fs.readSync; let changed = false;
  const first = t.mock.method(fs, 'readSync', (...args) => {
    const count = read(...args);
    if (!changed) {changed = true; db.exec('INSERT INTO sample VALUES (2); PRAGMA wal_checkpoint(TRUNCATE)');}
    return count;
  });
  const targetRoot = path.join(root, 'retried');
  snapshotProdState({sourceRoot, targetRoot}); first.mock.restore();
  const clone = new DatabaseSync(path.join(targetRoot, 'state/flights/flights.sqlite'), {readOnly: true});
  assert.equal(clone.prepare('SELECT COUNT(*) AS n FROM sample').get().n, 2); clone.close();
  t.mock.method(fs, 'readSync', (...args) => {const count = read(...args); db.exec('INSERT INTO sample VALUES (3)'); return count;});
  assert.throws(() => snapshotProdState({sourceRoot, targetRoot: path.join(root, 'busy')}), /snapshot_database_busy/);
  assert(!fs.existsSync(path.join(root, 'busy/state/flights/flights.sqlite')));
});

test('OneBot saves images, bounded uploads, receipt timestamps and quote lookups for both directions', async t => {
  const root = temporary(t), token = 'synthetic-peer-token', mediaOutDir = path.join(root, 'images'), fileOutDir = path.join(root, 'files');
  const peer = await createOneBotPeer({token, botId: '810003', subjects: ['810001'], mediaOutDir, fileOutDir});
  t.after(() => peer.close());
  const socket = new WebSocket(peer.wsUrl, {headers: {authorization: 'Bearer ' + token}});
  t.after(() => socket.terminate()); await once(socket, 'open');
  const api = async (method, args) => {
    const response = await fetch(peer.httpUrl + '/' + method, {method: 'POST', headers: {authorization: 'Bearer ' + token}, body: JSON.stringify(args)});
    assert.equal(response.status, 200); return (await response.json()).data;
  };
  const result = await api('send_private_msg', {user_id: 810001, message: [{type: 'text', data: {text: 'fixture reply'}}, {type: 'image', data: {file: 'base64://' + png.toString('base64')}}]});
  const sent = peer.sends[0]; assert(Number.isInteger(sent.receivedAt));
  assert.equal(path.basename(sent.savedImages[0].path), `msg-${result.message_id}-1.png`);
  assert.equal(sent.savedImages[0].contentType, 'image/png');
  assert.equal(sent.savedImages[0].bytes, png.length);
  assert.deepEqual(fs.readFileSync(sent.savedImages[0].path), png);
  assert.equal(fs.statSync(mediaOutDir).mode & 0o777, 0o700);
  const uploadFile = path.join(root, 'upload.txt'); put(uploadFile, 'bounded upload');
  assert.deepEqual(await api('upload_private_file', {user_id: 810001, name: '../../upload.txt', file: uploadFile}), {});
  assert.equal(peer.uploads.length, 1); assert.equal(fs.readFileSync(peer.uploads[0].path, 'utf8'), 'bounded upload');
  assert.equal(path.dirname(peer.uploads[0].path), fileOutDir);
  const voiceFile = path.join(root, 'voice.ogg'); put(voiceFile, 'OggS-fixture-voice');
  const voiceResult = await api('send_private_msg', {user_id: 810001, message: [{type: 'record', data: {file: 'file://' + voiceFile}}]});
  const voiceSent = peer.sends[1];
  assert.equal(path.basename(voiceSent.savedRecords[0].path), `record-${voiceResult.message_id}-0.ogg`);
  assert.equal(voiceSent.savedRecords[0].source, 'file');
  assert.equal(fs.readFileSync(voiceSent.savedRecords[0].path, 'utf8'), 'OggS-fixture-voice');
  const outbound = await api('get_msg', {message_id: result.message_id});
  assert.equal(outbound.sender.user_id, 810003); assert.equal(outbound.target_id, 810001);
  const inbound = peer.message('810001', 'inbound fixture'); await peer.send(inbound);
  const lookup = await api('get_msg', {message_id: inbound.message_id});
  assert.equal(lookup.sender.user_id, 810001); assert.equal(lookup.target_id, 810003);
  assert.equal(lookup.message[0].data.text, 'inbound fixture');
  const missing = await fetch(peer.httpUrl + '/get_msg', {method: 'POST', headers: {authorization: 'Bearer ' + token}, body: JSON.stringify({message_id: -1})});
  assert.equal(missing.status, 200);
  assert.deepEqual(await missing.json(), {status: 'failed', retcode: 100, data: null});
  peer.check();
});

test('OneBot preserves custom methods and existing send failure behavior', async t => {
  const token = 'custom-peer-token', calls = [];
  const peer = await createOneBotPeer({token, botId: '810003', subjects: ['810001'], reply: () => 'reject',
    methods: {get_msg: args => ({custom: args.message_id}), upload_private_file: args => {calls.push(args); return {custom: true};}}});
  t.after(() => peer.close());
  const api = async (method, args) => (await fetch(peer.httpUrl + '/' + method, {method: 'POST', headers: {authorization: 'Bearer ' + token}, body: JSON.stringify(args)})).json();
  assert.deepEqual((await api('get_msg', {message_id: 42})).data, {custom: 42});
  assert.equal((await api('upload_private_file', {user_id: 810001})).data.custom, true);
  assert.equal(calls.length, 1); assert.equal(peer.uploads.length, 0);
  assert.equal((await api('send_private_msg', {user_id: 810001, message: [{type: 'text', data: {text: 'rejected'}}]})).status, 'failed');
  assert.equal(peer.sends[0].accepted, false);
  assert.equal((await fetch(peer.httpUrl + '/get_login_info', {method: 'POST', body: '{}'})).status, 401);
});

test('image magic sniffing covers JPEG, GIF, WEBP and unknown bytes', () => {
  assert.equal(imageFormat(Buffer.from([255, 216, 255])).ext, 'jpg');
  assert.equal(imageFormat(Buffer.from('GIF89a')).ext, 'gif');
  assert.equal(imageFormat(Buffer.from('RIFF0000WEBP')).ext, 'webp');
  assert.equal(imageFormat(Buffer.from('unknown')).ext, 'bin');
});

test('local input and upload reads refuse oversized files, directories and symlinks', t => {
  const root = temporary(t), file = path.join(root, 'input'); put(file, 'bounded');
  assert.equal(readBoundedFile(file, 7).toString(), 'bounded');
  assert.throws(() => readBoundedFile(file, 6), /bound/);
  assert.throws(() => readBoundedFile(root, 100), /bound/);
  const link = path.join(root, 'symlink'); fs.symlinkSync(file, link);
  assert.throws(() => readBoundedFile(link, 10));
});

test('terminal waiter accepts failed only when requested, retaining strict legacy assertions', async t => {
  const root = temporary(t), file = path.join(root, 'channel.sqlite'), db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE inbound(id TEXT,status TEXT,origin TEXT); INSERT INTO inbound VALUES('810003:810001:101','failed','onebot')");
  const ids = ['810003:810001:101'];
  assert.equal((await waitForOneBotTurn(root, ids, {status: ['completed', 'failed'], timeoutMs: 20}))[0].status, 'failed');
  await assert.rejects(waitForOneBotTurn(root, ids, {timeoutMs: 20}), /Unexpected terminal/);
});

test('config projects persona, isolates every agent and seals host, SMTP and bridge writes in both modes', t => {
  const repo = fixtureRepo(t), parent = temporary(t);
  for (const liveExternal of [false, true]) {
    const sandboxRoot = path.join(parent, String(liveExternal)), hostWorkspace = sandboxRoot + '-space';
    put(path.join(sandboxRoot, 'workspace/MEMORY.md'), 'preserve-memory');
    const cfg = buildSimConfig({repo, sandboxRoot, snapshotProd: false, liveExternal,
      onebot: {token: 'synthetic-token', httpUrl: 'http://127.0.0.1:1234', wsUrl: 'ws://127.0.0.1:1234/events'}});
    const entries = cfg.plugins.entries;
    assert.equal(cfg.agents.defaults.workspace, path.join(sandboxRoot, 'workspace'));
    assert.equal(cfg.agents.entries['qq-user-810002'].workspace, path.join(sandboxRoot, 'users/810002/workspace'));
    assert(!cfg.agents.entries['qq-user-810004']);
    for (const agent of Object.values(cfg.agents.entries)) assert(agent.workspace.startsWith(sandboxRoot + '/'));
    assert.equal(fs.readFileSync(path.join(sandboxRoot, 'workspace/MEMORY.md'), 'utf8'), 'preserve-memory');
    assert(fs.readFileSync(path.join(sandboxRoot, 'users/810002/workspace/AGENTS.md'), 'utf8').includes('kurumi-isolated-member-v1'));
    for (const key of ['helperCommand', 'sudoCommand', 'systemctlCommand']) assert.equal(entries['kurumi-host-admin'].config[key], '/bin/false');
    assert.deepEqual(entries['kurumi-mail'].config.allowedRecipients, []);
    assert.equal(entries['kurumi-host-control'].config.exec.mode, 'host-guard');
    assert.equal(entries['kurumi-host-control'].config.exec.workdir, hostWorkspace);
    assert.equal(entries['kurumi-host-control'].config.hostPaths.defaultWorkspace, hostWorkspace);
    assert.equal(path.dirname(hostWorkspace), path.dirname(sandboxRoot));
    assert(!hostWorkspace.startsWith(sandboxRoot + path.sep));
    assert.equal(fs.statSync(hostWorkspace).mode & 0o777, 0o700);
    const {directory: inbox} = ensureWorkspaceSubdir(entries['kurumi-host-control'].config.hostPaths, ['qq-inbox'], {stateRoot: sandboxRoot});
    assert.equal(inbox, path.join(hostWorkspace, 'qq-inbox'));
    assert(fs.statSync(inbox).isDirectory());
    assert(fs.readFileSync(path.join(sandboxRoot, 'workspace/AGENTS.md'), 'utf8').includes('默认工作目录：' + JSON.stringify(hostWorkspace)));
    assert.equal(entries['kurumi-host-control'].config.proactive.enabled, false);
    assert.equal(entries['kurumi-access-admin'].config.sourceRoot, path.join(sandboxRoot, 'sim-source'));
    assert.equal(entries['kurumi-logs'].config.runtimeRoot, sandboxRoot);
    assert.equal(entries['kurumi-logs'].config.backendRoot, repo);
    assert.equal(entries['kurumi-media'].config.schedule.enabled, false);
    assert.equal(entries['kurumi-media'].config.schedule.grant.enabled, false);
    assert.equal(entries['kurumi-media'].config.interaction.enabled, false);
    assert.equal(entries['personal-profile'].config.shareDefaultCity, false);
    if (liveExternal) {
      assert.equal(entries['kurumi-knowledgemap'].enabled, true);
      assert.equal(entries['personal-weather'].config.weatherBackend, 'knowledgemap');
      assert.equal(entries['personal-profile'].config.weatherBackend, 'knowledgemap');
      assert.equal(entries['personal-reminder-list'].config.dataSource, 'knowledgemap');
    } else {
      assert.equal(entries['kurumi-knowledgemap'].enabled, false);
      assert.equal(entries['kurumi-media'].enabled, false);
      assert.equal(entries['personal-reminder-list'].config.dataSource, 'sqlite');
      for (const id of ['personal-weather', 'personal-profile']) assert.equal(entries[id].config.weatherBackend, 'qweather');
      for (const id of ['personal-weather', 'personal-profile', 'personal-reminder-list']) assert(!('bridgeTokenFile' in entries[id].config));
    }
    for (const name of ['http-token', 'ws-token']) assert.equal(fs.statSync(path.join(sandboxRoot, name)).mode & 0o777, 0o600);
    assert(!JSON.stringify(cfg).includes('synthetic-token'));
  }
});

test('mock models replace all model overrides and never read production credentials', t => {
  const repo = fixtureRepo(t), sandboxRoot = path.join(temporary(t), 'sandbox'), prodRoot = temporary(t);
  put(path.join(prodRoot, 'runtime-env.json'), '{invalid, must never be parsed in mock mode');
  const cfg = buildSimConfig({repo, sandboxRoot, prodRoot, mockModel: 'http://127.0.0.1:1234/v1',
    onebot: {token: 'fixture', httpUrl: 'http://127.0.0.1:1', wsUrl: 'ws://127.0.0.1:1/events'}});
  assert.deepEqual(Object.keys(cfg.models.providers), ['mock']);
  assert.equal(cfg.agents.defaults.model.primary, 'mock/mock-chat');
  assert.equal(cfg.agents.defaults.subagents.model, 'mock/mock-chat');
  for (const agent of Object.values(cfg.agents.entries)) {
    assert.equal(agent.model.primary, 'mock/mock-chat');
    if (agent.subagents) assert.equal(agent.subagents.model, 'mock/mock-chat');
  }
  assert.equal(cfg.tools.web.search.enabled, false);
  for (const liveExternal of [false, true]) {
    const env = buildSimEnv({prodRoot, liveExternal, mockModel: 'http://127.0.0.1:1',
      env: {DEEPSEEK_API_KEY: 'do-not-inherit', CORTEX_API_KEY_2: 'do-not-inherit-2', KURUMI_IMAP_HOST: 'imap.synthetic.invalid', KURUMI_IMAP_PORT: '993'}});
    assert(!('DEEPSEEK_API_KEY' in env));
    assert(!('CORTEX_API_KEY_2' in env));
    assert.equal(env.KURUMI_IMAP_HOST, '127.0.0.1'); assert.equal(env.KURUMI_IMAP_PORT, '9');
  }
  put(path.join(prodRoot, 'runtime-env.json'), JSON.stringify({DEEPSEEK_API_KEY: 'synthetic-model-secret',
    CORTEX_API_KEY_2: 'synthetic-cortex-high-secret', OPENCLAW_GATEWAY_TOKEN: 'forbidden-gateway-token',
    QWEATHER_API_HOST: 'fixture.invalid',
    KURUMI_MAIL_USER: 'synthetic@example.test', KURUMI_MAIL_AUTH_CODE: 'synthetic-mail-secret',
    KURUMI_IMAP_HOST: 'imap.synthetic.invalid', KURUMI_IMAP_PORT: '993'}));
  for (const liveExternal of [false, true]) {
    const env = buildSimEnv({prodRoot, liveExternal, env: {OPENCLAW_STATE_DIR: '/forbidden', NODE_OPTIONS: '--forbidden'}});
    assert.equal(env.DEEPSEEK_API_KEY, 'synthetic-model-secret');
    assert.equal(env.CORTEX_API_KEY_2, 'synthetic-cortex-high-secret');
    assert(!('OPENCLAW_GATEWAY_TOKEN' in env));
    assert.equal(env.KURUMI_SMTP_HOST, '127.0.0.1'); assert.equal(env.KURUMI_SMTP_PORT, '9');
    assert.equal(env.KURUMI_MAIL_HOST, '127.0.0.1'); assert.equal(env.KURUMI_MAIL_PORT, '9');
    assert.equal(env.KURUMI_IMAP_HOST, liveExternal ? 'imap.synthetic.invalid' : '127.0.0.1');
    assert.equal(env.KURUMI_IMAP_PORT, liveExternal ? '993' : '9');
    assert(!('OPENCLAW_STATE_DIR' in env)); assert(!('NODE_OPTIONS' in env));
    if (!liveExternal) {assert(!env.KURUMI_MAIL_USER); assert(!env.KURUMI_MAIL_AUTH_CODE);}
    assert(!JSON.stringify(cfg).includes('synthetic-model-secret')); assert(!JSON.stringify(cfg).includes('synthetic-mail-secret'));
  }
});

test('generated mock plugin configs satisfy every declared plugin schema', t => {
  const sandboxRoot = path.join(temporary(t), 'sandbox');
  const cfg = buildSimConfig({sandboxRoot, snapshotProd: false, mockModel: 'http://127.0.0.1:9/v1',
    onebot: {token: 'synthetic-token', httpUrl: 'http://127.0.0.1:9', wsUrl: 'ws://127.0.0.1:9/events'}});
  const provider = createJsonSchemaValidatorProvider({dialect: 'draft7', formats: new Map()});
  for (const [id, entry] of Object.entries(cfg.plugins.entries)) {
    const file = path.join(SIM_REPO, 'chatbot/plugins', id, 'openclaw.plugin.json');
    if (!fs.existsSync(file)) continue;
    const schema = readJson(file).configSchema;
    if (!schema) continue;
    const validator = provider.getValidator(schema);
    assert(validator.check(entry.config ?? {}), id + ': ' + JSON.stringify(validator.errors(entry.config ?? {})));
    for (const [channel, spec] of Object.entries(readJson(file).channelConfigs ?? {})) {
      const channelValidator = provider.getValidator(spec.schema);
      assert(channelValidator.check(cfg.channels[channel]), channel + ': ' + JSON.stringify(channelValidator.errors(cfg.channels[channel])));
    }
  }
});

test('live external bridge proxy allows reads while blocking all writes before upstream contact', async t => {
  const requests = [], upstream = createServer((req, res) => {requests.push({method: req.method, url: req.url}); res.setHeader('content-type', 'application/json'); res.end('{"ok":true}');});
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => new Promise(resolve => {upstream.closeAllConnections(); upstream.close(resolve);}));
  const origin = 'http://127.0.0.1:' + upstream.address().port;
  const config = {plugins: {entries: {'kurumi-knowledgemap': {enabled: true, config: {baseUrl: origin}}}}};
  const close = await guardSimExternal(config); t.after(close);
  const url = config.plugins.entries['kurumi-knowledgemap'].config.baseUrl;
  assert.equal((await fetch(url + '/api/assistant/bills')).status, 200);
  for (const method of ['POST', 'DELETE', 'PATCH', 'PUT']) assert.equal((await fetch(url + '/api/assistant/bills', {method, body: '{}'})).status, 403);
  assert.equal((await fetch(url + '/not-an-assistant-read')).status, 403);
  assert.deepEqual(requests, [{method: 'GET', url: '/api/assistant/bills'}]);
});

test('startup snapshot failure removes the temporary sandbox and leaves a stopped receipt', async t => {
  const repo = fixtureRepo(t), prodRoot = path.join(temporary(t), 'missing-source'), sessionId = 'failed-' + randomUUID();
  await assert.rejects(createSimController({repo, prodRoot, sessionId, mockModel: 'http://127.0.0.1:9/v1'}));
  const reportDir = path.join(repo, 'test-output/sim-sessions', sessionId);
  const stopped = readJson(path.join(reportDir, 'stopped.json'));
  assert(stopped.ok && stopped.sandboxRemoved);
  assert.equal(stopped.hostWorkspace, stopped.sandboxRoot + '-space');
  assert(!fs.existsSync(stopped.sandboxRoot)); assert(!fs.existsSync(stopped.hostWorkspace));
  assert.equal(readJson(path.join(reportDir, 'startup-failure.json')).stage, 'snapshot');
  assert(!fs.existsSync(path.join(reportDir, 'control.json')));
});

test('CLI persists two audited real Gateway turns, captures PNG and cleans up after stop and run failure', {timeout: 240000}, async t => {
  const root = temporary(t), sessionId = 'e2e-' + randomUUID(), runId = 'run-' + randomUUID();
  const cli = path.join(SIM_REPO, 'chatbot/scripts/kurumi-sim.mjs');
  const call = async args => {
    const {stdout} = await exec(process.execPath, [cli, ...args], {cwd: SIM_REPO, timeout: 100000, maxBuffer: 16 * 1024 * 1024});
    return JSON.parse(stdout);
  };
  t.after(async () => {for (const id of [sessionId, runId]) {try {await stopSimSession({sessionId: id});} catch {}}});
  let outbound, modelFault, requests = 0;
  const model = createServer(async (req, res) => {
    try {
      const body = await readFixtureJson(req); requests++;
      assert.equal(body.model, 'mock-chat');
      const input = body.messages.findLast(row => row.role === 'user' && JSON.stringify(row.content).includes('Synthetic '));
      if (requests === 1) {
        assert(Array.isArray(input.content) && input.content.some(part => part.type === 'image_url'), 'inbound image was not staged');
        assert(JSON.stringify(input.content).includes('qq-inbox'), 'inbound file did not enter the workspace staging pipe');
      } else assert(JSON.stringify(input.content).includes('Synthetic first reply'), 'reply quote did not resolve through get_msg');
      const message = {role: 'assistant', content: requests === 1 ? 'Synthetic first reply.' : 'Synthetic image reply.\nMEDIA:' + outbound};
      const base = {id: 'sim-fixture-' + requests, created: 1, model: 'mock-chat'};
      if (!body.stream) {res.setHeader('content-type', 'application/json').end(JSON.stringify({...base, object: 'chat.completion', choices: [{index: 0, message, finish_reason: 'stop'}]})); return;}
      const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({...base, object: 'chat.completion.chunk', choices: [{index: 0, delta, finish_reason}]}) + '\n\n';
      res.setHeader('content-type', 'text/event-stream').end(chunk(message, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    } catch (error) {modelFault = error; res.writeHead(500).end();}
  });
  model.listen(0, '127.0.0.1'); await once(model, 'listening');
  t.after(() => new Promise(resolve => {model.closeAllConnections(); model.close(resolve);}));
  const mockUrl = 'http://127.0.0.1:' + model.address().port + '/v1';
  const start = await call(['start', '--session', sessionId, '--clean', '--mock-model', mockUrl]);
  assert(start.ok && start.connected);
  assert.equal(start.hostWorkspace, start.sandboxRoot + '-space');
  assert(!start.hostWorkspace.startsWith(start.sandboxRoot + path.sep));
  assert(fs.statSync(start.hostWorkspace).isDirectory());
  const control = readJson(path.join(start.reportDir, 'control.json'));
  assert.equal(fs.statSync(path.join(start.reportDir, 'control.json')).mode & 0o777, 0o600);
  assert.equal((await fetch(`http://127.0.0.1:${control.port}/status`)).status, 401);
  outbound = path.join(start.sandboxRoot, 'media/outbound/fixture.png'); put(outbound, png);
  const image = path.join(root, 'inbound.png'), file = path.join(root, 'inbound.txt'); put(image, png); put(file, 'Synthetic file input');
  const first = await call(['send', '--session', sessionId, '--message', 'Synthetic text turn', '--image', image, '--file', file]);
  assert.equal(first.inboundStatus, 'completed'); assert.equal(first.frontend.totalMessages, 1);
  assert(first.frontend.messages[0].message.some(segment => segment.data?.text?.includes('Synthetic first reply')));
  const second = await call(['send', '--session', sessionId, '--message', 'Synthetic image turn', '--reply-to', first.frontend.messages[0].messageId]);
  assert.equal(second.inboundStatus, 'completed'); assert.equal(second.frontend.totalImages, 1);
  const saved = second.frontend.messages.flatMap(entry => entry.savedImages ?? []);
  assert.equal(saved.length, 1); assert.deepEqual(fs.readFileSync(saved[0].path), png);
  assert(second.backend.outbound.count >= 1);
  assert.equal(second.backend.errors.length, 0);
  assert.equal(second.backend.accessDenials.length, 0);
  assert.equal(second.backend.outbound.silentDropSuspected, false);
  assert(second.backend.verdict.status === 'clean' || (second.backend.verdict.status === 'warn' && second.backend.verdict.reasons.every(r => r === 'host_warnings')));
  assert.equal(fs.statSync(second.reportFile).mode & 0o777, 0o600);
  assert.equal(readJson(second.reportFile).messageId, second.messageId);
  assert.equal((await call(['status', '--session', sessionId])).turns, 2);
  const stop = await call(['stop', '--session', sessionId]); assert(stop.ok && stop.sandboxRemoved);
  assert(!fs.existsSync(start.sandboxRoot)); assert(!fs.existsSync(start.hostWorkspace)); assert(fs.existsSync(saved[0].path));
  assert(!fs.existsSync(path.join(start.reportDir, 'control.json')));
  assert.equal((await call(['status', '--session', sessionId])).stopped, true);
  // A rejected identity still runs the run-command finally cleanup.
  await assert.rejects(call(['run', '--session', runId, '--clean', '--mock-model', mockUrl, '--message', 'Synthetic rejected identity', '--as', 'member:999999999']));
  const runStop = readJson(path.join(SIM_REPO, 'test-output/sim-sessions', runId, 'stopped.json'));
  assert(runStop.ok && runStop.sandboxRemoved);
  assert(!fs.existsSync(runStop.sandboxRoot)); assert(!fs.existsSync(runStop.hostWorkspace));
  assert.equal(requests, 2); if (modelFault) throw modelFault;
});
