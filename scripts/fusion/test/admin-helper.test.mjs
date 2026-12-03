// Exercise the real helper's argument checks with only its two effect binaries replaced by recording stubs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-helper-test-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const log = path.join(root, 'calls.jsonl'), stub = path.join(root, 'effect');
  fs.writeFileSync(stub, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({args:process.argv.slice(2), frontend:process.env.DEBIAN_FRONTEND, path:process.env.PATH})+'\\n');\n`, {mode: 0o700});
  const file = path.join(root, 'helper.sh');
  fs.writeFileSync(file, fs.readFileSync(new URL('../kurumi-admin-helper.sh', import.meta.url), 'utf8')
    .replaceAll('/usr/bin/systemctl', stub).replaceAll('/usr/bin/apt-get', stub), {mode: 0o700});
  const run = (args, extraEnv = {}) => {
    const fd = fs.openSync(path.join(root, 'output'), 'w');
    try { return spawnSync('/bin/bash', [file, ...args], {env: {...process.env, SUDO_UID: String(process.getuid()), ...extraEnv}, stdio: ['ignore', fd, fd], timeout: 5000}); }
    finally { fs.closeSync(fd); }
  };
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return {root, run, calls};
}

test('helper routes all bounded service operations using fixed argv and a fixed PATH', t => {
  const f = fixture(t);
  for (const op of ['status', 'start', 'stop', 'restart']) {
    assert.equal(f.run(['service', op, 'fixture@one.service']).status, 0);
    assert.deepEqual(f.calls().at(-1).args, [op === 'status' ? 'show' : op, '--', 'fixture@one.service']);
    assert.equal(f.calls().at(-1).path, '/usr/sbin:/usr/bin:/sbin:/bin');
  }
});

test('helper rejects unrecognized operations, malformed units, critical units and injection without effects', t => {
  const f = fixture(t);
  const invalid = [[], ['shell', 'id'], ['service'], ['service', 'reload', 'okay.service'], ['service', 'stop', 'okay.service', 'extra'],
    ...['ssh.service', 'sshd.service', 'ssh@fixture.service', 'systemd-networkd.service', 'systemd-resolved.service', 'systemd-logind.service',
      'dbus.service', 'NetworkManager.service', 'polkit.service', 'sudo.service', '-x.service', '.x.service', 'a..b.service', 'okay.service;id', 'x.timer', 'a'.repeat(129) + '.service'].map(unit => ['service', 'stop', unit])];
  for (const args of invalid) assert.equal(f.run(args).status, 2, JSON.stringify(args));
  assert.equal(f.calls().length, 0);
});

test('helper validates APT counts/names and protected removals then passes literal args noninteractively', t => {
  const f = fixture(t);
  assert.equal(f.run(['apt-update']).status, 0);
  assert.deepEqual(f.calls().at(-1).args, ['update']);
  assert.equal(f.run(['apt-install', 'curl', 'libstdc++6', 'fixture.dev']).status, 0);
  assert.deepEqual(f.calls().at(-1).args, ['install', '-y', '--no-install-recommends', '--', 'curl', 'libstdc++6', 'fixture.dev']);
  assert.equal(f.calls().at(-1).frontend, 'noninteractive');
  assert.equal(f.run(['apt-remove', 'fixture-package']).status, 0);
  assert.deepEqual(f.calls().at(-1).args, ['remove', '-y', '--', 'fixture-package']);
  const count = f.calls().length;
  for (const args of [['apt-update', 'extra'], ['apt-install'], ['apt-remove'], ['apt-install', '--flag'], ['apt-install', 'curl;id'],
    ['apt-install', 'UPPER'], ['apt-install', 'sudo-'], ['apt-remove', 'fixture+'],
    ['apt-install', 'x'.repeat(129)], ['apt-install', ...Array(17).fill('curl')],
    ...['systemd', 'sudo', 'openssh-server', 'openssh-client', 'libc6', 'apt', 'dpkg', 'bash', 'coreutils', 'network-manager', 'tailscale', 'nodejs'].map(pkg => ['apt-remove', pkg])]) {
    assert.equal(f.run(args).status, 2, JSON.stringify(args));
  }
  assert.equal(f.calls().length, count);
});

test('helper resolves local DEBs and refuses missing files, directories, hardlinks, ownership mismatch and symlink escape', t => {
  const f = fixture(t), deb = path.join(f.root, '包 空格.deb');
  fs.writeFileSync(deb, 'synthetic');
  const link = path.join(f.root, 'link.deb'); fs.symlinkSync(deb, link);
  assert.equal(f.run(['dpkg-install', link]).status, 0);
  assert.deepEqual(f.calls().at(-1).args, ['install', '-y', '--', deb]);
  const count = f.calls().length;
  const otherDeb = path.join(f.root, 'other.deb'); fs.writeFileSync(otherDeb, 'synthetic');
  assert.equal(f.run(['dpkg-install', otherDeb], {SUDO_UID: String(process.getuid() + 1)}).status, 2);
  const dir = path.join(f.root, 'directory.deb'); fs.mkdirSync(dir);
  const outside = path.join(f.root, 'escape.deb'); fs.symlinkSync('/etc/hosts', outside);
  const hard = path.join(f.root, 'hard.deb'); fs.linkSync(deb, hard);
  for (const args of [['dpkg-install'], ['dpkg-install', deb, 'extra'], ['dpkg-install', '/etc/shadow.deb'],
    ['dpkg-install', path.join(f.root, 'missing.deb')], ['dpkg-install', dir], ['dpkg-install', outside], ['dpkg-install', hard]]) {
    assert.equal(f.run(args).status, 2, JSON.stringify(args));
  }
  assert.equal(f.calls().length, count);
});
