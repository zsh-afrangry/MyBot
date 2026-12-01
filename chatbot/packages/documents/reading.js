// Bounded text-layer extraction. The parser sees one immutable PDF, not its
// catalog, credentials or host home. Page numbers are physical PDF positions.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {runSandbox} from '../sandbox/index.js';
import {atomicJson} from './index.js';

export const PDF_READING_VERSION = 2;
export const MAX_WINDOW_BYTES = 4 * 1024 * 1024;
export const MAX_TEXT_BYTES = 64 * 1024 * 1024;
const PAGE_WINDOW = 16;
const fail = code => {throw Object.assign(Error(code), {code});};
const integer = (value, fallback, low, high) => {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < low || n > high) fail('invalid_pdf_reading_range');
  return n;
};
function directory(root) {
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  if (fs.realpathSync(root) !== root || !fs.lstatSync(root).isDirectory()) fail('invalid_pdf_reading_cache');
  return root;
}
function regular(file, maxBytes = MAX_WINDOW_BYTES * 6 + 65536) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) fail('pdf_text_limit_exceeded');
    return fs.readFileSync(fd, 'utf8');
  } finally {fs.closeSync(fd);}
}

export class PdfReader {
  constructor(documents, {run = runSandbox} = {}) {this.documents = documents; this.run = run;}
  state(id) {
    const document = this.documents.get(id);
    const root = directory(path.join(this.documents.root, 'cache', 'reading-v' + PDF_READING_VERSION));
    const dir = directory(path.join(root, document.sha256));
    const file = path.join(dir, 'index.json');
    const state = fs.existsSync(file) ? JSON.parse(regular(file)) : {
      version: PDF_READING_VERSION, sha256: document.sha256, pages: document.pages, textBytes: 0,
      entries: Array.from({length: document.pages}, (_, index) => ({page: index + 1, status: 'pending'})),
    };
    if (state.version !== PDF_READING_VERSION || state.sha256 !== document.sha256 || state.pages !== document.pages
        || state.entries.length !== document.pages || state.entries.some((row, index) => row.page !== index + 1
          || !['pending', 'text', 'no_text', 'failed', 'limited'].includes(row.status))) fail('invalid_pdf_reading_cache');
    return {document, dir, file, state};
  }
  coverage(document, state) {
    const pages = status => state.entries.filter(row => row.status === status).map(row => row.page);
    const pendingPages = pages('pending'), failedPages = pages('failed'), limitedPages = pages('limited');
    return {documentId: document.id, filename: document.filename, sha256: document.sha256,
      pageNumbering: 'physical_1_based', totalPages: state.pages, processedPages: state.pages - pendingPages.length,
      textPages: pages('text'), noTextPages: pages('no_text'), failedPages, limitedPages, pendingPages,
      extractionComplete: pendingPages.length === 0, textCoverageComplete: !pendingPages.length && !failedPages.length && !limitedPages.length,
      nextPage: pendingPages[0] ?? null, textBytes: state.textBytes,
      note: '仅PDF文字层；noTextPages不代表空白页面，可能是扫描/图片；未做OCR。'};
  }
  status(id) {const {document, state} = this.state(id); return this.coverage(document, state);}
  async extract(id, {maxPages, signal, verify = () => {}} = {}) {
    const count = integer(maxPages, 128, 1, 500);
    const {dir} = this.state(id);
    const lockFile = path.join(dir, 'extract-lock.sqlite');
    if (fs.existsSync(lockFile) && (!fs.lstatSync(lockFile).isFile() || fs.lstatSync(lockFile).isSymbolicLink())) fail('invalid_pdf_reading_cache');
    // Kernel-owned SQLite locks release on process death. Never leave an O_EXCL
    // lock that needs an operator to delete it after a parser/host restart.
    const lock = new DatabaseSync(lockFile);
    fs.chmodSync(lockFile, 0o600);
    try {lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');}
    catch (error) {lock.close(); if (/locked|busy/iu.test(error.message)) fail('pdf_extraction_busy'); throw error;}
    try {
      // Reload after acquiring the lock: another process may have just committed
      // a window between our initial lookup and lock acquisition.
      const {document, file, state} = this.state(id);
      let processed = 0;
      while (processed < count) {
        signal?.throwIfAborted(); verify();
        const first = state.entries.findIndex(row => row.status === 'pending');
        if (first < 0) break;
        const window = [];
        for (let i = first; i < Math.min(first + PAGE_WINDOW, state.pages) && window.length < count - processed; i++) {
          if (state.entries[i].status !== 'pending') break;
          window.push(i + 1);
        }
        const work = fs.mkdtempSync(path.join(this.documents.root, 'work', 'read-'));
        let output, code;
        try {
          fs.writeFileSync(path.join(work, 'source.pdf'), document.content, {mode: 0o400, flag: 'wx'});
          const result = await this.run({root: work}, ['/usr/bin/prlimit', '--as=1073741824', '--cpu=20',
            // Default reading order keeps columns contiguous; -layout interleaves
            // the two columns of scholarly PDFs and breaks source quotations.
            '--fsize=' + MAX_WINDOW_BYTES, '--nofile=64', '--', '/usr/bin/pdftotext', '-enc', 'UTF-8',
            '-f', String(window[0]), '-l', String(window.at(-1)), '/workspace/source.pdf', '/workspace/text.txt'],
          {signal, timeoutMs: 30000});
          signal?.throwIfAborted(); verify();
          if (result.signal === 'SIGXFSZ') code = 'pdf_text_limit_exceeded';
          else if (result.code !== 0 || result.timedOut || result.truncated) code = 'pdf_extraction_failed';
          else output = regular(path.join(work, 'text.txt'), MAX_WINDOW_BYTES);
        } catch (error) {
          signal?.throwIfAborted(); verify();
          code = error.code === 'pdf_text_limit_exceeded' ? error.code : 'pdf_extraction_failed';
        } finally {fs.rmSync(work, {recursive: true, force: true});}
        const pages = output?.split('\f');
        if (pages?.at(-1)?.trim() === '') pages.pop();
        if (!code && pages.length !== window.length) code = 'pdf_page_boundaries_unverified';
        for (const [index, page] of window.entries()) {
          const text = pages?.[index] ?? '', bytes = Buffer.byteLength(text);
          const reason = code ?? (state.textBytes + bytes > MAX_TEXT_BYTES ? 'pdf_text_limit_exceeded' : undefined);
          if (reason) state.entries[page - 1] = {page, status: reason === 'pdf_text_limit_exceeded' ? 'limited' : 'failed', reason};
          else {
            const row = {page, status: text.trim() ? 'text' : 'no_text', chars: text.length, bytes};
            atomicJson(path.join(dir, 'page-' + page + '.json'), {...row, text});
            state.entries[page - 1] = row; state.textBytes += bytes;
          }
        }
        atomicJson(file, state); processed += window.length;
      }
      return this.coverage(document, state);
    } finally {try {lock.exec('ROLLBACK');} finally {lock.close();}}
  }
  search(id, {query, limit, offset} = {}) {
    if (typeof query !== 'string' || !query.trim() || query.length > 300) fail('invalid_pdf_search_query');
    const terms = [...new Set(query.normalize('NFKC').toLowerCase().split(/\s+/u).filter(Boolean))];
    if (terms.length > 20) fail('invalid_pdf_search_query');
    const size = integer(limit, 8, 1, 20), start = integer(offset, 0, 0, 10000);
    const {document, state, dir} = this.state(id), matches = [];
    for (const row of state.entries) {
      if (row.status !== 'text') continue;
      const {text} = JSON.parse(regular(path.join(dir, 'page-' + row.page + '.json')));
      const normalized = text.normalize('NFKC'), lower = normalized.toLowerCase();
      const positions = terms.map(term => lower.indexOf(term)).filter(pos => pos >= 0);
      if (!positions.length) continue;
      const position = Math.min(...positions), from = Math.max(0, position - 200), to = Math.min(normalized.length, position + 1200);
      matches.push({page: row.page, score: positions.length, excerpt: normalized.slice(from, to), excerptNormalized: true,
        excerptTruncated: from > 0 || to < normalized.length});
    }
    matches.sort((a, b) => b.score - a.score || a.page - b.page);
    return {coverage: this.coverage(document, state), query, matchCount: matches.length,
      matches: matches.slice(start, start + size), nextOffset: start + size < matches.length ? start + size : null,
      searchMode: 'literal_terms_any_ranked', note: '检索仅覆盖已提取页；跨语言请自行翻译关键词后再检索，未命中不是未处理页面不存在。'};
  }
  pages(id, {fromPage, toPage, offset, limit} = {}) {
    const {document, dir, state} = this.state(id);
    const from = integer(fromPage, 1, 1, state.pages), to = integer(toPage, from, from, Math.min(state.pages, from + 15));
    const start = integer(offset, 0, 0, MAX_WINDOW_BYTES), size = integer(limit, 24000, 1, 30000);
    let remaining = size;
    const rows = [];
    for (let page = from; page <= to; page++) {
      const row = state.entries[page - 1], begin = page === from ? start : 0;
      if (row.status !== 'text' && row.status !== 'no_text') {rows.push(row); continue;}
      const {text} = JSON.parse(regular(path.join(dir, 'page-' + page + '.json')));
      const part = text.slice(begin, begin + remaining);
      rows.push({...row, text: part, offset: begin}); remaining -= part.length;
      if (begin + part.length < text.length) return {coverage: this.coverage(document, state), pages: rows, next: {fromPage: page, toPage: to, offset: begin + part.length}};
      if (!remaining && page < to) return {coverage: this.coverage(document, state), pages: rows, next: {fromPage: page + 1, toPage: to, offset: 0}};
    }
    return {coverage: this.coverage(document, state), pages: rows, next: null};
  }
}
