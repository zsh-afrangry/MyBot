// Read-only, allowlisted production snapshots. Never copy credentials or sessions.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export const DEFAULT_PROD_ROOT = '/home/afrangry/.openclaw-fusion';
const databases = [
  'state/personal-reminders/reminders.sqlite',
  'state/personal-reminder-list/list.sqlite',
  'state/flights/flights.sqlite',
  'state/personal-weather/weather.sqlite',
  'state/personal-weather/weather-cache.sqlite',
  'state/kurumi-promilia/private/plans.sqlite',
  'state/kurumi-promilia/public/public-cache.sqlite',
  'state/files/files.sqlite',
  'state/host-admin/actions.sqlite',
  'state/kurumi-mail/mail.sqlite',
  'state/knowledgemap/bill-imports.sqlite',
  // Memory continuity v2/v3 uses this database; Markdown memory also survives.
  'workspace/.kurumi-memory/state.sqlite',
];
const within = (root, file) => file === root || file.startsWith(root + path.sep);
const excluded = relative => relative.split(path.sep).some(name => ['channel', 'credentials', 'runtime-env.json'].includes(name)
  || /^openclaw\.json/u.test(name) || /-token$/u.test(name) || /^runtime.*\.log$/u.test(name));

// Check every ancestor, including missing leaves and dangling symlinks.
export function noSymlinks(file) {
  const absolute = path.resolve(file);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, {throwIfNoEntry: false});
    if (!stat) return;
    if (stat.isSymbolicLink()) throw Error('sim_symlink_rejected');
  }
}

const stamp = file => {
  const stat = fs.lstatSync(file, {throwIfNoEntry: false, bigint: true});
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('snapshot_database_not_regular');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
};

function copyDatabaseBytes(src, dst) {
  const input = fs.openSync(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let output;
  try {
    const stat = fs.fstatSync(input);
    if (!stat.isFile()) throw Error('snapshot_database_not_regular');
    output = fs.openSync(dst, 'wx', 0o600);
    const buffer = Buffer.alloc(1024 * 1024);
    // Bound this attempt to the observed size: a busy WAL cannot grow forever.
    let remaining = stat.size;
    while (remaining) {
      const count = fs.readSync(input, buffer, 0, Math.min(remaining, buffer.length), null);
      if (!count) break;
      let written = 0;
      while (written < count) written += fs.writeSync(output, buffer, written, count - written);
      remaining -= count;
    }
  } finally {fs.closeSync(input); if (output !== undefined) fs.closeSync(output);}
}

function vacuumSnapshot(src, dst) {
  // SQLite READONLY alone can create source WAL/SHM files and update SHM read
  // marks. Stage only raw database/WAL bytes, never open the production DB in
  // SQLite. Identity, size, mtime and ctime must stay stable across the entire
  // capture; a concurrent writer/checkpoint causes a retry, then fails closed.
  for (let attempt = 0; attempt < 3; attempt++) {
    const staging = fs.mkdtempSync(path.join(path.dirname(dst), '.sim-snapshot-'));
    fs.chmodSync(staging, 0o700);
    try {
      const files = [src, src + '-wal'];
      files.forEach(noSymlinks);
      const before = files.map(stamp), staged = path.join(staging, 'source.sqlite');
      if (!before[0]) throw Error('snapshot_database_disappeared');
      for (const [index, file] of files.entries()) if (before[index]) copyDatabaseBytes(file, staged + (index ? '-wal' : ''));
      const after = files.map(stamp);
      if (before.some((value, index) => value !== after[index])) continue;
      const db = new DatabaseSync(staged, {readOnly: true});
      try {
        db.exec('PRAGMA busy_timeout = 3000');
        db.exec("VACUUM INTO '" + dst.replaceAll("'", "''") + "'");
      } finally {db.close();}
      fs.chmodSync(dst, 0o600);
      return;
    } catch (error) {
      fs.rmSync(dst, {force: true});
      if (error.code !== 'ENOENT') throw error;
    } finally {fs.rmSync(staging, {recursive: true, force: true});}
  }
  throw Error('snapshot_database_busy');
}

export function snapshotProdState({sourceRoot = DEFAULT_PROD_ROOT, targetRoot, includePersonalDatabases = true} = {}) {
  if (!path.isAbsolute(targetRoot ?? '')) throw Error('snapshot_target_must_be_absolute');
  sourceRoot = path.resolve(sourceRoot);
  targetRoot = path.resolve(targetRoot);
  noSymlinks(sourceRoot);
  noSymlinks(targetRoot);
  if (!fs.statSync(sourceRoot).isDirectory()) throw Error('snapshot_source_not_directory');
  if (within(sourceRoot, targetRoot) || within(targetRoot, sourceRoot)) throw Error('snapshot_roots_overlap');
  fs.mkdirSync(targetRoot, {recursive: true, mode: 0o700});
  fs.chmodSync(targetRoot, 0o700);
  const result = {clonedDatabases: [], copiedFiles: [], skipped: []};
  const source = relative => {
    if (excluded(relative)) {result.skipped.push({path: relative, reason: 'excluded'}); return;}
    const file = path.join(sourceRoot, relative);
    try {
      noSymlinks(file);
      const stat = fs.lstatSync(file, {throwIfNoEntry: false});
      if (stat?.isFile()) return file;
      result.skipped.push({path: relative, reason: stat ? 'not_regular' : 'missing'});
    } catch (error) {
      if (error.message !== 'sim_symlink_rejected') throw error;
      result.skipped.push({path: relative, reason: 'symlink'});
    }
  };
  const destination = relative => {
    const file = path.join(targetRoot, relative);
    noSymlinks(file);
    fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    if (fs.existsSync(file)) throw Error('snapshot_destination_exists');
    return file;
  };
  for (const relative of databases) {
    if (!includePersonalDatabases) {result.skipped.push({path: relative, reason: 'databases_disabled'}); continue;}
    const src = source(relative);
    if (!src) continue;
    // Opening WAL databases read-only must also reject symlinked sidecars.
    noSymlinks(src + '-wal');
    noSymlinks(src + '-shm');
    const dst = destination(relative);
    vacuumSnapshot(src, dst);
    result.clonedDatabases.push(relative);
  }
  const copy = relative => {
    const src = source(relative);
    if (!src) return;
    const dst = destination(relative);
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(dst, 0o600);
    result.copiedFiles.push(relative);
  };
  const walk = (relative, recursive, accepts) => {
    if (excluded(relative)) {result.skipped.push({path: relative, reason: 'excluded'}); return;}
    const dir = path.join(sourceRoot, relative);
    try {noSymlinks(dir);} catch {result.skipped.push({path: relative, reason: 'symlink'}); return;}
    if (!fs.existsSync(dir)) return;
    if (!fs.lstatSync(dir).isDirectory()) return;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = path.join(relative, entry.name);
      if (entry.isSymbolicLink()) result.skipped.push({path: child, reason: 'symlink'});
      else if (entry.isDirectory() && recursive) walk(child, recursive, accepts);
      else if (entry.isFile() && accepts(entry.name)) copy(child);
    }
  };
  walk('state/kurumi-e7', false, name => name.endsWith('.json'));
  copy('workspace/MEMORY.md');
  walk('workspace/memory', true, name => name.endsWith('.md'));
  return result;
}
