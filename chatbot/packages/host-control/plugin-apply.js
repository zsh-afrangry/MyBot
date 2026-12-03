// Independent supervisor: restart can kill the Gateway that requested this operation.
// CLI has production effects; unit tests inject restart and health probes with disposable roots.
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {atomicWrite} from './experimental-plugins.js';

const execFileAsync = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export function readPluginSnapshot(file) {
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (snapshot.version !== 1 || typeof snapshot.openclaw !== 'string'
    || (snapshot.experimentalPlugins !== null && typeof snapshot.experimentalPlugins !== 'string')) throw Error('invalid_plugin_snapshot');
  const config = JSON.parse(snapshot.openclaw);
  if (!config?.plugins || typeof config.plugins !== 'object' || Array.isArray(config.plugins)) throw Error('invalid_plugin_snapshot');
  if (snapshot.experimentalPlugins !== null) {
    const spec = JSON.parse(snapshot.experimentalPlugins);
    if (spec.version !== 1 || !spec.plugins || typeof spec.plugins !== 'object' || Array.isArray(spec.plugins)) throw Error('invalid_plugin_snapshot');
  }
  return snapshot;
}

async function defaultProbe(stateRoot, remainingMs) {
  const cfg = JSON.parse(fs.readFileSync(path.join(stateRoot, 'openclaw.json'), 'utf8'));
  const credential = cfg.gateway?.auth?.token;
  let token = credential;
  if (typeof token !== 'string' || token.startsWith('${')) {
    const env = JSON.parse(fs.readFileSync(path.join(stateRoot, 'runtime-env.json'), 'utf8'));
    token = env.OPENCLAW_GATEWAY_TOKEN;
  }
  const {callGatewayFromCli} = await import('openclaw/plugin-sdk/gateway-runtime');
  const options = {config: cfg, url: `ws://127.0.0.1:${cfg.gateway.port}`, token,
    timeout: String(Math.max(1, Math.min(remainingMs, 1500))), json: true};
  const health = await callGatewayFromCli('health', options, {});
  if (health?.ok === false) return false;
  if (cfg.plugins.entries['kurumi-host-control']?.enabled) {
    return (await callGatewayFromCli('kurumi-host-control.status', options, {}))?.ready === true;
  }
  return true;
}

async function poll(probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'gateway_health_timeout';
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    let timer;
    try {
      const ready = await Promise.race([
        probe(remaining),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('gateway_health_timeout')), remaining); }),
      ]);
      if (ready === true || ready?.ok === true) return {ok: true};
    } catch (error) { lastReason = error.code === 'ECONNREFUSED' ? 'gateway_unavailable' : 'gateway_health_failed'; }
    finally { clearTimeout(timer); }
    if (Date.now() < deadline) await delay(Math.min(250, deadline - Date.now()));
  }
  return {ok: false, reason: lastReason};
}

export async function runPluginApply({stateRoot, repoRoot, lastGoodPath = path.join(stateRoot, 'last-known-good.json'),
  serviceUnit = 'kurumi-fusion.service', timeoutMs = 30000, waitForReady, restartService, restoreFiles, proposalId} = {}) {
  if (!path.isAbsolute(stateRoot) || fs.realpathSync(stateRoot) !== stateRoot
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000
    || !/^[a-zA-Z0-9@_-]+\.service$/u.test(serviceUnit)) throw Error('invalid_plugin_apply_options');
  const snapshot = readPluginSnapshot(lastGoodPath);
  const directory = path.join(stateRoot, 'state/host-admin');
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const resultPath = path.join(directory, 'last-plugin-apply.json');
  const restart = restartService ?? (() => execFileAsync('/usr/bin/systemctl', ['--user', 'restart', serviceUnit], {timeout: timeoutMs}));
  const probe = waitForReady ?? (remaining => defaultProbe(stateRoot, remaining));
  const record = result => atomicWrite(resultPath, JSON.stringify({...result, proposalId: proposalId ?? snapshot.proposalId, at: new Date().toISOString()}, null, 2) + '\n');
  record({status: 'applying'});
  let health;
  try { await restart(); health = await poll(probe, timeoutMs); }
  catch { health = {ok: false, reason: 'service_restart_failed'}; }
  if (health.ok) {
    const result = {ok: true, status: 'committed'};
    record(result);
    fs.rmSync(path.join(directory, 'plugin-apply.lock'), {force: true});
    return result;
  }
  record({status: 'rolling_back', reason: health.reason});
  const restore = restoreFiles ?? (previous => {
    // Rename each complete file; never expose partially written JSON to a restarting Gateway.
    atomicWrite(path.join(stateRoot, 'openclaw.json'), previous.openclaw);
    const registry = path.join(stateRoot, 'experimental-plugins.json');
    if (previous.experimentalPlugins === null) fs.rmSync(registry, {force: true});
    else atomicWrite(registry, previous.experimentalPlugins);
  });
  await restore(snapshot);
  let recovery;
  try { await restart(); recovery = await poll(probe, timeoutMs); }
  catch { recovery = {ok: false, reason: 'rollback_restart_failed'}; }
  const result = {ok: false, status: 'rolled_back', reason: health.reason, recovered: recovery.ok,
    ...(recovery.ok ? {} : {recoveryReason: recovery.reason})};
  record(result);
  fs.rmSync(path.join(directory, 'plugin-apply.lock'), {force: true});
  return result;
}

