// Offline tests for Layer 1 credentials.env parser and narrow-injection compiler.
// Uses synthetic fixtures and sentinel values only. Contract: config/README.md
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  compileCredentials,
  diffSecretMaps,
  parseCredentialsEnv,
  renderInitialCredentialsEnv,
} from '../lib/credentials-compiler.mjs';
import {syncCredentials} from '../sync-credentials.mjs';
import {isRedlineFilename} from '../../../chatbot/packages/host-paths/index.js';

function captureLog() {
  const lines = [];
  return {
    lines,
    text: () => lines.join('\n'),
    log: (...a) => lines.push(a.join(' ')),
    error: (...a) => lines.push(a.join(' ')),
  };
}

test('parseCredentialsEnv supports numeric naming, # comments, blank lines, quotes and rejects duplicates', () => {
  const raw = [
    '# 第 1 个中转站（主力 + 备用强模型）',
    'BASEURL1=https://relay1.example.test/v1  # 行尾注释',
    'BASEURL1_APIKEY1=sk-sentinel-key-one',
    'BASEURL1_APIKEY2="sk-sentinel-key-two"',
    '',
    '# 第 2 个渠道',
    "export BASEURL2='https://relay2.example.test/v3'",
    'BASEURL2_APIKEY1=sk-sentinel-key-three',
    'NO_PROXY=127.0.0.1,localhost,::1',
  ].join('\n');

  const {entries, keyCount} = parseCredentialsEnv(raw);
  assert.equal(keyCount, 6);
  assert.equal(entries.BASEURL1, 'https://relay1.example.test/v1');
  assert.equal(entries.BASEURL1_APIKEY1, 'sk-sentinel-key-one');
  assert.equal(entries.BASEURL1_APIKEY2, 'sk-sentinel-key-two');
  assert.equal(entries.BASEURL2, 'https://relay2.example.test/v3');
  assert.equal(entries.BASEURL2_APIKEY1, 'sk-sentinel-key-three');
  assert.equal(entries.NO_PROXY, '127.0.0.1,localhost,::1');

  // Duplicate key must be rejected with line numbers
  assert.throws(
    () => parseCredentialsEnv('BASEURL1_APIKEY2=a\n# note\nBASEURL1_APIKEY2=b\n'),
    /duplicate key "BASEURL1_APIKEY2" at line 3 \(first defined at line 1\)/u,
  );
  // Malformed line must be rejected
  assert.throws(() => parseCredentialsEnv('NOT_AN_ASSIGNMENT\n'), /syntax error at line 1/u);
  // Unclosed quote must be rejected
  assert.throws(() => parseCredentialsEnv('BASEURL1="https://unclosed\n'), /unclosed quote/u);
});

test('compileCredentials enforces narrow injection for paper-credentials.json and validates URLs', () => {
  const entries = {
    BASEURL1: 'https://relay1.example.test/v1',
    BASEURL1_APIKEY1: 'sk-shared-sentinel-111',
    PAPER_ONLY_KEY1: 'sk-paper-only-sentinel-222',
    OPENCLAW_GATEWAY_TOKEN: 'gw-sentinel-333',
    HTTP_PROXY: 'http://127.0.0.1:7897',
  };

  const compiled = compileCredentials(entries, {
    runtimeRequiredKeys: ['BASEURL1', 'BASEURL1_APIKEY1'],
    urlKeys: ['BASEURL1'],
    paperCredentialMap: {
      DEEPSEEK_API_KEY: 'BASEURL1_APIKEY1',
      OPENAI_API_KEY1_014: 'PAPER_ONLY_KEY1',
    },
  });

  assert.deepEqual(compiled.missingRuntime, []);
  assert.deepEqual(compiled.missingPaper, []);
  assert.deepEqual(compiled.invalidUrls, []);

  // Paper-only key stays OUT of runtime-env.json; shared key appears in both
  assert.equal(Object.hasOwn(compiled.runtimeEnv, 'PAPER_ONLY_KEY1'), false);
  assert.equal(compiled.runtimeEnv.BASEURL1, 'https://relay1.example.test/v1');
  assert.equal(compiled.runtimeEnv.BASEURL1_APIKEY1, 'sk-shared-sentinel-111');
  assert.equal(compiled.runtimeEnv.OPENCLAW_GATEWAY_TOKEN, 'gw-sentinel-333');

  // paper-credentials.json receives ONLY the mapped paper keys under target IDs
  assert.deepEqual(compiled.paperCredentials, {
    DEEPSEEK_API_KEY: 'sk-shared-sentinel-111',
    OPENAI_API_KEY1_014: 'sk-paper-only-sentinel-222',
  });

  // Invalid URL is caught
  const bad = compileCredentials({...entries, BASEURL1: 'not-a-url'}, {urlKeys: ['BASEURL1']});
  assert.deepEqual(bad.invalidUrls, ['BASEURL1']);
});

test('syncCredentials --init, --diff, --apply lifecycle is atomic, 0600, and leaks zero secrets', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-cred-sync-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const repoRoot = path.join(root, 'repo');
  const stateRoot = path.join(root, 'runtime');
  const rollbackRoot = path.join(root, 'rollback');
  fs.mkdirSync(path.join(repoRoot, 'config'), {recursive: true});
  fs.mkdirSync(stateRoot, {recursive: true, mode: 0o700});

  const sentinels = [
    'sk-sentinel-relay1-aaaa',
    'sk-sentinel-paper-bbbb',
    'gw-sentinel-token-cccc',
    'sk-sentinel-updated-dddd',
  ];

  // Minimal routing table referencing BASEURL1 + BASEURL1_APIKEY1 + paper credentialMap
  fs.writeFileSync(path.join(repoRoot, 'config/model-routing.json'), JSON.stringify({
    version: 1,
    channels: {
      ch1: {
        baseUrlEnv: 'BASEURL1',
        api: 'openai-responses',
        apiKeyEnv: 'BASEURL1_APIKEY1',
        models: [{id: 'model-1', name: 'Model 1', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 8192}],
      },
    },
    slots: {
      chat: {primary: 'ch1/model-1', fallbacks: []},
      papers: {credentialMap: {OPENAI_API_KEY1_014: 'PAPER_KEY1', DEEPSEEK_API_KEY: 'BASEURL1_APIKEY1'}},
    },
  }, null, 2));

  // Existing runtime-env.json + paper-credentials.json before --init
  fs.writeFileSync(path.join(stateRoot, 'runtime-env.json'), JSON.stringify({
    BASEURL1: 'https://relay1.example.test/v1',
    BASEURL1_APIKEY1: sentinels[0],
    OPENCLAW_GATEWAY_TOKEN: sentinels[2],
  }), {mode: 0o600});
  fs.writeFileSync(path.join(stateRoot, 'paper-credentials.json'), JSON.stringify({
    DEEPSEEK_API_KEY: sentinels[0],
    OPENAI_API_KEY1_014: sentinels[1],
  }), {mode: 0o600});

  // 1. --init bootstraps credentials.env with comments and 0600 permissions
  const log1 = captureLog();
  assert.equal(syncCredentials({repoRoot, stateRoot, rollbackRoot, args: ['--init'], log: log1}), 0);
  const envFile = path.join(stateRoot, 'credentials.env');
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
  const envText = fs.readFileSync(envFile, 'utf8');
  assert.match(envText, /论文翻译专用凭据/u);
  assert.match(envText, /PAPER_KEY1|OPENAI_API_KEY1_014/u);

  // Replace OPENAI_API_KEY1_014 with PAPER_KEY1 and rotate BASEURL1_APIKEY1
  const edited = envText
    .replace('OPENAI_API_KEY1_014=', 'PAPER_KEY1=')
    .replace(sentinels[0], sentinels[3]);
  fs.writeFileSync(envFile, edited, {mode: 0o600});

  // 2. --diff detects changes without printing any secret sentinel
  const log2 = captureLog();
  assert.equal(syncCredentials({repoRoot, stateRoot, rollbackRoot, args: ['--diff'], log: log2}), 1);
  assert.match(log2.text(), /CHANGED\s+runtime-env\.json :: BASEURL1_APIKEY1/u);
  assert.match(log2.text(), /CHANGED\s+paper-credentials\.json :: DEEPSEEK_API_KEY/u);

  // 3. --apply compiles atomically and backs up previous copies
  const log3 = captureLog();
  assert.equal(syncCredentials({repoRoot, stateRoot, rollbackRoot, args: ['--apply'], log: log3}), 0);
  assert.equal(fs.statSync(path.join(stateRoot, 'runtime-env.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(stateRoot, 'paper-credentials.json')).mode & 0o777, 0o600);
  assert.ok(fs.existsSync(path.join(rollbackRoot, 'runtime-env.before.json')));
  assert.ok(fs.existsSync(path.join(rollbackRoot, 'paper-credentials.before.json')));

  const liveRt = JSON.parse(fs.readFileSync(path.join(stateRoot, 'runtime-env.json'), 'utf8'));
  const livePaper = JSON.parse(fs.readFileSync(path.join(stateRoot, 'paper-credentials.json'), 'utf8'));
  assert.equal(liveRt.BASEURL1_APIKEY1, sentinels[3]);
  assert.equal(Object.hasOwn(liveRt, 'PAPER_KEY1'), false);
  assert.deepEqual(livePaper, {DEEPSEEK_API_KEY: sentinels[3], OPENAI_API_KEY1_014: sentinels[1]});

  // 4. --check now passes
  const log4 = captureLog();
  assert.equal(syncCredentials({repoRoot, stateRoot, rollbackRoot, args: [], log: log4}), 0);
  assert.match(log4.text(), /credentials in sync/u);

  // Zero secrets in ANY log output
  const allOutput = [log1.text(), log2.text(), log3.text(), log4.text()].join('\n');
  for (const s of sentinels) {
    assert.equal(allOutput.includes(s), false, `secret leaked in log output: ${s}`);
  }
});

test('renderInitialCredentialsEnv round-trips cleanly and host-paths protects credentials.env', () => {
  const rendered = renderInitialCredentialsEnv({
    runtimeEnv: {BASEURL1: 'https://a.invalid/v1', BASEURL1_APIKEY1: 'val with # hash', HTTP_PROXY: 'http://127.0.0.1:7897'},
    paperCredentials: {OPENAI_API_KEY1_014: 'paper-secret'},
  });
  const parsed = parseCredentialsEnv(rendered);
  assert.equal(parsed.entries.BASEURL1_APIKEY1, 'val with # hash');
  assert.equal(parsed.entries.OPENAI_API_KEY1_014, 'paper-secret');
  assert.equal(diffSecretMaps({a: '1'}, {a: '1'}).aligned, true);
  assert.equal(isRedlineFilename('/home/afrangry/.openclaw-fusion/credentials.env'), true);
});
