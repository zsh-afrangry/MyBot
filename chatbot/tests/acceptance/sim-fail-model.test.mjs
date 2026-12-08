// Offline only: loopback reset server and synthetic sandbox config; no model, production state or QQ.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {buildSimConfig, startResetServer} from './sim-channel.mjs';

const onebot = {token: 'synthetic-sim-token', httpUrl: 'http://127.0.0.1:9/', wsUrl: 'ws://127.0.0.1:9/'};
const failModelUrl = 'http://127.0.0.1:45678/v1';
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'kurumi-sim-fail-'));
  t.after(() => {
    fs.rmSync(root, {recursive: true, force: true});
    fs.rmSync(root + '-space', {recursive: true, force: true});
  });
  return root;
}

test('reset server accepts and resets every connection, so fetch fails like an upstream ECONNRESET', async t => {
  const reset = await startResetServer();
  t.after(() => reset.close());
  const url = new URL(reset.url);
  assert.equal(url.hostname, '127.0.0.1');
  const socket = net.connect(Number(url.port), url.hostname);
  socket.on('connect', () => socket.write('POST /v1/responses HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}'));
  const outcome = await new Promise(resolve => {
    socket.once('error', error => resolve(error.code));
    socket.once('close', () => resolve('closed'));
  });
  assert(['ECONNRESET', 'closed'].includes(outcome), outcome);
  await assert.rejects(fetch(reset.url + '/responses', {method: 'POST', body: '{}'}));
});

test('fail-model redirects only the named provider and keeps credentials, models and fallback chains real', t => {
  const real = buildSimConfig({sandboxRoot: sandbox(t), snapshotProd: false, onebot});
  const cfg = buildSimConfig({sandboxRoot: sandbox(t), snapshotProd: false, onebot, failModels: ['cortex-high', 'cortex-high'], failModelUrl});
  assert.equal(cfg.models.providers['cortex-high'].baseUrl, failModelUrl);
  for (const [name, provider] of Object.entries(cfg.models.providers)) {
    if (name !== 'cortex-high') assert.equal(provider.baseUrl, real.models.providers[name].baseUrl, name);
  }
  assert.deepEqual(cfg.models.providers['cortex-high'].apiKey, real.models.providers['cortex-high'].apiKey);
  assert.deepEqual(cfg.models.providers['cortex-high'].models, real.models.providers['cortex-high'].models);
  assert.deepEqual(cfg.agents.defaults.model, real.agents.defaults.model);
  assert.deepEqual(cfg.agents.entries.main.model, real.agents.entries.main.model);
});

test('fail-model rejects unknown providers, non-loopback targets, a missing URL and mock mode', t => {
  const base = {snapshotProd: false, onebot, failModelUrl};
  assert.throws(() => buildSimConfig({...base, sandboxRoot: sandbox(t), failModels: ['absent-provider']}), /sim_fail_model_unknown_provider/);
  assert.throws(() => buildSimConfig({...base, sandboxRoot: sandbox(t), failModels: ['__proto__']}), /sim_fail_model_unknown_provider/);
  assert.throws(() => buildSimConfig({...base, sandboxRoot: sandbox(t), failModels: ['cortex-high'], failModelUrl: 'https://cortexlane.net/v1'}), /sim_fail_model_must_be_loopback/);
  assert.throws(() => buildSimConfig({...base, sandboxRoot: sandbox(t), failModels: ['cortex-high'], failModelUrl: undefined}), /sim_fail_model_url_required/);
  assert.throws(() => buildSimConfig({...base, sandboxRoot: sandbox(t), failModels: ['cortex-high'], mockModel: 'http://127.0.0.1:45679/v1'}), /sim_fail_model_conflicts_mock_model/);
});
