// Isolated QQ simulator. Production reads are allowlisted; reports contain no environment secrets.
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import net from 'node:net';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {compileAccessConfig} from '../../packages/access-control/config.js';
import {isRedlineFilename} from '../../packages/host-paths/index.js';
import {buildTurnAudit, collectEvents, filterEvents} from '../../packages/log-query/index.js';
import {redactValue} from '../../packages/observability/index.js';
import {applyPersonaFile, personaFiles} from '../../../scripts/fusion/lib/persona-workspaces.mjs';
import {createOneBotPeer, imageFormat, readBoundedFile, waitForAcceptance, waitForOneBotTurn} from './onebot-peer.mjs';
import {DEFAULT_PROD_ROOT, noSymlinks, snapshotProdState} from './sim-snapshot.mjs';

export const SIM_REPO = fileURLToPath(new URL('../../../', import.meta.url));
const privateDir = dir => {noSymlinks(dir); fs.mkdirSync(dir, {recursive: true, mode: 0o700}); fs.chmodSync(dir, 0o700); return dir;};
const putJson = (file, value, flag = 'w') => {
  noSymlinks(file);
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', {mode: 0o600, flag});
  fs.chmodSync(file, 0o600);
};
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const sessionName = value => {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(value ?? '')) throw Error('invalid_sim_session_id');
  return value;
};
const reportPath = (repo, id) => path.join(repo, 'test-output/sim-sessions', sessionName(id));
const hostWorkspaceFor = sandboxRoot => path.join(path.dirname(sandboxRoot), path.basename(sandboxRoot) + '-space');

// Fault injection: accept, then reset every connection so a selected provider fails like ECONNRESET.
export async function startResetServer() {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    socket.resetAndDestroy();
  });
  server.listen(0, '127.0.0.1');
  try {await once(server, 'listening');} catch (error) {server.close(); throw error;}
  const {port} = server.address();
  return {url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise(resolve => {for (const socket of sockets) socket.destroy(); server.close(() => resolve());})};
}

export function buildSimConfig({repo = SIM_REPO, sandboxRoot, prodRoot = DEFAULT_PROD_ROOT, onebot,
  botId = '1794511189', snapshotProd = true, liveExternal = false, enableProactive = false, mockModel,
  failModels = [], failModelUrl} = {}) {
  if (!path.isAbsolute(sandboxRoot ?? '')) throw Error('sim_sandbox_must_be_absolute');
  sandboxRoot = path.resolve(sandboxRoot);
  privateDir(sandboxRoot);
  // Host paths must stay outside OPENCLAW_STATE_DIR and its protected state.
  const hostWorkspace = privateDir(hostWorkspaceFor(sandboxRoot));
  const base = readJson(path.join(repo, 'config/runtime.config.json'));
  const policy = readJson(path.join(repo, 'config/access-control.json'));
  // Read the authoritative persona through its projection helper, never runtime copies.
  for (const [file, content] of personaFiles(repo, sandboxRoot).files) {
    const oldWorkdir = base.plugins?.entries?.['kurumi-host-control']?.config?.exec?.workdir;
    const projected = file === path.join(sandboxRoot, 'workspace/AGENTS.md') && oldWorkdir
      ? content.replace('默认工作目录：' + JSON.stringify(oldWorkdir), '默认工作目录：' + JSON.stringify(hostWorkspace)) : content;
    applyPersonaFile(file, projected);
  }
  const cfg = compileAccessConfig(base, policy);
  delete cfg._managed;
  // Redirect managed state and repository code paths, including researcher and fixed runners.
  const redirect = value => {
    if (typeof value === 'string') {
      for (const root of [prodRoot, DEFAULT_PROD_ROOT]) if (value.startsWith(root + '/')) return path.join(sandboxRoot, value.slice(root.length + 1));
      const prefix = '/home/afrangry/kurumi-fusion/';
      return value.startsWith(prefix) ? path.join(repo, value.slice(prefix.length)) : value;
    }
    if (Array.isArray(value)) return value.map(redirect);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redirect(v)]));
    return value;
  };
  const config = redirect(cfg);
  const workspace = privateDir(path.join(sandboxRoot, 'workspace'));
  config.agents.defaults.workspace = workspace;
  for (const [id, agent] of Object.entries(config.agents.entries)) {
    agent.workspace = privateDir(id === 'main' ? workspace : /^qq-user-(\d+)$/u.test(id)
      ? path.join(sandboxRoot, 'users', id.slice(8), 'workspace') : path.join(sandboxRoot, 'agents-workspaces', id));
  }
  const token = onebot?.token;
  if (!token || !onebot.httpUrl || !onebot.wsUrl) throw Error('sim_onebot_credentials_required');
  for (const name of ['http-token', 'ws-token']) fs.writeFileSync(path.join(sandboxRoot, name), token, {flag: 'wx', mode: 0o600});
  Object.assign(config.channels['kurumi-qq'], {httpUrl: onebot.httpUrl, wsUrl: onebot.wsUrl,
    httpTokenFile: path.join(sandboxRoot, 'http-token'), wsTokenFile: path.join(sandboxRoot, 'ws-token'),
    stateDir: path.join(sandboxRoot, 'channel'), mediaRoot: path.join(sandboxRoot, 'media'),
    inboundDebounceMs: 200, inboundDebounceMaxWaitMs: 600, segmentDelayMs: 50, testIngress: false, dailySendLimit: 500});
  config.logging = {...config.logging, file: path.join(sandboxRoot, 'runtime.log')};
  const entries = config.plugins.entries;
  const plugin = id => (entries[id] ??= {enabled: true}).config ??= {};
  Object.assign(plugin('kurumi-host-admin'), {helperCommand: '/bin/false', sudoCommand: '/bin/false', systemctlCommand: '/bin/false'});
  const host = plugin('kurumi-host-control');
  host.exec = {...host.exec, workdir: hostWorkspace};
  host.hostPaths = {...host.hostPaths, defaultWorkspace: hostWorkspace};
  if (!enableProactive) host.proactive = {...host.proactive, enabled: false};
  plugin('kurumi-mail').allowedRecipients = [];
  plugin('kurumi-e7').cacheRoot = path.join(sandboxRoot, 'state/kurumi-e7');
  Object.assign(plugin('kurumi-promilia'), {cacheRoot: path.join(sandboxRoot, 'state/kurumi-promilia/public'), planRoot: path.join(sandboxRoot, 'state/kurumi-promilia/private')});
  Object.assign(plugin('kurumi-logs'), {runtimeRoot: sandboxRoot, backendRoot: repo, snowlumaRoot: path.join(sandboxRoot, 'snowluma-unused')});
  plugin('kurumi-papers').root = path.join(sandboxRoot, 'documents');
  plugin('kurumi-research').cacheRoot = path.join(sandboxRoot, 'research-cache');
  // Access administration must never edit this worktree or production config.
  const sourceRoot = privateDir(path.join(sandboxRoot, 'sim-source'));
  privateDir(path.join(sourceRoot, 'config'));
  plugin('kurumi-access-admin').sourceRoot = sourceRoot;
  // Do not publish a sandbox location back into a real KnowledgeMap server.
  plugin('personal-profile').shareDefaultCity = false;
  if (!liveExternal) {
    entries['kurumi-knowledgemap'].enabled = false;
    Object.assign(plugin('personal-reminder-list'), {dataSource: 'sqlite'});
    for (const id of ['personal-weather', 'personal-profile']) plugin(id).weatherBackend = 'qweather';
    for (const id of ['personal-reminder-list', 'personal-weather', 'personal-profile']) {
      delete plugin(id).bridgeBaseUrl;
      delete plugin(id).bridgeTokenFile;
    }
    entries['kurumi-media'].enabled = false;
  }
  const media = plugin('kurumi-media');
  media.schedule = {...media.schedule, enabled: false, grant: {...media.schedule?.grant, enabled: false}};
  media.interaction = {...media.interaction, enabled: false};
  if (mockModel) {
    const url = new URL(mockModel);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.search || url.hash) throw Error('mock_model_must_be_loopback');
    config.models.providers = {mock: {baseUrl: mockModel, apiKey: 'mock-key', api: 'openai-completions',
      models: [{id: 'mock-chat', name: 'Mock Chat', reasoning: false, input: ['text', 'image'], contextWindow: 128000, maxTokens: 4096}]}};
    config.agents.defaults.model = {primary: 'mock/mock-chat'};
    delete config.agents.defaults.models;
    config.agents.defaults.subagents = {...config.agents.defaults.subagents, model: 'mock/mock-chat'};
    for (const agent of Object.values(config.agents.entries)) {
      agent.model = {primary: 'mock/mock-chat'};
      if (agent.subagents) agent.subagents.model = 'mock/mock-chat';
    }
    config.tools.web.search.enabled = false;
    for (const id of ['tavily', 'deepseek']) if (entries[id]) entries[id].enabled = false;
    for (const id of ['personal-weather', 'personal-profile']) Object.assign(plugin(id), {apiHost: 'mock.invalid', apiKey: 'mock-key'});
    plugin('kurumi-papers').liveTranslationEnabled = false;
  }
  if (failModels.length) {
    // Only the endpoint of the named providers changes; credentials, models and fallback chains stay real.
    if (mockModel) throw Error('sim_fail_model_conflicts_mock_model');
    let url;
    try {url = new URL(failModelUrl);} catch {throw Error('sim_fail_model_url_required');}
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.search || url.hash) throw Error('sim_fail_model_must_be_loopback');
    for (const name of new Set(failModels)) {
      const provider = typeof name === 'string' ? config.models.providers?.[name] : undefined;
      if (!provider || !Object.hasOwn(config.models.providers, name)) throw Error('sim_fail_model_unknown_provider');
      provider.baseUrl = url.href.replace(/\/$/u, '');
    }
  }
  config.plugins.load.paths = config.plugins.load.paths.filter(file => {
    const name = path.basename(file), id = name === 'tavily-plugin' ? 'tavily' : name === 'deepseek-provider' ? 'deepseek' : name;
    if (entries[id]?.enabled === false) return false;
    // External plugin code is read in place; credentials and state are never copied.
    if (file.startsWith(sandboxRoot + '/plugins/')) return fs.existsSync(path.join(prodRoot, path.relative(sandboxRoot, file)));
    return true;
  }).map(file => file.startsWith(sandboxRoot + '/plugins/') ? path.join(prodRoot, path.relative(sandboxRoot, file)) : file);
  config.plugins.allow = config.plugins.allow.filter(id => entries[id]?.enabled !== false);
  putJson(path.join(sourceRoot, 'config/access-control.json'), policy);
  putJson(path.join(sourceRoot, 'config/runtime.config.json'), config);
  return config;
}

export function buildSimEnv({prodRoot = DEFAULT_PROD_ROOT, mockModel, liveExternal = false, env = process.env} = {}) {
  let saved = {};
  if (!mockModel) {
    try {saved = readJson(path.join(prodRoot, 'runtime-env.json'));}
    catch (error) {if (error.code !== 'ENOENT') throw Error('sim_runtime_env_unavailable');}
  }
  const result = {};
  for (const [key, value] of Object.entries({...env, ...saved})) {
    if (typeof value !== 'string') continue;
    // Do not inherit state roots, credential stores, NODE_OPTIONS or shell startup hooks.
    if (/^(?:[A-Z0-9_]+_API_?KEY(?:_[A-Z0-9]+|[0-9]+)?|(?:[A-Z0-9_]+_)?BASE_?URL[0-9]*|QWEATHER_API_HOST|KURUMI_(?:MAIL|IMAP)_[A-Z_]+|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/u.test(key)
      && (!mockModel || /PROXY$/u.test(key))) result[key] = value;
  }
  if (!liveExternal || mockModel) {
    delete result.KURUMI_MAIL_USER;
    delete result.KURUMI_MAIL_AUTH_CODE;
    Object.assign(result, {KURUMI_IMAP_HOST: '127.0.0.1', KURUMI_IMAP_PORT: '9'});
  }
  // Both aliases are sealed; the current mail plugin reads MAIL_HOST/PORT.
  Object.assign(result, {KURUMI_SMTP_HOST: '127.0.0.1', KURUMI_SMTP_PORT: '9',
    KURUMI_MAIL_HOST: '127.0.0.1', KURUMI_MAIL_PORT: '9'});
  return result;
}

function reportRedactor(secrets) {
  const values = [...new Set(secrets.filter(value => typeof value === 'string' && value.length >= 6))].sort((a, b) => b.length - a.length);
  const visit = value => {
    if (typeof value === 'string') {for (const secret of values) value = value.replaceAll(secret, '[REDACTED]'); return value;}
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v)]));
    return value;
  };
  return value => visit(redactValue(value));
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  try {await once(server, 'listening');} catch (error) {server.close(); throw error;}
  return server.address().port;
}
async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
}

// Credential-bearing bridge requests stay in memory; all non-GET methods fail closed.
export async function guardSimExternal(config) {
  const servers = [], origins = new Map();
  try {
    for (const [id, key] of [['kurumi-knowledgemap', 'baseUrl'], ['personal-reminder-list', 'bridgeBaseUrl'], ['personal-weather', 'bridgeBaseUrl'], ['personal-profile', 'bridgeBaseUrl']]) {
      const entry = config.plugins.entries[id];
      if (entry?.enabled === false || !entry?.config?.[key]) continue;
      const upstream = new URL(entry.config[key]);
      if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1' || upstream.username || upstream.password
        || upstream.pathname !== '/' || upstream.search || upstream.hash) throw Error('sim_bridge_origin_rejected');
      const origin = upstream.origin;
      if (!origins.has(origin)) {
        const server = createServer(async (req, res) => {
          if (req.method !== 'GET' || !req.url?.startsWith('/api/assistant/') || req.url.startsWith('//')) {
            res.writeHead(403, {'content-type': 'application/json'}).end(JSON.stringify({ok: false, detail: {code: 'sim_external_write_blocked', message: 'Simulator external access is read-only'}})); return;
          }
          try {
            const target = new URL(req.url, origin);
            if (target.origin !== origin || !/^\/api\/assistant\/[a-z]+(?:\/[a-z]+){0,3}$/u.test(target.pathname)) {
              res.writeHead(403).end(); return;
            }
            const response = await fetch(target, {redirect: 'error', signal: AbortSignal.timeout(15000),
              headers: {authorization: req.headers.authorization ?? '', 'x-kurumi-run-id': req.headers['x-kurumi-run-id'] ?? ''}});
            res.writeHead(response.status, {'content-type': 'application/json'});
            let size = 0;
            for await (const chunk of response.body) {
              size += chunk.length;
              if (size > 8 * 1024 * 1024) throw Error('sim_bridge_response_too_large');
              res.write(chunk);
            }
            res.end();
          } catch {if (!res.headersSent) res.writeHead(502); res.end();}
        });
        servers.push(server);
        origins.set(origin, 'http://127.0.0.1:' + await listen(server));
      }
      entry.config[key] = origins.get(origin);
    }
    return async () => {await Promise.all(servers.map(closeServer));};
  } catch (error) {await Promise.all(servers.map(closeServer)); throw error;}
}

function stageInput(file, directory, {image = false, prodRoot = DEFAULT_PROD_ROOT} = {}) {
  if (typeof file !== 'string' || !file) throw Error('sim_input_file_required');
  file = path.resolve(file);
  for (const root of [prodRoot, DEFAULT_PROD_ROOT]) if (file === root || file.startsWith(root + path.sep)) throw Error('sim_production_input_rejected');
  if (isRedlineFilename(file)) throw Error('sim_secret_input_rejected');
  noSymlinks(file);
  const bytes = readBoundedFile(file, (image ? 8 : 25) * 1024 * 1024);
  const format = imageFormat(bytes);
  if (image && format.ext === 'bin') throw Error('sim_input_not_image');
  const name = path.basename(file), id = randomUUID();
  privateDir(directory);
  const staged = path.join(directory, id + (image ? '.' + format.ext : path.extname(name)));
  fs.writeFileSync(staged, bytes, {flag: 'wx', mode: 0o600});
  return {id, path: staged, name, bytes: bytes.length};
}

// Intercept only simulator-owned synthetic CDN URLs. All other downloads use the
// normal QQ allowlist/SSRF checks. The manifest never contains production paths.
function filePreload(sandboxRoot, sessionId) {
  const file = path.join(sandboxRoot, 'sim-file-fetch.mjs');
  const manifest = path.join(sandboxRoot, 'sim-files.json');
  putJson(manifest, {});
  const code = `import fs from 'node:fs';
const prefix = ${JSON.stringify('https://multimedia.nt.qq.com/kurumi-sim/' + sessionId + '/')};
const manifest = ${JSON.stringify(manifest)};
const root = ${JSON.stringify(path.join(sandboxRoot, 'media') + path.sep)};
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith(prefix)) return original(input, init);
  if ((init?.method ?? input?.method ?? 'GET') !== 'GET') throw Error('sim_file_method_rejected');
  const row = JSON.parse(fs.readFileSync(manifest, 'utf8'))[url];
  if (!row || !row.path.startsWith(root) || fs.realpathSync(row.path) !== row.path) throw Error('sim_file_not_staged');
  const stat = fs.lstatSync(row.path);
  if (!stat.isFile() || stat.size > 25 * 1024 * 1024) throw Error('sim_file_too_large');
  const bytes = fs.readFileSync(row.path);
  return new Response(bytes, {status: 200, headers: {'content-type': 'application/octet-stream', 'content-length': String(bytes.length)}});
};
`;
  fs.writeFileSync(file, code, {flag: 'wx', mode: 0o600});
  return pathToFileURL(file).href;
}

export async function createSimController(options = {}) {
  const {repo = SIM_REPO, prodRoot = DEFAULT_PROD_ROOT, snapshotProd = true, liveExternal = false,
    enableProactive = false, mockModel, botId = '1794511189', idleTimeoutMs = 30 * 60 * 1000, failModels = []} = options;
  if (!Array.isArray(failModels) || failModels.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(name))) throw Error('invalid_sim_fail_model');
  const sessionId = sessionName(options.sessionId ?? randomUUID());
  if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1) throw Error('invalid_sim_idle_timeout');
  const env = buildSimEnv({prodRoot, liveExternal, mockModel});
  const reportDir = reportPath(repo, sessionId);
  privateDir(path.dirname(reportDir));
  noSymlinks(reportDir);
  fs.mkdirSync(reportDir, {mode: 0o700}); // An existing session must never be overwritten.
  const sandboxRoot = fs.mkdtempSync(path.join(tmpdir(), 'kurumi-sim-' + sessionId + '-'));
  fs.chmodSync(sandboxRoot, 0o700);
  const hostWorkspace = hostWorkspaceFor(sandboxRoot);
  const token = randomBytes(32).toString('hex'), gatewayToken = randomBytes(32).toString('hex');
  const controlToken = randomBytes(32).toString('hex');
  let peer, gateway, server, closeExternal, closeFailModel, timer, stopped, closing = false, tail = Promise.resolve(), turn = 0, pending = 0;
  let ownsHostWorkspace = false;
  let snapshot = {clonedDatabases: [], copiedFiles: [], skipped: []}, config, info, stage = 'snapshot';
  const redact = reportRedactor([token, gatewayToken, controlToken,
    ...Object.entries(env).filter(([key]) => /KEY|TOKEN|AUTH|SECRET|PASSWORD/u.test(key)).map(([, value]) => value)]);
  const files = new Map(), manifest = {};
  const resetIdle = () => {
    clearTimeout(timer);
    if (!closing && pending === 0) timer = setTimeout(() => {void close().catch(() => {});}, idleTimeoutMs);
    timer?.unref();
  };
  const close = () => stopped ??= (async () => {
    closing = true;
    clearTimeout(timer);
    await tail.catch(() => {});
    const errors = []; let gatewayGraceful = null;
    try {if (gateway) gatewayGraceful = await gateway.close();} catch {errors.push('sim_gateway_cleanup_failed');}
    for (const cleanup of [() => peer?.close(), () => closeExternal?.(), () => closeFailModel?.(), () => server && closeServer(server)]) {
      try {await cleanup();} catch {errors.push('sim_resource_cleanup_failed');}
    }
    // A failed Gateway stop must preserve evidence rather than deleting live state.
    if (!errors.length) {
      fs.rmSync(sandboxRoot, {recursive: true, force: true});
      if (ownsHostWorkspace) fs.rmSync(hostWorkspace, {recursive: true, force: true});
    }
    fs.rmSync(path.join(reportDir, 'control.json'), {force: true});
    const result = {ok: errors.length === 0, sessionId, reportDir, sandboxRoot, hostWorkspace, gatewayGraceful,
      sandboxRemoved: !fs.existsSync(sandboxRoot) && !fs.existsSync(hostWorkspace), errors};
    putJson(path.join(reportDir, 'stopped.json'), result);
    options.onClose?.(result);
    return result;
  })();

  const sendTurn = async ({message = '', images = [], files: inputFiles = [], replyTo, as = 'owner', timeoutMs = 180000} = {}) => {
    if (typeof message !== 'string' || message.length > 16000 || !Array.isArray(images) || images.length > 3
      || !Array.isArray(inputFiles) || inputFiles.length > 3 || (!message.trim() && !images.length && !inputFiles.length)) throw Error('invalid_sim_message');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30 * 60 * 1000) throw Error('invalid_sim_turn_timeout');
    const policy = config.channels['kurumi-qq'].accessControl;
    const subject = as === 'owner' ? policy.subjects.find(row => row.role === 'owner')
      : typeof as === 'string' && /^member:\d{5,12}$/u.test(as) ? policy.subjects.find(row => row.role !== 'owner' && row.qq === as.slice(7)) : undefined;
    if (!subject || subject.kind !== 'user' || !subject.enabled || subject.permissions['chat.use'] !== true) throw Error('sim_subject_not_enabled');
    if (replyTo != null && (!/^-?[1-9]\d*$/u.test(String(replyTo)) || !Number.isSafeInteger(Number(replyTo)))) throw Error('invalid_sim_reply_id');
    const segments = [];
    if (replyTo != null) segments.push({type: 'reply', data: {id: String(replyTo)}});
    if (message) segments.push({type: 'text', data: {text: message}});
    const mediaDir = path.join(sandboxRoot, 'media', ...(subject.role === 'owner' ? [] : ['subjects', subject.qq]), 'sim-inbound');
    for (const file of images) {
      const staged = stageInput(file, mediaDir, {image: true, prodRoot});
      segments.push({type: 'image', data: {file: pathToFileURL(staged.path).href}});
    }
    for (const file of inputFiles) {
      const staged = stageInput(file, mediaDir, {prodRoot});
      const url = 'https://multimedia.nt.qq.com/kurumi-sim/' + sessionId + '/' + staged.id;
      files.set(staged.id, {...staged, url, subject: subject.qq});
      manifest[url] = {path: staged.path};
      segments.push({type: 'file', data: {file_id: staged.id, name: staged.name, size: staged.bytes}});
    }
    putJson(path.join(sandboxRoot, 'sim-files.json'), manifest);
    const startSendIndex = peer.sends.length, startUploadIndex = peer.uploads.length, turnStartMs = Date.now();
    const event = peer.message(subject.qq, segments), messageId = String(event.message_id), currentTurn = ++turn;
    const inboundKey = await peer.send(event);
    let inboundStatus = 'timeout', failure;
    try {
      const rows = await waitForOneBotTurn(path.join(sandboxRoot, 'channel'), [inboundKey], {
        timeoutMs, status: ['completed', 'failed'], check: peer.check});
      inboundStatus = rows[0].status;
    } catch {failure = {code: 'sim_turn_wait_failed', message: 'No terminal OneBot receipt within the turn budget'};}
    await delay(250);
    const messages = peer.sends.slice(startSendIndex).map((entry, index, rows) => ({...entry,
      segmentCounts: entry.message.reduce((counts, segment) => {counts[segment.type] = (counts[segment.type] ?? 0) + 1; return counts;}, {}),
      delayMs: entry.receivedAt - (index ? rows[index - 1].receivedAt : turnStartMs)}));
    const uploads = peer.uploads.slice(startUploadIndex);
    const events = collectEvents({from: turnStartMs - 2000, to: Date.now() + 1000, runtimeRoot: sandboxRoot});
    const backend = buildTurnAudit(filterEvents(events, {messageId}), {messageId});
    backend.sourceStatus = events.sourceStatus;
    // Audit fields retain technical evidence, never raw transcript/error detail bodies.
    for (const items of [backend.warnings, backend.errors, backend.accessDenials]) for (const item of items) {
      delete item.details; delete item.message; delete item.text;
    }
    const reportFile = path.join(reportDir, `turn-${currentTurn}.json`);
    const result = redact({ok: !failure, sessionId, turn: currentTurn, messageId, inboundStatus,
      latencyMs: Date.now() - turnStartMs,
      frontend: {totalMessages: messages.length, totalImages: messages.reduce((n, entry) => n + (entry.segmentCounts.image ?? 0), 0),
        totalRecords: messages.reduce((n, entry) => n + (entry.segmentCounts.record ?? 0), 0),
        totalUploads: uploads.length, messages, uploads}, backend, reportFile, ...(failure ? {failure} : {})});
    putJson(reportFile, result, 'wx');
    // Without a terminal receipt, another turn could overlap and corrupt evidence.
    if (failure) {closing = true; setImmediate(() => {void close().catch(() => {});});}
    return result;
  };
  const send = input => {
    if (closing) return Promise.reject(Error('sim_session_stopping'));
    pending++; resetIdle();
    const result = tail.then(() => {if (closing) throw Error('sim_session_stopping'); return sendTurn(input);});
    tail = result.catch(() => {}).finally(() => {pending--; resetIdle();});
    return result;
  };
  try {
    fs.mkdirSync(hostWorkspace, {mode: 0o700});
    ownsHostWorkspace = true;
    if (snapshotProd) snapshot = snapshotProdState({sourceRoot: prodRoot, targetRoot: sandboxRoot});
    stage = 'onebot';
    const mediaOutDir = privateDir(path.join(reportDir, 'received-media')), fileOutDir = privateDir(path.join(reportDir, 'received-files'));
    const policy = readJson(path.join(repo, 'config/access-control.json'));
    const subjects = policy.subjects.filter(row => row.kind === 'user' && row.enabled && row.permissions['chat.use']);
    const ownerId = subjects.find(row => row.role === 'owner')?.qq;
    if (!ownerId) throw Error('sim_enabled_owner_required');
    peer = await createOneBotPeer({token, botId, subjects: subjects.map(row => row.qq), mediaOutDir, fileOutDir, maxSends: 50000,
      methods: {get_private_file_url(args) {
        const row = files.get(String(args.file_id));
        if (!row || String(args.user_id) !== row.subject) throw Error('sim_unknown_file');
        return {url: row.url};
      }}});
    stage = 'config';
    let failModelUrl;
    if (failModels.length) {const reset = await startResetServer(); closeFailModel = reset.close; failModelUrl = reset.url;}
    config = buildSimConfig({repo, sandboxRoot, prodRoot, onebot: {...peer, token}, botId, snapshotProd, liveExternal, enableProactive, mockModel,
      failModels, failModelUrl});
    if (liveExternal) closeExternal = await guardSimExternal(config);
    const preload = filePreload(sandboxRoot, sessionId);
    stage = 'gateway';
    const {startIsolatedGateway} = await import('./isolated-gateway.mjs');
    gateway = await startIsolatedGateway({repo, root: sandboxRoot, token: gatewayToken, configure: () => config, env, preload});
    await gateway.ready();
    await waitForAcceptance(peer.connected, 'simulator OneBot connection', {timeoutMs: 45000});
    info = {ok: true, sessionId, pid: process.pid, reportDir, sandboxRoot, hostWorkspace, ownerId, botId, failModels,
      subjects: subjects.map(({qq, role}) => ({qq, role})), snapshot};
    stage = 'control';
    server = createServer(async (req, res) => {
      const expected = Buffer.from('Bearer ' + controlToken), actual = Buffer.from(req.headers.authorization ?? '');
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {res.writeHead(401).end(); return;}
      const respond = (status, value) => res.writeHead(status, {'content-type': 'application/json'}).end(JSON.stringify(value));
      try {
        if (req.method === 'GET' && req.url === '/status') {resetIdle(); respond(200, {...info, connected: peer.connected(), busy: pending > 0, stopping: closing, turns: turn});}
        else if (req.method === 'POST' && req.url === '/stop') {respond(200, {ok: true, sessionId, stopping: true}); setImmediate(() => {void close().catch(() => {});});}
        else if (req.method === 'POST' && req.url === '/send') {
          const chunks = []; let size = 0;
          for await (const chunk of req) {size += chunk.length; if (size > 1024 * 1024) throw Error('sim_control_request_too_large'); chunks.push(chunk);}
          respond(200, await send(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
        } else respond(404, {ok: false, code: 'unknown_sim_action'});
      } catch (error) {respond(400, {ok: false, code: /^sim_|^invalid_sim_/u.test(error.message) ? error.message : 'sim_request_failed'});}
    });
    server.requestTimeout = 31 * 60 * 1000;
    server.headersTimeout = 10000;
    const port = await listen(server);
    putJson(path.join(reportDir, 'control.json'), {sessionId, pid: process.pid, port, token: controlToken,
      sandboxRoot, hostWorkspace, reportDir, ownerId, botId, subjects: info.subjects}, 'wx');
    resetIdle();
    return {info, send, close, status: () => ({...info, connected: peer.connected(), busy: pending > 0, stopping: closing, turns: turn})};
  } catch (error) {
    try {putJson(path.join(reportDir, 'startup-failure.json'), {ok: false, sessionId, stage, code: error.code ?? 'sim_startup_failed'});}
    finally {await close();}
    throw Object.assign(error, {simStage: stage, reportDir});
  }
}

function readControl(repo, sessionId) {
  const file = path.join(reportPath(repo, sessionId), 'control.json');
  noSymlinks(file);
  const control = readJson(file);
  if (control.sessionId !== sessionId || !Number.isInteger(control.port) || control.port < 1 || control.port > 65535
    || !/^[a-f0-9]{64}$/u.test(control.token)) throw Error('invalid_sim_control');
  return control;
}
async function requestSession(repo, sessionId, action, input, timeoutMs = 10000) {
  const control = readControl(repo, sessionId);
  const response = await fetch(`http://127.0.0.1:${control.port}/${action}`, {method: input === undefined ? 'GET' : 'POST',
    headers: {authorization: 'Bearer ' + control.token, 'content-type': 'application/json'},
    ...(input === undefined ? {} : {body: JSON.stringify(input)}), signal: AbortSignal.timeout(timeoutMs)});
  const result = await response.json();
  if (!response.ok) throw Error(result.code ?? 'sim_control_failed');
  return result;
}

export async function startSimSession(options = {}) {
  const repo = options.repo ?? SIM_REPO, sessionId = sessionName(options.sessionId ?? randomUUID());
  const dir = reportPath(repo, sessionId);
  if (fs.existsSync(dir)) throw Error('sim_session_already_exists');
  // The bootstrap file lives only in /tmp and contains options, never environment secrets.
  const bootstrap = fs.mkdtempSync(path.join(tmpdir(), 'kurumi-sim-bootstrap-'));
  fs.chmodSync(bootstrap, 0o700);
  const file = path.join(bootstrap, 'options.json');
  putJson(file, {...options, repo, sessionId});
  let child, spawnError, failure;
  try {
    child = spawn(process.execPath, [path.join(repo, 'chatbot/scripts/kurumi-sim.mjs'), '_serve', '--config', file],
      {cwd: repo, detached: true, stdio: ['ignore', 'ignore', 'ignore'], env: {...buildSimEnv(options), PATH: process.env.PATH, HOME: tmpdir()}});
    child.once('error', error => {spawnError = error;});
    child.unref();
    return await waitForAcceptance(async () => {
      if (spawnError) throw spawnError;
      const failed = path.join(bootstrap, 'failure.json');
      if (fs.existsSync(failed)) {failure = readJson(failed); throw Object.assign(Error(failure.code), {code: failure.systemCode, simStage: failure.stage, reportDir: failure.reportDir});}
      if (child.exitCode !== null || child.signalCode !== null) throw Error('sim_daemon_exited_before_ready');
      if (!fs.existsSync(path.join(dir, 'control.json'))) return false;
      const status = await statusSimSession({repo, sessionId});
      return status.connected && status;
    }, 'simulator daemon startup', {timeoutMs: options.startTimeoutMs ?? 90000, pollMs: 100});
  } catch (error) {
    if (child?.pid) {try {process.kill(child.pid, 'SIGTERM');} catch {}}
    throw error;
  } finally {fs.rmSync(bootstrap, {recursive: true, force: true});}
}

export function sendSimTurn({repo = SIM_REPO, sessionId, timeoutMs = 180000, ...input} = {}) {
  return requestSession(repo, sessionId, 'send', {...input, timeoutMs}, timeoutMs + 30000);
}
export async function statusSimSession({repo = SIM_REPO, sessionId} = {}) {
  const dir = reportPath(repo, sessionId);
  if (!fs.existsSync(path.join(dir, 'control.json')) && fs.existsSync(path.join(dir, 'stopped.json'))) return {...readJson(path.join(dir, 'stopped.json')), stopped: true};
  return requestSession(repo, sessionId, 'status');
}
export async function stopSimSession({repo = SIM_REPO, sessionId, timeoutMs = 30000} = {}) {
  const dir = reportPath(repo, sessionId), stopped = path.join(dir, 'stopped.json');
  if (fs.existsSync(stopped) && !fs.existsSync(path.join(dir, 'control.json'))) return readJson(stopped);
  await requestSession(repo, sessionId, 'stop', {});
  return waitForAcceptance(() => fs.existsSync(stopped) && readJson(stopped), 'simulator shutdown', {timeoutMs});
}
