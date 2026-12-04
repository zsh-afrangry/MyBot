import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {freezeConfirmationFacts} from '../../packages/confirmation-core/dist/index.js';
import {fail, object} from './policy.js';
import {ACCOUNT_DOMAIN, digest, privateDirectory} from './store.js';

const FORMAT = 'yoyo-data';
const VERSION = 1;
export const MAX_ACCOUNT_BYTES = 20 * 1024 * 1024;
const TOP_SECTIONS = ['account', 'characters', 'items', 'gacha'];
const ARRAY_SECTIONS = ['shops', 'inventory', 'currencies', 'handbook', 'petIndividuals', 'petBoxes', 'petEggs', 'snackBags', 'ornaments'];
const OBJECT_SECTIONS = ['coverage', 'loadouts', 'tasks', 'achievements', 'homeTechnology', 'abyss', 'weekly', 'captures', 'map',
  'homeProduction', 'heroAttributes', 'trade', 'daily', 'gameMap', 'reputation', 'recipes'];
const KNOWN_SECTIONS = [...ARRAY_SECTIONS, ...OBJECT_SECTIONS].map(key => 'promilia.' + key);

export function maskUid(uid) {
  const value = String(uid);
  return value.length <= 4 ? '****' : value.slice(0, 2) + '*'.repeat(value.length - 4) + value.slice(-2);
}

export function parseAccountArchive(bytes) {
  if (bytes.byteLength > MAX_ACCOUNT_BYTES) fail('account_file_too_large');
  // Keep exact numeric tokens for round-tripping extensions, including unsafe integer IDs.
  const numbers = new WeakMap();
  let doc;
  try {
    doc = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes), function (key, value, context) {
      if (typeof value === 'number' && Number.isFinite(value) && context.source !== JSON.stringify(value)) {
        if (!numbers.has(this)) numbers.set(this, new Map());
        numbers.get(this).set(key, context.source);
      }
      return value;
    });
  } catch {fail('account_invalid_json');}
  const visit = (value, depth) => {
    if (depth > 32 || typeof value === 'number' && !Number.isFinite(value)) fail('account_invalid_archive');
    if (value && typeof value === 'object') {
      for (const key in value) {
        if (['__proto__', 'prototype', 'constructor'].includes(key)) fail('account_invalid_archive');
        visit(value[key], depth + 1);
      }
    }
  };
  visit(doc, 0);
  if (!object(doc) || doc.format !== FORMAT || doc.schema_version !== VERSION || !object(doc.account)
    || !TOP_SECTIONS.slice(1).every(key => Array.isArray(doc[key]))) fail('account_invalid_archive');
  const uid = doc.account.uid;
  if (Number.isSafeInteger(uid) && uid > 0) doc.account.uid = String(uid);
  else if (typeof uid !== 'string' || !/^[0-9]{1,24}$/u.test(uid) || /^0+$/u.test(uid)) fail('account_invalid_archive');

  const skippedSections = [];
  if (Object.hasOwn(doc, 'promilia') && !object(doc.promilia)) {
    delete doc.promilia;
    skippedSections.push('promilia');
  }
  for (const [sections, valid] of [[ARRAY_SECTIONS, Array.isArray], [OBJECT_SECTIONS, object]]) {
    for (const key of sections) {
      if (!doc.promilia || !Object.hasOwn(doc.promilia, key) || valid(doc.promilia[key])) continue;
      delete doc.promilia[key];
      skippedSections.push('promilia.' + key);
    }
  }
  const archive = JSON.stringify(doc, function (key, value) {
    const source = typeof value === 'number' && numbers.get(this)?.get(key);
    return source ? JSON.rawJSON(source) : value;
  });
  if (Buffer.byteLength(archive) > MAX_ACCOUNT_BYTES) fail('account_file_too_large');
  return {doc, archive, skippedSections};
}

const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

export function resolveSafeImportFile(root, requested) {
  if (!root) fail('account_import_disabled');
  if (typeof requested !== 'string' || !requested || requested.length > 4096 || requested.includes('\0')
    || requested.endsWith(path.sep) || requested.split(path.sep).includes('..')
    || path.extname(requested).toLowerCase() !== '.json') fail('account_invalid_import_file');
  try {
    const realRoot = fs.realpathSync(root);
    const file = path.resolve(realRoot, requested);
    const lexicalRoot = inside(path.resolve(root), file) ? path.resolve(root) : realRoot;
    if (!inside(lexicalRoot, file)) fail('account_invalid_import_file');
    const parts = path.relative(lexicalRoot, file).split(path.sep);
    let current = realRoot;
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current);
      if (index < parts.length - 1) {
        if (!stat.isDirectory()) fail('account_invalid_import_file');
      } else {
        if (!stat.isFile()) fail('account_invalid_import_file');
        if (stat.size > MAX_ACCOUNT_BYTES) fail('account_file_too_large');
      }
    }
    return current;
  } catch (error) {
    if (error.code?.startsWith('account_')) throw error;
    fail('account_invalid_import_file');
  }
}

function readAccountFile(root, requested) {
  const file = resolveSafeImportFile(root, requested);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    // Verify the opened file on the Linux host before reading, including parent-directory swaps.
    if (!stat.isFile() || fs.realpathSync('/proc/self/fd/' + fd) !== file) fail('account_invalid_import_file');
    if (stat.size > MAX_ACCOUNT_BYTES) fail('account_file_too_large');
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size) fail(length > MAX_ACCOUNT_BYTES ? 'account_file_too_large' : 'account_invalid_import_file');
    return parseAccountArchive(bytes.subarray(0, length));
  } catch (error) {
    if (error.code?.startsWith('account_')) throw error;
    fail('account_invalid_import_file');
  } finally {if (fd !== undefined) fs.closeSync(fd);}
}

function sectionMap(doc) {
  return new Map([...TOP_SECTIONS.map(key => [key, doc[key]]),
    ...Object.entries(doc.promilia ?? {}).map(([key, value]) => ['promilia.' + key, value])]);
}

export function archiveMetadata(doc) {
  const scalar = value => {
    if (typeof value !== 'number' && (typeof value !== 'string' || value.length > 128)) return null;
    return String(value) === doc.account.uid ? null : value;
  };
  return {uidMasked: maskUid(doc.account.uid), exportedAt: scalar(doc.exported_at ?? doc.exportedAt),
    resourceVersion: scalar(doc.resource_version)};
}

const sectionCount = value => Array.isArray(value) ? value.length : object(value) ? Object.keys(value).length : null;

const containerSections = new Map([['inventory', 'ordinaryBag'], ['items', 'soulessences'],
  ...['currencies', 'ornaments', 'petIndividuals', 'petEggs', 'snackBags'].map(key => [key, key])]);

export function sectionObserved(doc, section) {
  const key = section.replace(/^promilia\./u, ''), coverage = doc.promilia?.coverage;
  const container = containerSections.get(key);
  return coverage?.[key]?.status !== 'unobserved'
    && (!container || coverage?.inventoryContainers?.[container]?.status !== 'unobserved');
}

function accountSummary(record, revealUid = false) {
  const {doc, skippedSections} = record, sections = sectionMap(doc);
  const availableSections = [...sections.keys()], observed = new Set(availableSections.filter(key => sectionObserved(doc, key)));
  return {format: FORMAT, schemaVersion: VERSION, ...archiveMetadata(doc), ...(revealUid ? {uid: doc.account.uid} : {}),
    sectionCounts: Object.fromEntries([...sections].map(([key, value]) => [key, observed.has(key) ? sectionCount(value) : null])),
    coverage: {observed: [...observed], unobserved: [...new Set([...TOP_SECTIONS, ...KNOWN_SECTIONS, ...availableSections])].filter(key => !observed.has(key))},
    extraSections: [...Object.keys(doc).filter(key => ![...TOP_SECTIONS, 'format', 'schema_version', 'promilia', 'exported_at', 'exportedAt', 'resource_version'].includes(key)),
      ...availableSections.filter(key => key.startsWith('promilia.') && !KNOWN_SECTIONS.includes(key))],
    availableSections, skippedSections};
}

function accountDiff(current, next) {
  if (!current) return null;
  const diffSections = doc => new Map([...sectionMap(doc), ...Object.entries(doc).filter(([key]) => !TOP_SECTIONS.includes(key) && key !== 'promilia')]);
  const before = diffSections(current.doc), after = diffSections(next.doc);
  const sections = [...new Set([...before.keys(), ...after.keys()])].flatMap(section => {
    const old = before.get(section), updated = after.get(section);
    if (JSON.stringify(old) === JSON.stringify(updated)) return [];
    return [{section, before: sectionCount(old), after: sectionCount(updated),
      change: !before.has(section) ? 'added' : !after.has(section) ? 'removed' : 'changed'}];
  });
  return {changed: current.archive !== next.archive, uidChanged: current.doc.account.uid !== next.doc.account.uid,
    before: archiveMetadata(current.doc), after: archiveMetadata(next.doc), sections};
}

function exportArchive(root, record, clock) {
  const fileName = 'yoyo-data-' + randomUUID() + '.json', filePath = path.join(root, fileName);
  let directory;
  try {
    privateDirectory(root);
    directory = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const location = '/proc/self/fd/' + directory;
    if (fs.realpathSync(location) !== path.resolve(root)) fail('account_export_failed');
    // Stage a complete file privately before publishing its name.
    const temp = path.join(location, '.' + fileName + '.tmp');
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      try {fs.writeFileSync(fd, record.archive, 'utf8');} finally {fs.closeSync(fd);}
      fs.linkSync(temp, path.join(location, fileName));
    } finally {fs.unlinkSync(temp);}
  } catch {fail('account_export_failed');}
  finally {if (directory !== undefined) fs.closeSync(directory);}
  return {fileName, filePath, bytes: Buffer.byteLength(record.archive), sha256: digest(record.archive),
    format: FORMAT, schemaVersion: VERSION, exportedAt: new Date(clock()).toISOString(), uidMasked: maskUid(record.doc.account.uid)};
}

const imported = (current, next) => ({status: 'imported', diff: accountDiff(current, next), summary: accountSummary(next)});
const cleared = current => ({status: 'cleared', uidMasked: maskUid(current.doc.account.uid)});

function proposal(store, owner, action, current, next, scope) {
  const active = maskUid(current.doc.account.uid);
  const facts = next ? ['星原账号操作：切换档案', '当前 UID：' + active, '新 UID：' + maskUid(next.doc.account.uid)]
    : ['星原账号操作：清空档案', '当前 UID：' + active];
  return {ok: true, status: 'confirmation_required', domain: ACCOUNT_DOMAIN,
    ...store.propose(owner, action, current, next, scope), ...freezeConfirmationFacts(facts)};
}

export function requireArchive(store, owner) {
  const record = store.get(owner);
  if (!record) fail('account_not_found');
  return record;
}

function redactUid(value, uid) {
  if (value === uid) return maskUid(uid);
  if (Array.isArray(value)) return value.map(row => redactUid(row, uid));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key, /^(?:account_?)?uid$/iu.test(key) && (typeof child === 'string' || typeof child === 'number') ? maskUid(child) : redactUid(child, uid),
  ]));
}

export function queryAccount(service, args, owner, scope) {
  const {accounts: store, config, clock} = service;
  const {action, proposalId, importFile, requestKey, revealUid, section, ...selection} = args;
  if (revealUid !== undefined && typeof revealUid !== 'boolean') fail('invalid_input');

  if (action === 'account_import_preview') {
    const next = readAccountFile(config.importRoot, importFile), current = store.get(owner);
    return {summary: accountSummary(next), skippedSections: next.skippedSections,
      requiresConfirmation: Boolean(current && current.doc.account.uid !== next.doc.account.uid), diff: accountDiff(current, next)};
  }
  if (action === 'account_import' || action === 'account_clear') {
    if (proposalId !== undefined && (typeof proposalId !== 'string' || !/^[a-f0-9-]{36}$/u.test(proposalId))) fail('invalid_proposal');
    if (action === 'account_import' && ((proposalId === undefined) === (importFile === undefined))) fail('invalid_input');
    if (requestKey !== undefined && (typeof requestKey !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/u.test(requestKey))) fail('invalid_input');
    const hash = requestKey ? digest([action, proposalId, importFile, revealUid ?? false]) : null;
    return store.transaction(() => {
      const previous = requestKey && store.previous(owner, requestKey, hash);
      if (previous) return previous;
      let receipt;
      if (proposalId !== undefined) {
        receipt = store.commit(owner, action, proposalId, scope, action === 'account_clear' ? cleared : imported);
      } else if (action === 'account_clear') {
        receipt = proposal(store, owner, action, requireArchive(store, owner), null, scope);
      } else {
        const next = readAccountFile(config.importRoot, importFile), current = store.get(owner);
        if (current && current.doc.account.uid !== next.doc.account.uid) receipt = proposal(store, owner, action, current, next, scope);
        else {
          receipt = imported(current, next);
          store.replace(owner, next);
        }
      }
      if (requestKey) store.remember(owner, requestKey, hash, receipt);
      return receipt;
    });
  }
  const record = requireArchive(store, owner);
  if (action === 'account_summary') return accountSummary(record, revealUid);
  if (action === 'account_export') return exportArchive(config.exportRoot, record, clock);
  if (typeof section !== 'string' || section.length > 128 || !section.trim()) fail('invalid_input');
  const sections = sectionMap(record.doc);
  if (!sections.has(section)) fail('account_section_unobserved');
  const stored = sections.get(section);
  const data = section === 'account' && revealUid ? stored : redactUid(stored, record.doc.account.uid);
  // Bind to the archive revision so paging detects any replacement, even an identical import.
  return service.select(data, selection, digest(record.revision), [action, owner, section, revealUid ?? false], {section, observed: sectionObserved(record.doc, section)});
}
