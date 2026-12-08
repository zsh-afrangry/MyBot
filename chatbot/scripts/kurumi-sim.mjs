#!/usr/bin/env node
// Local simulation only: isolated Gateway, loopback OneBot, private temporary state.
// Default: read-only production snapshots, paid configured model, external writes blocked.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createSimController, sendSimTurn, SIM_REPO, startSimSession, statusSimSession, stopSimSession} from '../tests/acceptance/sim-channel.mjs';
import {noSymlinks} from '../tests/acceptance/sim-snapshot.mjs';

const help = `kurumi-sim: reusable isolated mock QQ client

  start [--session ID] [--clean | --snapshot-prod] [--live-external]
        [--enable-proactive] [--mock-model http://127.0.0.1:PORT/v1]
        [--idle-timeout-ms 1800000] [--fail-model PROVIDER ...]
  send --session ID [--message TEXT] [--image PATH] [--file PATH]
       [--reply-to MESSAGE_ID] [--as owner|member:QQ] [--timeout-ms 180000]
  status [--session ID]
  stop --session ID
  run --message TEXT [--message TEXT ...] [send/start options] [--out test-output/FILE.json]

--image / --file may be repeated (at most three of each per turn).
--clean (also --no-snapshot-prod) starts without production data.
--prod-root PATH selects a read-only snapshot/environment source.
--enable-proactive enables the isolated N3 proactive scheduler (disabled by default).
--idle-timeout-ms defaults to 1800000 (30m); pass e.g. 10800000 for 2h+ silence tests.
Default models use runtime environment credentials and may incur charges.
--mock-model uses only a loopback model fixture and reads no runtime credentials.
--live-external enables external reads; SMTP, sudo, bridge and Bilibili writes stay blocked.
--fail-model PROVIDER (repeatable) points only that sandbox provider at a loopback port that resets every
  connection, for isolated failover tests. Other providers stay real and may incur charges; not with --mock-model.
Each send includes frontend captures and a backend turn audit. Reports are private.
`;

function parse(argv) {
  const command = argv.shift() ?? '--help', options = {messages: [], images: [], files: []};
  const flags = new Map([['--session', 'sessionId'], ['--session-id', 'sessionId'], ['--mock-model', 'mockModel'],
    ['--prod-root', 'prodRoot'], ['--as', 'as'], ['--reply-to', 'replyTo'], ['--out', 'out'], ['--config', 'config'],
    ['--bot-id', 'botId'], ['--idle-timeout-ms', 'idleTimeoutMs'], ['--timeout-ms', 'timeoutMs'], ['--start-timeout-ms', 'startTimeoutMs']]);
  while (argv.length) {
    const flag = argv.shift();
    if (flag === '--help' || flag === '-h') return {command: '--help', options};
    if (flag === '--clean' || flag === '--no-snapshot-prod') {options.snapshotProd = false; continue;}
    if (flag === '--snapshot-prod') {options.snapshotProd = true; continue;}
    if (flag === '--live-external') {options.liveExternal = true; continue;}
    if (flag === '--enable-proactive') {options.enableProactive = true; continue;}
    if (flag === '--fail-model') {
      const name = argv.shift();
      if (!/^[a-z0-9][a-z0-9-]{0,47}$/u.test(name ?? '')) throw Error('invalid_sim_fail_model');
      (options.failModels ??= []).push(name); continue;
    }
    if (flag === '--turn-audit') continue; // Always enabled; accepted for scripts shared with kurumi log.
    const key = flags.get(flag) ?? ({'--message': 'messages', '--image': 'images', '--file': 'files'})[flag];
    if (!key || !argv.length) throw Error('invalid_sim_cli_argument');
    const value = argv.shift();
    if (['messages', 'images', 'files'].includes(key)) options[key].push(value);
    else options[key] = key.endsWith('Ms') ? Number(value) : value;
  }
  return {command, options};
}

async function serve(file) {
  if (!path.isAbsolute(file ?? '')) throw Error('sim_serve_config_required');
  noSymlinks(file);
  const options = JSON.parse(fs.readFileSync(file, 'utf8'));
  let controller, requestedStop = false, finish;
  const done = new Promise(resolve => {finish = resolve;});
  const stop = () => {requestedStop = true; if (controller) void controller.close().finally(finish);};
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    controller = await createSimController({...options, onClose: finish});
    if (requestedStop) await controller.close();
    await done;
  } catch (error) {
    // No Gateway stdout, stack traces, model text or credentials enter startup reports.
    fs.writeFileSync(path.join(path.dirname(file), 'failure.json'), JSON.stringify({
      code: 'sim_startup_failed', systemCode: error.code ?? null, stage: error.simStage, reportDir: error.reportDir,
    }), {mode: 0o600});
    throw Object.assign(Error('sim_startup_failed'), {code: error.code});
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}

function outputFile(file) {
  file = path.resolve(file);
  if (!file.startsWith(path.join(SIM_REPO, 'test-output') + path.sep)) throw Error('sim_output_must_be_in_test_output');
  noSymlinks(file);
  if (fs.existsSync(file)) throw Error('sim_output_already_exists');
  return file;
}

export async function runSimCli(argv = process.argv.slice(2)) {
  const {command, options} = parse([...argv]);
  if (['--help', '-h', 'help'].includes(command)) {process.stdout.write(help); return;}
  if (command === '_serve') {await serve(options.config); return;}
  if (!['start', 'send', 'status', 'stop', 'run'].includes(command)) throw Error('unknown_sim_cli_command');
  const out = options.out ? outputFile(options.out) : undefined;
  const {messages, images, files, as, replyTo, timeoutMs, out: _out, config: _config, ...startOptions} = options;
  let result;
  if (command === 'start') result = await startSimSession(startOptions);
  else if (command === 'send') {
    if (!options.sessionId || messages.length > 1) throw Error('sim_send_requires_session_and_one_message');
    result = await sendSimTurn({sessionId: options.sessionId, message: messages[0] ?? '', images, files, as, replyTo, timeoutMs});
  } else if (command === 'stop') result = await stopSimSession({sessionId: options.sessionId});
  else if (command === 'status') {
    if (options.sessionId) result = await statusSimSession({sessionId: options.sessionId});
    else {
      const root = path.join(SIM_REPO, 'test-output/sim-sessions');
      const sessions = [];
      for (const entry of fs.existsSync(root) ? fs.readdirSync(root, {withFileTypes: true}) : []) {
        if (!entry.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(entry.name)) continue;
        try {sessions.push(await statusSimSession({sessionId: entry.name}));}
        catch {sessions.push({sessionId: entry.name, ok: false, code: 'sim_session_unreachable'});}
      }
      result = {ok: true, sessions};
    }
  } else {
    if (!messages.length) throw Error('sim_run_requires_message');
    const session = await startSimSession(startOptions), turns = [];
    let cleanup;
    try {
      for (const message of messages) {
        const turn = await sendSimTurn({sessionId: session.sessionId, message, images, files, as, replyTo, timeoutMs});
        turns.push(turn);
        if (!turn.ok) break;
      }
    } finally {cleanup = await stopSimSession({sessionId: session.sessionId});}
    result = {ok: cleanup.ok && turns.length === messages.length && turns.every(turn => turn.ok), session, turns, cleanup};
  }
  if (out) {
    fs.mkdirSync(path.dirname(out), {recursive: true, mode: 0o700});
    fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  }
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!result.ok) process.exitCode = 1;
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSimCli().catch(error => {
    const code = /^(?:sim_|invalid_sim_|unknown_sim_|mock_model_|snapshot_)[a-z0-9_]+$/u.test(error.message) ? error.message : 'sim_command_failed';
    process.stderr.write(JSON.stringify({ok: false, code, ...(error.code ? {systemCode: error.code} : {}),
      ...(error.simStage ? {stage: error.simStage} : {}), ...(error.reportDir ? {reportDir: error.reportDir} : {})}) + '\n');
    process.exitCode = 1;
  });
}
