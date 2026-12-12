import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {once} from 'node:events';
import {
  createQqDelivery,
  MAX_IMAGE_BYTES,
  MAX_MEDIA_PER_PAYLOAD,
  MAX_PRIVATE_FILE_BYTES,
  MAX_VOICE_BYTES,
  MAX_WORKSPACE_FILE_BYTES,
  resolveControlledFile,
  sendFile,
  sendImages,
  sendSegments,
  sendVoice,
} from '../../packages/qq-delivery/index.js';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);
const JPEG_STUB = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

const OWNER = '100001';
const MEMBER = '100002';

async function createFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-delivery-test-'));
  const stateDir = path.join(dir, 'state');
  const allowedRoot = path.join(dir, 'controlled');
  const outsideDir = path.join(dir, 'outside');
  fs.mkdirSync(stateDir, {recursive: true, mode: 0o700});
  fs.mkdirSync(allowedRoot, {recursive: true, mode: 0o700});
  fs.mkdirSync(outsideDir, {recursive: true, mode: 0o700});
  const tokenFile = path.join(dir, 'token.txt');
  fs.writeFileSync(tokenFile, 'test-token', {mode: 0o600});

  const calls = [];
  let rejectNext = false;
  let seq = 1000;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const args = JSON.parse(raw);
    calls.push({action: req.url.slice(1), args});
    if (rejectNext) {
      rejectNext = false;
      res.end(JSON.stringify({status: 'failed', retcode: 100, data: null}));
      return;
    }
    if (req.url === '/send_private_msg') {
      res.end(JSON.stringify({status: 'ok', retcode: 0, data: {message_id: ++seq}}));
      return;
    }
    if (req.url === '/upload_private_file') {
      res.end(JSON.stringify({status: 'ok', retcode: 0, data: {file_id: `fid-${calls.length}`}}));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();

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
        mediaRoot: allowedRoot,
        segmentDelayMs: 0,
        dailySendLimit: 120,
        accessControl: {
          version: 1,
          revision: 1,
          subjects: [
            {qq: OWNER, kind: 'user', role: 'owner', enabled: true, permissions: {'chat.use': true, 'qq.reply': true, 'qq.file.reply': true}, mailRecipients: []},
            {qq: MEMBER, kind: 'user', role: 'member', enabled: true, permissions: {'chat.use': true, 'qq.reply': true, 'qq.file.reply': true}, mailRecipients: []},
          ],
        },
      },
    },
  };

  return {
    dir,
    allowedRoot,
    outsideDir,
    cfg,
    calls,
    setRejectNext(v = true) { rejectNext = v; },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('MAX_WORKSPACE_FILE_BYTES and MAX_PRIVATE_FILE_BYTES are both 50 MiB', () => {
  assert.equal(MAX_WORKSPACE_FILE_BYTES, 50 * 1024 * 1024);
  assert.equal(MAX_PRIVATE_FILE_BYTES, 50 * 1024 * 1024);
});

test('sendImages sends multi-image batch with caption, idempotent replay, quota, and handoff check', async () => {
  const f = await createFixture();
  try {
    let handoffChecks = 0;
    const delivery = createQqDelivery(() => f.cfg);
    const req = {
      to: OWNER,
      images: [
        {bytes: PNG_1X1, contentType: 'image/png', fileName: 'a.png'},
        {bytes: JPEG_STUB, contentType: 'image/jpeg', fileName: 'b.jpg'},
      ],
      text: '两张角色图',
      key: 'promilia:batch-1',
      assertDirectAdapterHandoff: () => { handoffChecks++; },
    };

    const first = await delivery.sendImages(req);
    assert.equal(first.channel, 'kurumi-qq');
    assert.equal(first.messageIds.length, 2);
    assert.equal(first.replayed, undefined);
    assert.equal(handoffChecks, 2);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].args.message[0].type, 'text');
    assert.equal(f.calls[0].args.message[0].data.text, '两张角色图');
    assert.equal(f.calls[0].args.message[1].type, 'image');
    assert.equal(f.calls[1].args.message.length, 1);
    assert.equal(f.calls[1].args.message[0].type, 'image');

    // Replay with the same key must not call OneBot again
    const second = await delivery.sendImages(req);
    assert.deepEqual(second.messageIds, first.messageIds);
    assert.equal(second.replayed, true);
    assert.equal(f.calls.length, 2);

    // Daily quota enforcement
    await assert.rejects(
      () => delivery.sendImages({
        to: OWNER,
        images: [{bytes: PNG_1X1, contentType: 'image/png'}],
        key: 'promilia:batch-quota',
        dailyLimit: 2,
      }),
      err => err.code === 'qq_category_daily_limit',
    );
  } finally {
    await f.close();
  }
});

test('sendImages validates batch bounds, image signatures, size, and caption before sending anything', async () => {
  const f = await createFixture();
  try {
    await assert.rejects(() => sendImages({cfg: f.cfg, to: OWNER, images: [], key: 'empty'}), /Invalid QQ image batch/);
    await assert.rejects(
      () => sendImages({
        cfg: f.cfg,
        to: OWNER,
        images: Array.from({length: MAX_MEDIA_PER_PAYLOAD + 1}, () => ({bytes: PNG_1X1, contentType: 'image/png'})),
        key: 'too-many',
      }),
      /Invalid QQ image batch/,
    );
    await assert.rejects(
      () => sendImages({
        cfg: f.cfg,
        to: OWNER,
        images: [
          {bytes: PNG_1X1, contentType: 'image/png'},
          {bytes: PNG_1X1, contentType: 'image/jpeg'},
        ],
        key: 'bad-mime',
      }),
      /Invalid QQ image/,
    );
    await assert.rejects(
      () => sendImages({
        cfg: f.cfg,
        to: OWNER,
        images: [{bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1), contentType: 'image/png'}],
        key: 'too-big',
      }),
      /Invalid QQ image/,
    );
    await assert.rejects(
      () => sendImages({
        cfg: f.cfg,
        to: OWNER,
        images: [{bytes: PNG_1X1, contentType: 'image/png'}],
        text: 'x'.repeat(501),
        key: 'long-caption',
      }),
      /Invalid QQ image caption/,
    );
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('sendFile uploads controlled video/audio/document files with idempotency, companion text, and conflict check', async () => {
  const f = await createFixture();
  try {
    const mp4Path = path.join(f.allowedRoot, 'demo.mp4');
    fs.writeFileSync(mp4Path, Buffer.from('00000018667479706d703432', 'hex'));
    let handoffChecks = 0;

    const delivery = createQqDelivery(() => f.cfg);
    const req = {
      to: OWNER,
      filePath: mp4Path,
      fileName: 'pv-demo.mp4',
      contentType: 'video/mp4',
      kind: 'video',
      text: '这是剧情 PV',
      key: 'promilia:video-1',
      allowedRoots: [f.allowedRoot],
      assertDirectAdapterHandoff: () => { handoffChecks++; },
    };

    const first = await delivery.sendFile(req);
    assert.equal(first.channel, 'kurumi-qq');
    assert.equal(first.fileId, 'fid-1');
    assert.ok(first.messageId);
    assert.equal(first.replayed, undefined);
    assert.equal(handoffChecks, 2);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].action, 'upload_private_file');
    assert.equal(f.calls[0].args.name, 'pv-demo.mp4');
    assert.equal(f.calls[0].args.file, fs.realpathSync(mp4Path));
    assert.equal(f.calls[1].action, 'send_private_msg');
    assert.equal(f.calls[1].args.message[0].data.text, '这是剧情 PV');

    // Replay returns cached receipt without new OneBot calls
    const second = await delivery.sendFile(req);
    assert.equal(second.fileId, first.fileId);
    assert.equal(second.messageId, first.messageId);
    assert.equal(second.replayed, true);
    assert.equal(f.calls.length, 2);

    // Reusing same key with different file content must fail
    const mp4Other = path.join(f.allowedRoot, 'other.mp4');
    fs.writeFileSync(mp4Other, Buffer.from('different-video-bytes'));
    await assert.rejects(
      () => delivery.sendFile({...req, filePath: mp4Other}),
      err => err.code === 'delivery_key_conflict',
    );
  } finally {
    await f.close();
  }
});

test('sendFile and resolveControlledFile reject outside roots, symlink escape, bad types, and oversize files', async () => {
  const f = await createFixture();
  try {
    const outsideFile = path.join(f.outsideDir, 'secret.json');
    fs.writeFileSync(outsideFile, '{"secret":true}');
    const escapedLink = path.join(f.allowedRoot, 'escape.json');
    fs.symlinkSync(outsideFile, escapedLink);

    assert.throws(
      () => resolveControlledFile(outsideFile, [f.allowedRoot]),
      err => err.code === 'file_outside_allowed_roots',
    );
    assert.throws(
      () => resolveControlledFile(escapedLink, [f.allowedRoot]),
      err => err.code === 'file_outside_allowed_roots',
    );

    const emptyFile = path.join(f.allowedRoot, 'empty.mp3');
    fs.writeFileSync(emptyFile, '');
    assert.throws(
      () => resolveControlledFile(emptyFile, [f.allowedRoot]),
      err => err.code === 'empty_file',
    );

    const validMp3 = path.join(f.allowedRoot, 'voice.mp3');
    fs.writeFileSync(validMp3, Buffer.from('ID3-stub-audio'));
    await assert.rejects(
      () => sendFile({
        cfg: f.cfg,
        to: OWNER,
        filePath: validMp3,
        fileName: 'voice.mp3',
        contentType: 'video/mp4',
        kind: 'audio',
        key: 'bad-mime',
        allowedRoots: [f.allowedRoot],
      }),
      err => err.code === 'unsupported_content_type',
    );
    await assert.rejects(
      () => sendFile({
        cfg: f.cfg,
        to: OWNER,
        filePath: validMp3,
        fileName: 'voice.exe',
        contentType: 'audio/mpeg',
        kind: 'audio',
        key: 'bad-ext',
        allowedRoots: [f.allowedRoot],
      }),
      err => err.code === 'unsupported_file_type',
    );

    // Oversize check via sparse file (> 50 MiB)
    const hugeMp4 = path.join(f.allowedRoot, 'huge.mp4');
    fs.writeFileSync(hugeMp4, '');
    fs.truncateSync(hugeMp4, MAX_PRIVATE_FILE_BYTES + 1);
    assert.throws(
      () => resolveControlledFile(hugeMp4, [f.allowedRoot]),
      err => err.code === 'file_size_limit_exceeded',
    );
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('sendVoice sends standalone record segment with file:// URI, replay, quota, handoff, and boundary checks', async () => {
  const f = await createFixture();
  try {
    const oggPath = path.join(f.allowedRoot, 'line.ogg');
    fs.writeFileSync(oggPath, Buffer.from('OggS-fake-voice-payload'));
    let handoffChecks = 0;

    const delivery = createQqDelivery(() => f.cfg);
    const req = {
      to: OWNER,
      filePath: oggPath,
      contentType: 'audio/ogg',
      key: 'promilia:voice-1',
      allowedRoots: [f.allowedRoot],
      assertDirectAdapterHandoff: () => { handoffChecks++; },
    };

    const first = await delivery.sendVoice(req);
    assert.equal(first.channel, 'kurumi-qq');
    assert.ok(first.messageId);
    assert.equal(first.replayed, undefined);
    assert.equal(handoffChecks, 1);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].action, 'send_private_msg');
    assert.equal(f.calls[0].args.message.length, 1);
    assert.equal(f.calls[0].args.message[0].type, 'record');
    assert.ok(f.calls[0].args.message[0].data.file.startsWith('file://'));

    // Replay returns cached messageId without new OneBot call
    const second = await delivery.sendVoice(req);
    assert.equal(second.messageId, first.messageId);
    assert.equal(second.replayed, true);
    assert.equal(f.calls.length, 1);

    // Mixed record + text segment must be rejected by sendSegments
    await assert.rejects(
      () => sendSegments(f.cfg, OWNER, [
        {type: 'text', data: {text: 'hi'}},
        {type: 'record', data: {file: 'file:///tmp/x.ogg'}},
      ], 'bad-mixed-record'),
      /Invalid message segments/,
    );

    // Unsupported MIME type rejected
    await assert.rejects(
      () => sendVoice({
        cfg: f.cfg,
        to: OWNER,
        filePath: oggPath,
        contentType: 'video/mp4',
        key: 'bad-voice-mime',
        allowedRoots: [f.allowedRoot],
      }),
      err => err.code === 'unsupported_voice_type',
    );

    // Oversize (> 10 MiB) rejected
    const hugeOgg = path.join(f.allowedRoot, 'huge.ogg');
    fs.writeFileSync(hugeOgg, '');
    fs.truncateSync(hugeOgg, MAX_VOICE_BYTES + 1);
    await assert.rejects(
      () => sendVoice({
        cfg: f.cfg,
        to: OWNER,
        filePath: hugeOgg,
        contentType: 'audio/ogg',
        key: 'huge-voice',
        allowedRoots: [f.allowedRoot],
      }),
      err => err.code === 'file_size_limit_exceeded',
    );
  } finally {
    await f.close();
  }
});

test('sendFile kind=workspace uploads arbitrary non-redline files and blocks redline names/paths', async () => {
  const f = await createFixture();
  try {
    const zipPath = path.join(f.allowedRoot, 'bundle.zip');
    fs.writeFileSync(zipPath, Buffer.from('PK\x03\x04stub'));
    const uploaded = await sendFile({
      cfg: f.cfg,
      to: OWNER,
      filePath: zipPath,
      fileName: 'bundle.zip',
      kind: 'workspace',
      key: 'ws-zip-1',
      allowedRoots: [f.allowedRoot],
    });
    assert.equal(uploaded.channel, 'kurumi-qq');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].action, 'upload_private_file');
    assert.equal(f.calls[0].args.name, 'bundle.zip');

    // Extensionless file works in workspace mode
    const plainPath = path.join(f.allowedRoot, 'README');
    fs.writeFileSync(plainPath, Buffer.from('hello'));
    const plain = await sendFile({
      cfg: f.cfg,
      to: OWNER,
      filePath: plainPath,
      fileName: 'README',
      kind: 'workspace',
      key: 'ws-readme-1',
      allowedRoots: [f.allowedRoot],
    });
    assert.equal(plain.channel, 'kurumi-qq');
    assert.equal(f.calls.length, 2);

    // Redline filename and redline path segment are rejected before upload
    const envPath = path.join(f.allowedRoot, '.env');
    fs.writeFileSync(envPath, Buffer.from('SECRET=1'));
    await assert.rejects(
      () => sendFile({
        cfg: f.cfg,
        to: OWNER,
        filePath: envPath,
        fileName: 'safe.txt',
        kind: 'workspace',
        key: 'ws-redline-1',
        allowedRoots: [f.allowedRoot],
      }),
      err => err.code === 'files_redline_denied',
    );
    await assert.rejects(
      () => sendFile({
        cfg: f.cfg,
        to: OWNER,
        filePath: zipPath,
        fileName: 'id_rsa',
        kind: 'workspace',
        key: 'ws-redline-2',
        allowedRoots: [f.allowedRoot],
      }),
      err => err.code === 'files_redline_denied',
    );
    assert.equal(f.calls.length, 2);
  } finally {
    await f.close();
  }
});
