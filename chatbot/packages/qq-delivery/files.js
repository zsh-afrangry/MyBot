// Authorized private PDF ingress/egress and owner workspace file staging. Contracts: docs/22, docs/32, docs/38.
import {createHash} from 'node:crypto';
import {chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync, writeSync, unlinkSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Documents, documentRoot, MAX_PDF_BYTES, inspectPdf} from '../documents/index.js';
import {ensureWorkspaceSubdir, isRedlineFilename, resolveSafeUserPath} from '../host-paths/index.js';
import {account} from './config.js';
import {onebot, sendSegments} from './transport.js';
import {Ledger} from './ledger.js';
import {subjectDeliveryPrefix} from './image-feedback.js';
import {MAX_IMAGE_BYTES} from './image.js';
import {createTraceSink} from '../observability/index.js';
import {isIP} from 'node:net';
import https from 'node:https';
import {Readable} from 'node:stream';
import {activeSubject, targetSubject} from '../access-control/index.js';

// Deprecated compatibility export; workspace staging is authorized independently of filename extension.
export const OWNER_WORKSPACE_FILE_TYPES = Object.freeze(['xlsx', 'csv', 'tsv', 'docx', 'txt', 'md', 'json']);
export const MAX_WORKSPACE_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_PRIVATE_FILE_BYTES = 50 * 1024 * 1024;
export const PRIVATE_FILE_KINDS = Object.freeze({
  audio: Object.freeze({
    exts: Object.freeze(['.mp3', '.wav', '.ogg', '.m4a']),
    mimes: Object.freeze(['audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/mp4', 'audio/x-m4a']),
  }),
  video: Object.freeze({
    exts: Object.freeze(['.mp4']),
    mimes: Object.freeze(['video/mp4']),
  }),
  document: Object.freeze({
    exts: Object.freeze(['.json', '.pdf', '.txt', '.md', '.csv', '.tsv', '.xlsx', '.docx']),
    mimes: Object.freeze([
      'application/json',
      'application/pdf',
      'text/plain',
      'text/markdown',
      'text/csv',
      'text/tab-separated-values',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ]),
  }),
});
const privateFileDeliveryPrefix = 'file:';

export function traceFile(cfg, event) {
  try { createTraceSink(documentRoot(cfg) + '/events.jsonl').emit({source: 'papers', ...event}); } catch {}
}

function traceWorkspaceFile(a, event) {
  try { createTraceSink(path.join(a.stateDir, 'trace-events.jsonl')).emit({source: 'trace-events', ...event}); } catch {}
}

const receiveError = (code, message) => Object.assign(Error(message), {code});
const bufferSha256 = buf => createHash('sha256').update(buf).digest('hex');

function shanghaiDayString(now = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Shanghai'}).format(new Date(now));
}

function sanitizeWorkspaceFilename(rawName, fileType) {
  const base = String(rawName ?? '')
    .replaceAll('\\', '/')
    .split('/')
    .at(-1)
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, '_')
    .trim();
  const suffix = fileType && fileType !== 'unknown' ? '.' + fileType : '';
  const rawStem = suffix && base.toLowerCase().endsWith(suffix) ? base.slice(0, -suffix.length) : base;
  let stem = rawStem.replace(/^\.+/u, '_').replaceAll('/', '_').trim();
  if (!stem) stem = 'file';
  stem = Array.from(stem).slice(0, 120).join('');
  let candidate = `${stem}${suffix}`;
  if (isRedlineFilename(candidate)) {
    candidate = `file_${candidate}`;
  }
  return candidate;
}

// CDN download addresses are data from the authenticated OneBot result, not arbitrary user URLs.
export function qqFileUrl(value) {
  const u = new URL(value);
  const hosts = ['multimedia.nt.qq.com', 'multimedia.nt.qq.com.cn', 'gzc-download.ftn.qq.com', 'sz-download.ftn.qq.com', 'sh-download.ftn.qq.com', 'c2c-download.ftn.qq.com'];
  const ip = isIP(u.hostname) === 4 ? u.hostname.split('.').map(Number) : null;
  const publicNT = ip && u.pathname.startsWith('/asn.com/') && !(
    [0,10,127].includes(ip[0]) || ip[0] >= 224 ||
    (ip[0] === 100 && ip[1] >= 64 && ip[1] <= 127) ||
    (ip[0] === 169 && ip[1] === 254) || (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) ||
    (ip[0] === 192 && [0,2,168].includes(ip[1])) ||
    (ip[0] === 198 && ([18,19].includes(ip[1]) || (ip[1] === 51 && ip[2] === 100))) ||
    (ip[0] === 203 && ip[1] === 0 && ip[2] === 113));
  if (!['http:', 'https:'].includes(u.protocol) || !(hosts.includes(u.hostname) || publicNT) || u.port || u.username || u.password || u.hash) throw Error('Unsupported QQ file download source');
  // QQ may return HTTP download links; upgrade before fetching, never downgrade TLS.
  u.protocol = 'https:'; return u.href;
}
async function fetchQqFile(url, options) {
  const u = new URL(url);
  if (!isIP(u.hostname)) return fetch(url, options);
  // NT file URLs can name a public CDN IP. Keep that routing IP but verify the fixed QQ TLS name.
  // Replacing the URL host breaks its signed route; accepting an IP certificate without verification
  // or falling back to plaintext would weaken the file boundary.
  return new Promise((resolve, reject) => {
    const req = https.get(u, {servername:'multimedia.nt.qq.com.cn',rejectUnauthorized:true,signal:options.signal}, res => {
      const headers = Object.fromEntries(Object.entries(res.headers).filter(([,v]) => v != null).map(([k,v]) => [k,String(v)]));
      resolve(new Response(Readable.toWeb(res), {status:res.statusCode, headers}));
    });
    req.once('error', reject);
  });
}
async function downloadPrivateQqFile(a, segment, {
  subjectId,
  signal,
  apiCall = onebot,
  fetcher = fetchQqFile,
  maxBytes,
  sizeErrorCode,
  downloadErrorCode,
}) {
  const data = segment.data ?? segment;
  const filename = String(data.name ?? data.file_name ?? data.file ?? '');
  if (/[\x00-\x1f]/.test(filename)) throw receiveError('invalid_file_metadata', 'Invalid QQ file name');
  if (Number(data.size ?? data.file_size) > maxBytes) throw receiveError(sizeErrorCode, 'File exceeds size limit');
  const fileId = String(data.file_id ?? data.id ?? data.file ?? '');
  if (!fileId || fileId.length > 512 || /[\x00-\x1f]/.test(fileId)) throw receiveError('missing_qq_file_id', 'Missing QQ file ID');
  let size = 0; const chunks = [];
  try {
    const r = await apiCall(a, 'get_private_file_url', {user_id: Number(subjectId), file_id: fileId, file_hash: String(data.file_hash ?? '')}, signal);
    const url = qqFileUrl(r?.url);
    const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000);
    const response = await fetcher(url, {redirect: 'manual', signal: stop});
    if (response.status !== 200) throw receiveError(downloadErrorCode, 'QQ file download failed');
    if (Number(response.headers.get('content-length')) > maxBytes) throw receiveError(sizeErrorCode, 'File exceeds size limit');
    for await (const part of response.body) {
      size += part.length;
      if (size > maxBytes) throw receiveError(sizeErrorCode, 'File exceeds size limit');
      chunks.push(Buffer.from(part));
    }
  } catch (error) {
    signal?.throwIfAborted();
    // Do not expose signed URLs, platform errors or response bodies in the model-facing result.
    if (error?.code === sizeErrorCode) throw error;
    throw receiveError(downloadErrorCode, 'QQ file download failed');
  }
  return {filename, fileId, bytes: Buffer.concat(chunks)};
}

async function workspaceDownloadUrl(a, segment, {subjectId, signal, apiCall, video}) {
  const data = segment.data ?? segment;
  const explicitId = String(data.file_id ?? data.id ?? '');
  if (video && !explicitId && data.url) {
    try { return qqFileUrl(data.url); }
    catch { throw receiveError('file_download_failed', 'QQ video URL is not an approved QQ CDN URL'); }
  }
  const id = explicitId || String(data.file ?? '');
  if (id) {
    try {
      const r = await apiCall(a, 'get_private_file_url', {user_id: Number(subjectId), file_id: id, file_hash: String(data.file_hash ?? '')}, signal);
      return qqFileUrl(r?.url);
    } catch {
      signal?.throwIfAborted();
      if (data.url) {
        try { return qqFileUrl(data.url); }
        catch { throw receiveError('file_download_failed', 'QQ file URL is not an approved QQ CDN URL'); }
      }
      throw receiveError('file_download_failed', 'QQ file download failed');
    }
  }
  if (video && data.url) {
    try { return qqFileUrl(data.url); }
    catch { throw receiveError('file_download_failed', 'QQ video URL is not an approved QQ CDN URL'); }
  }
  throw receiveError('missing_qq_file_id', 'Missing QQ file ID');
}

async function streamWorkspaceFile({a, segment, subjectId, signal, apiCall, fetcher, directory, safeName, maxBytes, sizeErrorCode, downloadErrorCode, video}) {
  const data = segment.data ?? segment;
  const url = await workspaceDownloadUrl(a, segment, {subjectId, signal, apiCall, video});
  const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000);
  let fd, tempPath, completed = false, size = 0;
  const hash = createHash('sha256');
  try {
    const response = await fetcher(url, {redirect: 'manual', signal: stop});
    if (response.status !== 200 || !response.body) throw receiveError(downloadErrorCode, 'QQ file download failed');
    if (Number(response.headers.get('content-length')) > maxBytes) throw receiveError(sizeErrorCode, 'File exceeds size limit');
    tempPath = path.join(directory, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fd = openSync(tempPath, 'wx', 0o600);
    for await (const part of response.body) {
      signal?.throwIfAborted();
      const chunk = Buffer.from(part);
      size += chunk.length;
      if (size > maxBytes) throw receiveError(sizeErrorCode, 'File exceeds size limit');
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) offset += writeSync(fd, chunk, offset, chunk.length - offset);
    }
    closeSync(fd); fd = undefined;
    completed = true;
    return {tempPath, sizeBytes: size, sha256: hash.digest('hex'), fileId: String(data.file_id ?? data.id ?? '')};
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.code === sizeErrorCode) throw error;
    throw receiveError(downloadErrorCode, 'QQ file download failed');
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
    if (!completed && tempPath && existsSync(tempPath)) try { unlinkSync(tempPath); } catch {}
  }
}

export async function stagePdf(segment, cfg, {subjectId, signal, apiCall = onebot, fetcher = fetchQqFile, inspect} = {}) {
  const a = account(cfg), data = segment.data ?? segment;
  subjectId ??= a.ownerId;
  activeSubject(cfg, subjectId, 'papers.import');
  const rawName = String(data.name ?? data.file_name ?? data.file ?? '');
  if (!/\.pdf$/i.test(rawName)) throw receiveError('unsupported_file_type', 'Only PDF uploads are accepted');
  const {filename, fileId, bytes} = await downloadPrivateQqFile(a, segment, {
    subjectId,
    signal,
    apiCall,
    fetcher,
    maxBytes: MAX_PDF_BYTES,
    sizeErrorCode: 'pdf_size_limit_exceeded',
    downloadErrorCode: 'pdf_download_failed',
  });
  activeSubject(cfg, subjectId, 'papers.import');
  return new Documents(documentRoot(cfg,subjectId)).add(bytes, {filename, source: {type: 'qq', fileId}}, {signal,
    inspect: async (...args) => {
      try {
        const details = await (inspect ?? inspectPdf)(...args);
        if (!Number.isInteger(details.pages) || details.pages < 1 || details.pages > 500 || details.encrypted) throw Error('Invalid PDF');
        return details;
      } catch {
        signal?.throwIfAborted();
        throw receiveError('pdf_validation_failed', 'QQ PDF validation failed');
      }
    },
  });
}

export async function stageAttachment(segment, cfg, {
  subjectId,
  signal,
  apiCall = onebot,
  fetcher = fetchQqFile,
  inspect,
  messageId,
  sessionKey,
  now = Date.now,
} = {}) {
  const a = account(cfg), data = segment.data ?? segment;
  subjectId ??= a.ownerId;
  const video = segment.type === 'video';
  let rawName = String(data.name ?? data.file_name ?? data.file ?? '');
  if (video && (!rawName || !/\.[a-z0-9]{1,16}$/iu.test(path.basename(rawName.replaceAll('\\', '/'))))) rawName = 'video.mp4';
  const fileType = /\.([a-z0-9]{1,16})$/i.exec(rawName)?.[1].toLowerCase() ?? 'unknown';
  if (fileType === 'pdf') {
    const doc = await stagePdf(segment, cfg, {subjectId, signal, apiCall, fetcher, inspect});
    return {...doc, kind: 'pdf'};
  }
  const subject = activeSubject(cfg, subjectId);
  if (subject.role !== 'owner' || subject.permissions['documents.read'] !== true) {
    throw receiveError('unsupported_file_type', 'Workspace file staging requires owner documents.read');
  }
  const hostControlEntry = cfg.plugins?.entries?.['kurumi-host-control'];
  if (!hostControlEntry || hostControlEntry.enabled !== true || !hostControlEntry.config?.hostPaths?.defaultWorkspace) {
    throw receiveError('unsupported_file_type', 'Workspace file staging is not enabled');
  }
  const base = path.basename(rawName.replaceAll('\\', '/')).normalize('NFC');
  const normalEnvExtension = base.toLowerCase() === '.env.csv';
  if (isRedlineFilename(base) && !normalEnvExtension) throw receiveError('unsupported_file_type', 'Redline filename is not allowed');
  if (Number(data.size ?? data.file_size) > MAX_WORKSPACE_FILE_BYTES) throw receiveError('file_size_limit_exceeded', 'File exceeds size limit');

  const dayDir = shanghaiDayString(now());
  const {cfg: filesCfg, redlineList, directory} = ensureWorkspaceSubdir(hostControlEntry.config.hostPaths, ['qq-inbox', dayDir]);
  const safeName = sanitizeWorkspaceFilename(rawName, fileType);
  const streamed = await streamWorkspaceFile({a, segment, subjectId, signal, apiCall, fetcher, directory, safeName,
    maxBytes: MAX_WORKSPACE_FILE_BYTES, sizeErrorCode: 'file_size_limit_exceeded', downloadErrorCode: 'file_download_failed', video});
  const {tempPath, sizeBytes, sha256: fileHash} = streamed;
  let canonicalTarget;
  try {
    activeSubject(cfg, subjectId, 'documents.read');
    const targetPath = path.join(directory, `${fileHash.slice(0, 12)}_${safeName}`);
    const safeTarget = resolveSafeUserPath(targetPath, filesCfg, redlineList, {forWrite: true, allowRootItself: false});
    canonicalTarget = safeTarget.canonicalPath;
    if (safeTarget.exists) {
      const existing = fileSha256(safeTarget.canonicalPath);
      if (existing === fileHash) unlinkSync(tempPath);
      else { renameSync(tempPath, safeTarget.canonicalPath); chmodSync(safeTarget.canonicalPath, 0o600); }
    } else { renameSync(tempPath, safeTarget.canonicalPath); chmodSync(safeTarget.canonicalPath, 0o600); }
  } catch (error) { try { unlinkSync(tempPath); } catch {} throw error; }

  traceWorkspaceFile(a, {
    kind: 'qq.workspace_file_receive',
    correlation: {
      ...(messageId ? {qqMessageId: String(messageId)} : {}),
      ...(sessionKey ? {sessionKey: String(sessionKey)} : {}),
    },
    data: {
      fileType,
      sizeBytes,
      sha256: fileHash,
      status: 'staged_to_workspace',
    },
  });

  return {
    kind: 'workspace_file',
    path: canonicalTarget,
    sha256: fileHash,
    sizeBytes,
  };
}
stageAttachment.supportsWorkspaceFiles = true;

function workspaceImageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('latin1', 0, 6))) return 'image/gif';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.subarray(0, 2).equals(Buffer.from('BM'))) return 'image/bmp';
  if (bytes.length < 16 || bytes.toString('latin1', 4, 8) !== 'ftyp') return null;
  const boxSize = bytes.readUInt32BE(0);
  if (boxSize < 16 || boxSize > bytes.length || boxSize % 4 !== 0) return null;
  const brands = [bytes.toString('latin1', 8, 12)];
  for (let offset = 16; offset < boxSize; offset += 4) brands.push(bytes.toString('latin1', offset, offset + 4));
  if (brands.some(brand => ['avif', 'avis'].includes(brand))) return 'image/avif';
  if (brands.some(brand => ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'].includes(brand))) return 'image/heic';
  if (brands.some(brand => ['mif1', 'msf1'].includes(brand))) return 'image/heif';
  return null;
}

export function stageWorkspaceImage(sourcePath, cfg, {
  subjectId,
  contentType,
  originalName,
  messageId,
  sessionKey,
  now = Date.now,
} = {}) {
  const subject = activeSubject(cfg, subjectId);
  if (subject.role !== 'owner') throw receiveError('capability_not_allowed', 'Workspace image staging requires owner');
  const hostControlEntry = cfg.plugins?.entries?.['kurumi-host-control'];
  if (hostControlEntry?.enabled !== true || !hostControlEntry.config?.hostPaths?.defaultWorkspace) return null;

  const source = lstatSync(sourcePath, {throwIfNoEntry: false});
  if (!source?.isFile()) throw receiveError('invalid_image_media', 'Image source must be a regular file');
  if (source.size > MAX_IMAGE_BYTES) throw receiveError('image_size_limit_exceeded', 'Image exceeds 8 MiB limit');
  const bytes = readFileSync(sourcePath);
  if (bytes.length > MAX_IMAGE_BYTES) throw receiveError('image_size_limit_exceeded', 'Image exceeds 8 MiB limit');
  // The detected bytes determine both MIME and suffix; QQ labels cannot make a payload an image.
  contentType = workspaceImageType(bytes);
  if (!contentType) throw receiveError('invalid_image_media', 'Unsupported image bytes');
  const ext = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
    'image/bmp': 'bmp', 'image/avif': 'avif', 'image/heic': 'avif', 'image/heif': 'avif'}[contentType];
  const safeName = sanitizeWorkspaceFilename(originalName || path.basename(sourcePath), ext);
  const {cfg: filesCfg, redlineList, directory} = ensureWorkspaceSubdir(hostControlEntry.config.hostPaths, ['qq-inbox', shanghaiDayString(now())]);
  const sha256 = bufferSha256(bytes);
  const targetPath = path.join(directory, `${sha256.slice(0, 12)}_${safeName}`);
  const safeTarget = resolveSafeUserPath(targetPath, filesCfg, redlineList, {forWrite: true, allowRootItself: false});
  if (!safeTarget.exists || bufferSha256(readFileSync(safeTarget.canonicalPath)) !== sha256) {
    const tmp = path.join(directory, `.tmp-${process.pid}-${Date.now()}-${safeName}`);
    writeFileSync(tmp, bytes, {mode: 0o600, flag: 'wx'});
    renameSync(tmp, safeTarget.canonicalPath);
  }
  chmodSync(safeTarget.canonicalPath, 0o600);
  traceWorkspaceFile(account(cfg), {
    kind: 'qq.workspace_image_receive',
    correlation: {
      ...(messageId ? {qqMessageId: String(messageId)} : {}),
      ...(sessionKey ? {sessionKey: String(sessionKey)} : {}),
    },
    data: {contentType, sizeBytes: bytes.length, sha256, status: 'staged_to_workspace'},
  });
  return {kind: 'workspace_image', path: safeTarget.canonicalPath, sha256, sizeBytes: bytes.length, contentType};
}

const filePrefix = (account, peer) => peer === account.ownerId ? 'pdf:' : 'pdf:subject:' + peer + ':';

function fileAttempt(row, prefix, documentId) {
  let data;
  try { data = JSON.parse(row.message_id); } catch {}
  if (data?.documentId && data.documentId !== documentId) return undefined;
  const job = /^(job_[a-f0-9]{24}):(dual|mono)$/u.exec(row.id.slice(prefix.length));
  const accepted = row.status === 'sent' && data?.documentId === documentId &&
    data.channel === 'kurumi-qq' && data.status === 'platform_accepted';
  const platformStatus = accepted ? 'accepted' : row.status === 'failed' ? 'rejected' : 'unknown';
  return {
    platformStatus, attemptedAt: new Date(row.at).toISOString(),
    source: job ? 'translation_job' : 'file_upload',
    ...(job && {jobId: job[1], kind: job[2]}),
    ...(accepted && data.fileId != null && {fileId: data.fileId}),
  };
}

/** Read existing upload receipts for one authorized artifact, including explicitly requested resends. */
export function readDocumentDeliveries({cfg, to, documentId, key}) {
  const a = account(cfg), peer = targetSubject(to, cfg, 'papers.read').qq;
  const prefix = filePrefix(a, peer);
  const file = path.join(a.stateDir, 'channel.sqlite');
  if (!existsSync(file)) return {attempts: [], truncated: false};
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    // File rows store a JSON reference in the receipt field. Legacy sent rows already
    // contain the ID. Pre-upgrade unresolved automatic rows can be joined by the job key.
    const rows = db.prepare(`
      SELECT id, status, message_id, at FROM outbound
      WHERE id GLOB ? AND id NOT GLOB ?
        AND CASE WHEN json_valid(message_id) THEN json_extract(message_id, '$.documentId') END = ?
      ORDER BY at DESC, rowid DESC LIMIT 11
    `).all(prefix + '*', peer === a.ownerId ? 'pdf:subject:*' : '', documentId);
    const row = key && db.prepare('SELECT id, status, message_id, at FROM outbound WHERE id = ?').get(prefix + key);
    return {
      attempts: rows.slice(0, 10).map(item => fileAttempt(item, prefix, documentId)),
      truncated: rows.length > 10,
      automatic: row ? fileAttempt(row, prefix, documentId) : undefined,
    };
  } finally { db.close(); }
}

export async function sendDocument({cfg, to, documentId, key, signal, apiCall = onebot}) {
  const a = account(cfg),target=targetSubject(to,cfg,'qq.file.reply').qq; signal?.throwIfAborted();
  const doc = new Documents(documentRoot(cfg,target)).get(documentId);
  if (!key || typeof key !== 'string') throw Error('Stable file delivery key required');
  const ledger = new Ledger(a.stateDir);
  try {
    const deliveryKey = filePrefix(a, target) + key;
    const prior = ledger.reserve(deliveryKey, a.sendLimit, a.dailySendLimit ?? 120, undefined, JSON.stringify({documentId}));
    if (prior) {
      const receipt = JSON.parse(prior.message_id);
      if (receipt?.documentId && receipt.documentId !== documentId) throw Error('File delivery key reused with a different PDF');
      if (prior.status === 'sent' && receipt?.documentId === documentId) return {...receipt, duplicate: true};
      throw Error('Previous PDF delivery unresolved/failed; manual reconciliation required');
    }
    try {
      signal?.throwIfAborted();
      targetSubject(to,cfg,'qq.file.reply');
      const r = await apiCall(a, 'upload_private_file', {user_id: Number(target), file: doc.path, name: doc.filename}, signal, {timeoutMs:120000});
      // OneBot upload success often returns null, without a QQ message ID. Do not invent one.
      const receipt = {channel: 'kurumi-qq', status: 'platform_accepted', documentId, fileId: r?.file_id ?? null};
      ledger.sent(deliveryKey, JSON.stringify(receipt));
      traceFile(cfg, {kind: 'paper.qq_upload', data: receipt}); return receipt;
    } catch (e) {
      if (e.rejected) ledger.failed(deliveryKey);
      traceFile(cfg, {kind: 'paper.qq_upload', data: {documentId, status: e.rejected ? 'rejected' : 'unknown'}});
      throw e;
    }
  } finally { ledger.close(); }
}

function fileSha256(filePath) {
  const hash = createHash('sha256');
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead;
    while ((bytesRead = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

export function resolveControlledFile(filePath, allowedRoots, maxBytes = MAX_PRIVATE_FILE_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    throw Object.assign(Error('Invalid controlled file path'), {code: 'invalid_file_path'});
  }
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    throw Object.assign(Error('Allowed file roots required'), {code: 'missing_allowed_roots'});
  }
  const roots = [];
  for (const root of allowedRoots) {
    if (typeof root !== 'string' || !root.trim() || root.includes('\0')) {
      throw Object.assign(Error('Invalid allowed file root'), {code: 'invalid_allowed_root'});
    }
    if (!existsSync(root)) continue;
    const resolvedRoot = realpathSync(root);
    if (statSync(resolvedRoot).isDirectory()) roots.push(resolvedRoot);
  }
  if (!roots.length) {
    throw Object.assign(Error('No existing allowed file root'), {code: 'file_outside_allowed_roots'});
  }
  let canonicalPath;
  try {
    canonicalPath = realpathSync(filePath);
  } catch {
    throw Object.assign(Error('Controlled file not found'), {code: 'file_not_found'});
  }
  const inside = roots.some(root => canonicalPath.startsWith(root + path.sep));
  if (!inside) {
    throw Object.assign(Error('File outside allowed roots'), {code: 'file_outside_allowed_roots'});
  }
  const stat = statSync(canonicalPath);
  if (!stat.isFile()) {
    throw Object.assign(Error('Controlled path is not a regular file'), {code: 'invalid_file_path'});
  }
  if (stat.size <= 0) {
    throw Object.assign(Error('Controlled file is empty'), {code: 'empty_file'});
  }
  if (stat.size > maxBytes) {
    throw Object.assign(Error(`File exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`), {code: 'file_size_limit_exceeded'});
  }
  return {canonicalPath, sizeBytes: stat.size, sha256: fileSha256(canonicalPath)};
}

function sanitizeUploadFileName(fileName, allowedExts) {
  if (typeof fileName !== 'string' || !fileName.trim() || /[\x00-\x1f]/.test(fileName)) {
    throw Object.assign(Error('Invalid QQ upload file name'), {code: 'invalid_file_name'});
  }
  const base = fileName.replaceAll('\\', '/').split('/').at(-1).normalize('NFC').trim();
  const ext = path.extname(base).toLowerCase();
  if (!ext || !allowedExts.includes(ext)) {
    throw Object.assign(Error(`Unsupported upload file extension: ${ext || '(none)'}`), {code: 'unsupported_file_type'});
  }
  const stem = base.slice(0, -ext.length).replace(/^\.+/u, '_').trim() || 'file';
  const safeStem = Array.from(stem).slice(0, 160).join('');
  return `${safeStem}${ext}`;
}

function sanitizeWorkspaceUploadName(fileName) {
  if (typeof fileName !== 'string' || !fileName.trim() || fileName.length > 160
    || /[\x00-\x1f\x7f-\x9f/\\]/u.test(fileName)) throw Object.assign(Error('Invalid QQ upload file name'), {code: 'invalid_file_name'});
  const safe = fileName.normalize('NFC').trim();
  if (!safe || isRedlineFilename(safe)) throw Object.assign(Error('Redline filename is not allowed'), {code: 'files_redline_denied'});
  return safe;
}

export async function sendFile({
  cfg,
  to,
  filePath,
  fileName,
  contentType,
  kind,
  text = '',
  key,
  signal,
  dailyLimit = 20,
  assertDirectAdapterHandoff,
  allowedRoots,
  redlineChecker,
  apiCall = onebot,
}) {
  signal?.throwIfAborted();
  if (typeof key !== 'string' || !key || key.length > 512) {
    throw Object.assign(Error('Stable file delivery key required'), {code: 'invalid_delivery_key'});
  }
  const workspace = kind === 'workspace';
  const spec = Object.hasOwn(PRIVATE_FILE_KINDS, kind) ? PRIVATE_FILE_KINDS[kind] : null;
  if (!spec && !workspace) {
    throw Object.assign(Error(`Unsupported QQ file kind: ${String(kind)}`), {code: 'unsupported_file_kind'});
  }
  if (!workspace && (typeof contentType !== 'string' || !spec.mimes.includes(contentType))) {
    throw Object.assign(Error(`Unsupported contentType for ${kind}: ${String(contentType)}`), {code: 'unsupported_content_type'});
  }
  if (typeof text !== 'string' || text.length > 500) {
    throw Object.assign(Error('Invalid QQ file caption'), {code: 'invalid_file_caption'});
  }
  const safeName = workspace ? sanitizeWorkspaceUploadName(fileName) : sanitizeUploadFileName(fileName, spec.exts);
  const {canonicalPath, sizeBytes, sha256} = resolveControlledFile(filePath, allowedRoots, MAX_PRIVATE_FILE_BYTES);
  if (workspace) {
    const realRoots = allowedRoots.filter(root => existsSync(root)).map(root => realpathSync(root)).filter(root => canonicalPath.startsWith(root + path.sep));
    if (!realRoots.length || canonicalPath.slice(realRoots.sort((a,b) => b.length-a.length)[0].length + 1).split(path.sep).some(isRedlineFilename)) {
      throw Object.assign(Error('Redline path is not allowed'), {code: 'files_redline_denied'});
    }
    redlineChecker?.(canonicalPath);
    contentType ??= 'application/octet-stream';
    if (typeof contentType !== 'string' || !contentType || /[\x00-\x1f]/u.test(contentType)) throw Object.assign(Error('Invalid contentType'), {code: 'unsupported_content_type'});
  }
  const a = account(cfg);
  const target = targetSubject(to, cfg, 'qq.file.reply').qq;
  const subjectPrefix = subjectDeliveryPrefix(target, a.ownerId);
  const deliveryKey = subjectPrefix + privateFileDeliveryPrefix + key;
  const quotaPrefix = subjectPrefix + privateFileDeliveryPrefix;

  let receipt;
  let replayed = false;
  const ledger = new Ledger(a.stateDir);
  try {
    const prior = ledger.reserve(
      deliveryKey,
      a.sendLimit,
      a.dailySendLimit ?? 120,
      {prefix: quotaPrefix, limit: dailyLimit},
      JSON.stringify({sha256, kind, fileName: safeName, sizeBytes}),
    );
    if (prior) {
      let parsed;
      try { parsed = JSON.parse(prior.message_id); } catch {}
      if (parsed?.sha256 && parsed.sha256 !== sha256) {
        throw Object.assign(Error('File delivery key reused with a different file'), {code: 'delivery_key_conflict'});
      }
      if (prior.status === 'sent' && parsed?.sha256 === sha256) {
        receipt = parsed;
        replayed = true;
      } else {
        throw Object.assign(Error('Previous QQ file delivery unresolved/failed; manual reconciliation required'), {code: 'qq_receipt_unresolved'});
      }
    } else {
      try {
        signal?.throwIfAborted();
        assertDirectAdapterHandoff?.();
        targetSubject(to, cfg, 'qq.file.reply');
        const r = await apiCall(
          a,
          'upload_private_file',
          {user_id: Number(target), file: canonicalPath, name: safeName},
          signal,
          {timeoutMs: 180000},
        );
        receipt = {
          channel: 'kurumi-qq',
          status: 'platform_accepted',
          kind,
          fileName: safeName,
          sizeBytes,
          sha256,
          fileId: r?.file_id ?? null,
        };
        ledger.sent(deliveryKey, JSON.stringify(receipt));
      } catch (e) {
        if (e.rejected) ledger.failed(deliveryKey);
        throw e;
      }
    }
  } finally {
    ledger.close();
  }

  let messageId;
  if (text) {
    const textResult = await sendSegments(
      cfg,
      to,
      [{type: 'text', data: {text}}],
      `${privateFileDeliveryPrefix}${key}:text`,
      {signal, assertDirectAdapterHandoff, reportReplay: true},
    );
    messageId = textResult.messageId;
    if (!textResult.replayed) replayed = false;
  }

  return {
    channel: 'kurumi-qq',
    ...(messageId ? {messageId} : {}),
    fileId: receipt.fileId ?? null,
    ...(replayed ? {replayed: true} : {}),
  };
}
