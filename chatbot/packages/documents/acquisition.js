// Public HTTPS PDF bytes only. Every hop validates the URL; the SDK selects
// pinned DNS or an explicitly trusted environment proxy.
import fs from 'node:fs';
import path from 'node:path';
import {isIP} from 'node:net';
import {fetchWithSsrFGuard} from 'openclaw/plugin-sdk/ssrf-runtime';
import {validateHostPathsConfig, buildRedlineSet, resolveSafeUserPath} from '../host-paths/index.js';
import {MAX_PDF_BYTES, sha256} from './index.js';

const fail = code => {throw Object.assign(Error(code), {code});};
export const PUBLIC_PDF_FETCH_MODES = Object.freeze(['strict', 'trusted_env_proxy']);
export function publicPdfUrl(input) {
  if (typeof input !== 'string' || input.length > 2000) fail('invalid_public_pdf_url');
  let url;
  try {url = new URL(input);} catch {fail('invalid_public_pdf_url');}
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || !url.hostname.includes('.')
      || isIP(url.hostname.replace(/^\[|\]$/g, '')) || /(?:^|\.)(?:localhost|local|internal|home|test|invalid)$/iu.test(url.hostname)
      || input.length > 2000) fail('invalid_public_pdf_url');
  if (url.hostname === 'arxiv.org' || url.hostname === 'export.arxiv.org') {
    const match = /^\/abs\/(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[a-z-]+)?\/\d{7}(?:v\d+)?)\/?$/iu.exec(url.pathname);
    if (match) return `https://arxiv.org/pdf/${match[1]}`;
  }
  return url.href;
}
export async function importPublicPdf(documents, url, {signal, verify = () => {}, guard = fetchWithSsrFGuard, fetchMode = 'strict'} = {}) {
  if (typeof fetchMode !== 'string' || !PUBLIC_PDF_FETCH_MODES.includes(fetchMode)) fail('invalid_public_pdf_fetch_mode');
  signal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(45000)]);
  const original = publicPdfUrl(url);
  signal.throwIfAborted(); verify();
  // The SDK owns redirect handling even for init.redirect=manual. Its resolver
  // runs before DNS/dispatch on every hop; validate the URL without overriding
  // its transport or cross-origin header stripping. Return undefined so the
  // resolver does not disable the trusted environment proxy.
  const result = await guard({url: original, init: {method: 'GET', headers: {Accept: 'application/pdf'}},
    requireHttps: true, maxRedirects: 3, timeoutMs: 45000, signal, mode: fetchMode, beforeRequest: verify,
    resolveDispatcherPolicy: next => {publicPdfUrl(next.href);}, auditContext: 'kurumi-pdf-public-source'});
  try {
    const {response} = result;
    if (response.status !== 200) fail('pdf_source_unavailable');
    if (Number(response.headers.get('content-length')) > MAX_PDF_BYTES) fail('pdf_size_limit_exceeded');
    const chunks = []; let bytes = 0;
    for await (const chunk of response.body ?? []) {
      signal.throwIfAborted(); verify(); bytes += chunk.length;
      if (bytes > MAX_PDF_BYTES) fail('pdf_size_limit_exceeded');
      chunks.push(Buffer.from(chunk));
    }
    const content = Buffer.concat(chunks);
    verify(); signal.throwIfAborted();
    // Signed query strings are not persisted as display metadata.
    const source = new URL(publicPdfUrl(result.finalUrl ?? original)); source.search = '';
    return await documents.add(content, {filename: path.basename(source.pathname) || 'download.pdf',
      source: {kind: 'public_pdf', url: source.href, requestHash: sha256(Buffer.from(original))}}, {signal, verify});
  } finally {await result.release();}
}

export async function importLocalPdf(documents, filename, {config, stateRoot, signal, verify = () => {}} = {}) {
  const entry = config?.plugins?.entries?.['kurumi-host-control'];
  if (entry?.enabled !== true || !entry.config?.hostPaths) fail('local_pdf_policy_unavailable');
  const cfg = validateHostPathsConfig(entry.config.hostPaths, {stateRoot});
  const redlines = buildRedlineSet(cfg, stateRoot);
  const checked = resolveSafeUserPath(filename, cfg, redlines, {allowRootItself: false});
  if (!checked.exists || !checked.lstat.isFile() || checked.lstat.isSymbolicLink() || !/\.pdf$/iu.test(checked.canonicalPath)) fail('invalid_local_pdf');
  verify(); signal?.throwIfAborted();
  const fd = fs.openSync(checked.canonicalPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    const info = fs.fstatSync(fd);
    // Revalidate the opened descriptor's destination, not just its prior path.
    const opened = fs.realpathSync('/proc/self/fd/' + fd);
    const current = resolveSafeUserPath(opened, cfg, redlines, {allowRootItself: false});
    if (current.canonicalPath !== checked.canonicalPath || !info.isFile() || info.nlink !== 1) fail('invalid_local_pdf');
    if (info.size > MAX_PDF_BYTES) fail('pdf_size_limit_exceeded');
    bytes = Buffer.alloc(info.size + 1);
    let count = 0, n;
    while (count < bytes.length && (n = fs.readSync(fd, bytes, count, bytes.length - count, count))) count += n;
    if (count !== info.size) fail('local_pdf_changed');
    bytes = bytes.subarray(0, count);
  } finally {fs.closeSync(fd);}
  verify(); signal?.throwIfAborted();
  return documents.add(bytes, {filename: path.basename(filename), source: {kind: 'local_pdf'}}, {signal, verify});
}
