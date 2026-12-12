import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {once} from 'node:events';
import {toolPermission, toolPermissions} from '../../packages/access-control/index.js';
import {createDefaultVoiceRegistry} from '../../packages/voice-tts/index.js';
import {createVoiceToolHandler} from '../../plugins/kurumi-qq/src/voice.js';

const OWNER = '100001';
const MEMBER = '100002';

async function createToolFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-voice-tool-'));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, {recursive: true, mode: 0o700});
  const tokenFile = path.join(dir, 'token.txt');
  fs.writeFileSync(tokenFile, 'voice-tool-token', {mode: 0o600});

  const onebotCalls = [];
  let seq = 5000;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    onebotCalls.push({action: req.url.slice(1), args: JSON.parse(raw)});
    res.end(JSON.stringify({status: 'ok', retcode: 0, data: {message_id: ++seq}}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();

  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const cfg = {
    channels: {
      'kurumi-qq': {
        enabled: true,
        ownerId: OWNER,
        httpUrl: `http://127.0.0.1:${port}`,
        wsUrl: `ws://127.0.0.1:${port}/events`,
        httpTokenFile: tokenFile,
        wsTokenFile: tokenFile,
        stateDir,
        mediaRoot: path.join(dir, 'media'),
        voice: {defaultVoice: 'deepseek/stella', dailyLimit: 20, maxTextChars: 300},
        accessControl: {
          version: 1,
          revision: 1,
          subjects: [
            {
              qq: OWNER,
              kind: 'user',
              role: 'owner',
              enabled: true,
              permissions: {'chat.use': true, 'qq.reply': true, 'voice.speak': true},
              mailRecipients: [],
            },
            {
              qq: MEMBER,
              kind: 'user',
              role: 'member',
              enabled: true,
              permissions: {'chat.use': true, 'qq.reply': true},
              mailRecipients: [],
            },
          ],
        },
      },
    },
  };

  const ownerCtx = {
    messageChannel: 'kurumi-qq',
    requesterSenderId: OWNER,
    senderIsOwner: true,
    agentId: 'main',
    sessionId: 'sess-owner',
    sessionKey: `agent:main:kurumi-qq:direct:${OWNER}`,
    deliveryContext: {channel: 'kurumi-qq', to: `user:${OWNER}`, accountId: 'default'},
    assertInvocationCurrent: () => {},
  };

  const memberCtx = {
    messageChannel: 'kurumi-qq',
    requesterSenderId: MEMBER,
    senderIsOwner: false,
    agentId: `qq-user-${MEMBER}`,
    sessionId: 'sess-member',
    sessionKey: `agent:qq-user-${MEMBER}:kurumi-qq:direct:${MEMBER}`,
    deliveryContext: {channel: 'kurumi-qq', to: `user:${MEMBER}`, accountId: 'default'},
    assertInvocationCurrent: () => {},
  };

  return {cfg, ownerCtx, memberCtx, onebotCalls};
}

test('kurumi_voice permission maps strictly to owner-only voice.speak', () => {
  assert.equal(toolPermission('kurumi_voice', {action: 'speak'}), 'voice.speak');
  assert.deepEqual(toolPermissions('kurumi_voice'), ['voice.speak']);
});

test('kurumi_voice lists voices, synthesizes and delivers record segment for owner, and rejects members', async t => {
  const f = await createToolFixture(t);
  const registry = createDefaultVoiceRegistry({
    resolveDeepseekKey: () => 'sk-test',
    fetcher: async () => new Response(Buffer.from('RIFF-wav-bytes'), {status: 200}),
  });
  const execute = createVoiceToolHandler({registry});

  // Member must be rejected before any synthesis or OneBot call
  await assert.rejects(
    () => execute(f.memberCtx, f.cfg, 'call-m1', {action: 'speak', text: 'hello'}),
    err => err.code === 'capability_not_allowed',
  );
  assert.equal(f.onebotCalls.length, 0);

  // Owner list
  const listed = await execute(f.ownerCtx, f.cfg, 'call-1', {action: 'list'});
  assert.equal(listed.ok, true);
  assert.equal(listed.defaultVoice, 'deepseek/stella');
  assert.equal(listed.providers.length, 3);

  // Owner speak -> synthesizes wav + sends OneBot record segment
  const spoken = await execute(f.ownerCtx, f.cfg, 'call-2', {action: 'speak', text: '早安主人'});
  assert.equal(spoken.ok, true);
  assert.equal(spoken.voice, 'deepseek/stella');
  assert.equal(spoken.cached, false);
  assert.equal(spoken.channel, 'kurumi-qq');
  assert.ok(spoken.messageId);
  assert.equal(f.onebotCalls.length, 1);
  assert.equal(f.onebotCalls[0].action, 'send_private_msg');
  assert.equal(f.onebotCalls[0].args.message[0].type, 'record');
  assert.ok(f.onebotCalls[0].args.message[0].data.file.startsWith('file://'));

  // Same text with new callId hits disk cache and still delivers with new key
  const spoken2 = await execute(f.ownerCtx, f.cfg, 'call-3', {action: 'speak', text: '早安主人'});
  assert.equal(spoken2.ok, true);
  assert.equal(spoken2.cached, true);
  assert.equal(f.onebotCalls.length, 2);

  // Oversize text returns structured userMessage without crashing or sending
  const tooLong = await execute(f.ownerCtx, f.cfg, 'call-4', {action: 'speak', text: '哈'.repeat(301)});
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.code, 'text_too_long');
  assert.equal(f.onebotCalls.length, 2);
});
