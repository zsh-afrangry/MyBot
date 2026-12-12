// Offline owner workspace QQ send tool tests; transport is stubbed and no QQ request is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {registerQqSend} from '../../plugins/kurumi-host-control/qq-send.js';
import {withAccess, ownerPolicy, memberRow, OWNER, MEMBER, context} from '../access-control/fixtures.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-workspace-send-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const homeDir = path.join(root, 'home'), workspace = path.join(homeDir, 'kurumi-space');
  const stateRoot = path.join(root, 'state');
  fs.mkdirSync(workspace, {recursive: true}); fs.mkdirSync(stateRoot);
  const cfg = withAccess({plugins: {entries: {'kurumi-host-control': {enabled: true, config: {hostPaths: {homeDir, defaultWorkspace: workspace}}}}}});
  const registered = [], handlers = {}, calls = [];
  const reservations = new Set();
  const receipt = (sendAs, options) => {
    calls.push({sendAs, ...options});
    const replayed = reservations.has(options.key);
    reservations.add(options.key);
    return sendAs === 'image'
      ? {channel: 'kurumi-qq', messageIds: options.images.map((_, i) => `msg-${i + 1}`), replayed}
      : {channel: 'kurumi-qq', fileId: 'file-1', replayed};
  };
  const delivery = {sendImages: async options => receipt('image', options), sendFile: async options => receipt('file', options)};
  const api = {config: cfg, registrationMode: 'full', runtime: {state: {resolveStateDir: () => stateRoot}},
    on(name, fn) {handlers[name] = fn;}, registerTool(tool) {registered.push(tool);}};
  registerQqSend(api, () => delivery);
  const tool = registered[0];
  const ownerCtx = {...context({qq: OWNER, role: 'owner'}), getRuntimeConfig: () => cfg, assertInvocationCurrent() {}};
  let run = 0;
  async function execute(args, ctx = ownerCtx) {
    const callId = `call-${++run}`;
    const traceCtx = {...ctx, sessionId: ctx.sessionId ?? 'session-owner', runId: 'run-1'};
    handlers.before_tool_call({toolName: 'kurumi_qq_send', toolCallId: callId}, traceCtx);
    const instance = tool.create(traceCtx);
    const raw = await instance.execute(callId, args);
    return JSON.parse(raw.content[0].text);
  }
  return {root, homeDir, workspace, stateRoot, cfg, calls, execute, ownerCtx};
}
const png = Buffer.from('89504e470d0a1a0a' + '00'.repeat(40), 'hex');
const gif = Buffer.from('GIF89a' + '00'.repeat(40));
function put(root, name, bytes) { const file = path.join(root, name); fs.writeFileSync(file, bytes); return file; }

test('auto routes small GIF/PNG batches as images and generic extensions or extensionless files as files', async t => {
  const f = fixture(t);
  const g = put(f.workspace, 'anim.gif', gif), p = put(f.workspace, 'pic.png', png);
  assert.equal((await f.execute({paths: [g, p]})).mode, 'image');
  assert.equal(f.calls.at(-1).sendAs, 'image');
  for (const name of ['archive.zip', 'deck.pptx', 'clip.mp4', 'README']) {
    const file = put(f.workspace, name, Buffer.from('ordinary file'));
    const result = await f.execute({path: file, mode: 'auto'});
    assert.equal(result.mode, 'file'); assert.equal(f.calls.at(-1).sendAs, 'file');
  }
});

test('image mode enforces QQ image limit; auto sends oversized GIF as file with an explanation', async t => {
  const f = fixture(t), largeGif = put(f.workspace, 'large.gif', Buffer.concat([gif, Buffer.alloc(8 * 1024 * 1024 - gif.length + 1)]));
  const imageResult = await f.execute({path: largeGif, mode: 'image'});
  assert.equal(imageResult.ok, false);
  const auto = await f.execute({path: largeGif, mode: 'auto'});
  assert.equal(auto.mode, 'file'); assert.match(auto.note, /8 MiB/u);
  const trace = fs.readFileSync(path.join(f.stateRoot, 'channel', 'trace-events.jsonl'), 'utf8');
  assert(trace.includes('qq.workspace_send'));
  assert(!trace.includes('large.gif'));
  assert(!trace.includes(largeGif));
});

test('file mode allows an explicit safe filename and fileName is rejected outside single-file mode', async t => {
  const f = fixture(t), file = put(f.workspace, 'README', Buffer.from('x'));
  assert.equal((await f.execute({path: file, mode: 'file', fileName: 'export'})).ok, true);
  assert.equal(f.calls.at(-1).fileName, 'export');
  assert.equal((await f.execute({path: file, mode: 'auto', fileName: 'export'})).ok, false);
});

test('redline paths, symlinks, outside roots, and member callers are rejected', async t => {
  const f = fixture(t);
  const redline = put(f.workspace, '.env', Buffer.from('secret'));
  const sshDir = path.join(f.homeDir, '.ssh'); fs.mkdirSync(sshDir); const sshKey = put(sshDir, 'authorized_keys', Buffer.from('key'));
  const outside = put(f.root, 'outside.txt', Buffer.from('outside'));
  const link = path.join(f.workspace, 'link.txt'); fs.symlinkSync(outside, link);
  for (const file of [redline, sshKey, outside, link]) assert.equal((await f.execute({path: file, mode: 'file'})).ok, false);
  const missing = await f.execute({path: path.join(f.workspace, 'missing.gif'), mode: 'auto'});
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'files_not_found');
  const policy = ownerPolicy(); policy.subjects.push(memberRow()); f.cfg.channels['kurumi-qq'].accessControl = policy;
  const memberCtx = {...context({qq: MEMBER, role: 'member'}), getRuntimeConfig: () => f.cfg, assertInvocationCurrent() {}};
  assert.equal((await f.execute({path: put(f.workspace, 'ok.txt', Buffer.from('x')), mode: 'file'}, memberCtx)).ok, false);
});

test('stable key replays exact calls and changes for different outputs in one run', async t => {
  const f = fixture(t), first = put(f.workspace, 'a.txt', Buffer.from('a')), second = put(f.workspace, 'b.txt', Buffer.from('b'));
  await f.execute({path: first, mode: 'file'});
  assert.equal((await f.execute({path: first, mode: 'file'})).replayed, true);
  await f.execute({path: second, mode: 'file'});
  assert.equal(f.calls[0].key, f.calls[1].key);
  assert.notEqual(f.calls[0].key, f.calls[2].key);
});
