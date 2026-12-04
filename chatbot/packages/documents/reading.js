// Bounded text-layer extraction and on-demand OCR. The parser sees one PDF, not its
// catalog, credentials or host home. Page numbers are physical PDF positions.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {runSandbox} from './sandbox.js';
import {atomicJson} from './index.js';

export const PDF_READING_VERSION = 2;
export const MAX_WINDOW_BYTES = 4 * 1024 * 1024;
export const MAX_TEXT_BYTES = 64 * 1024 * 1024;
export const PDF_OCR_LANGS = Object.freeze(['chi_sim+eng', 'eng', 'chi_sim', 'chi_tra+eng', 'chi_tra']);
export const DEFAULT_OCR_LANG = 'chi_sim+eng';
export const DEFAULT_OCR_BATCH_PAGES = 8;
export const MAX_OCR_BATCH_PAGES = 16;
export const DEFAULT_OCR_MAX_PAGES = 64;
export const MAX_OCR_TOTAL_PAGES = 128;
export const MAX_OCR_PAGE_BYTES = 1024 * 1024;
export const MAX_OCR_IMAGE_BYTES = 16 * 1024 * 1024;
export const OCR_RENDER_SCALE_TO = 2400;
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
function extractionLock(dir) {
  const lockFile = path.join(dir, 'extract-lock.sqlite');
  if (fs.existsSync(lockFile) && (!fs.lstatSync(lockFile).isFile() || fs.lstatSync(lockFile).isSymbolicLink())) fail('invalid_pdf_reading_cache');
  // Kernel-owned SQLite locks release on process death, including during OCR.
  const lock = new DatabaseSync(lockFile);
  try {
    fs.chmodSync(lockFile, 0o600);
    lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
  } catch (error) {lock.close(); if (/locked|busy/iu.test(error.message)) fail('pdf_extraction_busy'); throw error;}
  return lock;
}

export class PdfReader {
  constructor(documents, {run = runSandbox, ocrMaxTotalPages = DEFAULT_OCR_MAX_PAGES,
    ocrBatchSize = DEFAULT_OCR_BATCH_PAGES, ocrDefaultLang = DEFAULT_OCR_LANG} = {}) {
    if (!Number.isSafeInteger(ocrMaxTotalPages) || ocrMaxTotalPages < 1 || ocrMaxTotalPages > MAX_OCR_TOTAL_PAGES
        || !Number.isSafeInteger(ocrBatchSize) || ocrBatchSize < 1 || ocrBatchSize > MAX_OCR_BATCH_PAGES) fail('invalid_pdf_ocr_config');
    if (!PDF_OCR_LANGS.includes(ocrDefaultLang)) fail('invalid_pdf_ocr_lang');
    this.documents = documents; this.run = run;
    this.ocrMaxTotalPages = ocrMaxTotalPages; this.ocrBatchSize = ocrBatchSize; this.ocrDefaultLang = ocrDefaultLang;
  }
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
          || !['pending', 'text', 'no_text', 'ocr_text', 'ocr_empty', 'ocr_failed', 'failed', 'limited'].includes(row.status))) fail('invalid_pdf_reading_cache');
    return {document, dir, file, state};
  }
  coverage(document, state) {
    const pages = status => state.entries.filter(row => row.status === status).map(row => row.page);
    const pendingPages = pages('pending'), failedPages = pages('failed'), limitedPages = pages('limited');
    const noTextPages = pages('no_text'), ocrPages = pages('ocr_text'), ocrEmptyPages = pages('ocr_empty'), ocrFailedPages = pages('ocr_failed');
    const ocrProcessedCount = ocrPages.length + ocrEmptyPages.length + ocrFailedPages.length;
    return {documentId: document.id, filename: document.filename, sha256: document.sha256,
      pageNumbering: 'physical_1_based', totalPages: state.pages, processedPages: state.pages - pendingPages.length,
      textPages: pages('text'), noTextPages, failedPages, limitedPages, pendingPages,
      ocrPages, ocrEmptyPages, ocrFailedPages, ocrProcessedCount, ocrLimit: this.ocrMaxTotalPages,
      ocrLimitReached: ocrProcessedCount >= this.ocrMaxTotalPages,
      nextOcrPage: ocrProcessedCount < this.ocrMaxTotalPages ? (noTextPages[0] ?? null) : null,
      extractionComplete: pendingPages.length === 0,
      textCoverageComplete: !pendingPages.length && !failedPages.length && !limitedPages.length && !ocrFailedPages.length,
      nextPage: pendingPages[0] ?? null, textBytes: state.textBytes,
      note: 'textPages为PDF文字层；ocrPages为本地Tesseract OCR，可能有识别误差；noTextPages无文字层，可能是扫描/图片，可按需触发ocr。'};
  }
  status(id) {const {document, state} = this.state(id); return this.coverage(document, state);}
  async extract(id, {maxPages, signal, verify = () => {}} = {}) {
    const count = integer(maxPages, 128, 1, 500);
    const {dir} = this.state(id);
    const lock = extractionLock(dir);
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
  async ocr(id, {fromPage, toPage, maxPages, lang, signal, verify = () => {}} = {}) {
    const selectedLang = lang ?? this.ocrDefaultLang;
    if (typeof selectedLang !== 'string' || !PDF_OCR_LANGS.includes(selectedLang)) fail('invalid_pdf_ocr_lang');
    const count = integer(maxPages, Math.min(this.ocrBatchSize, MAX_OCR_BATCH_PAGES), 1, MAX_OCR_BATCH_PAGES);
    const {dir} = this.state(id), lock = extractionLock(dir);
    try {
      const {document, file, state} = this.state(id);
      const explicitRange = fromPage !== undefined || toPage !== undefined;
      const from = explicitRange ? integer(fromPage, 1, 1, state.pages) : 1;
      const to = explicitRange ? integer(toPage, from, from, state.pages) : state.pages;
      const inRange = state.entries.filter(row => row.page >= from && row.page <= to);
      if (explicitRange ? inRange.some(row => row.status === 'pending')
        : !state.entries.some(row => row.status === 'no_text') && state.entries.some(row => row.status === 'pending')) fail('pdf_extract_required');
      const candidates = inRange.filter(row => row.status === 'no_text');
      const ocrProcessedCount = state.entries.filter(row => ['ocr_text', 'ocr_empty', 'ocr_failed'].includes(row.status)).length;
      if (candidates.length && ocrProcessedCount >= this.ocrMaxTotalPages) fail('pdf_ocr_limit_exceeded');
      const batch = candidates.slice(0, Math.min(count, this.ocrMaxTotalPages - ocrProcessedCount)).map(row => row.page);
      const attemptedPages = [];
      for (const page of batch) {
        signal?.throwIfAborted(); verify();
        const work = fs.mkdtempSync(path.join(this.documents.root, 'work', 'ocr-'));
        let text, reason, recognizing = false;
        try {
          fs.writeFileSync(path.join(work, 'source.pdf'), document.content, {mode: 0o400, flag: 'wx'});
          const rendered = await this.run({root: work}, ['/usr/bin/prlimit', '--as=1073741824', '--cpu=20',
            '--fsize=' + MAX_OCR_IMAGE_BYTES, '--nofile=64', '--', '/usr/bin/pdftoppm', '-png', '-gray', '-singlefile',
            '-scale-to', String(OCR_RENDER_SCALE_TO), '-f', String(page), '-l', String(page), '/workspace/source.pdf', '/workspace/page'],
          {signal, timeoutMs: 30000});
          signal?.throwIfAborted(); verify();
          if (rendered.code !== 0 || rendered.timedOut) reason = 'pdf_ocr_render_failed';
          else {
            const image = fs.lstatSync(path.join(work, 'page.png'));
            if (!image.isFile() || image.isSymbolicLink() || image.size > MAX_OCR_IMAGE_BYTES) reason = 'pdf_ocr_render_failed';
            else {
              recognizing = true;
              const recognized = await this.run({root: work}, ['/usr/bin/prlimit', '--as=2147483648', '--cpu=30',
                '--fsize=' + MAX_OCR_PAGE_BYTES, '--nofile=64', '--', '/usr/bin/env', 'OMP_THREAD_LIMIT=1',
                '/usr/bin/tesseract', '/workspace/page.png', '/workspace/ocr', '-l', selectedLang, '--psm', '3', 'quiet'],
              {signal, timeoutMs: 45000});
              signal?.throwIfAborted(); verify();
              if (recognized.signal === 'SIGXFSZ') reason = 'pdf_text_limit_exceeded';
              else if (recognized.code !== 0 || recognized.timedOut || recognized.truncated) reason = 'pdf_ocr_failed';
              else text = regular(path.join(work, 'ocr.txt'), MAX_OCR_PAGE_BYTES);
            }
          }
        } catch (error) {
          // Cancellation and revoked access must not turn into a cached failure.
          signal?.throwIfAborted(); verify();
          reason = error.code === 'pdf_text_limit_exceeded' ? error.code : recognizing ? 'pdf_ocr_failed' : 'pdf_ocr_render_failed';
        } finally {fs.rmSync(work, {recursive: true, force: true});}
        const bytes = Buffer.byteLength(text ?? '');
        if (!reason && state.textBytes + bytes > MAX_TEXT_BYTES) reason = 'pdf_text_limit_exceeded';
        if (reason) state.entries[page - 1] = {page, status: reason === 'pdf_text_limit_exceeded' ? 'limited' : 'ocr_failed',
          source: 'ocr', lang: selectedLang, reason};
        else {
          const hasText = Boolean(text.trim());
          const row = {page, status: hasText ? 'ocr_text' : 'ocr_empty', source: 'ocr', lang: selectedLang,
            chars: hasText ? text.length : 0, bytes: hasText ? bytes : 0};
          atomicJson(path.join(dir, 'page-' + page + '.json'), {...row, text: hasText ? text : ''});
          state.entries[page - 1] = row; state.textBytes += row.bytes;
        }
        // Commit each page, so an interrupted batch keeps all completed work.
        atomicJson(file, state); attemptedPages.push(page);
      }
      return {coverage: this.coverage(document, state), attemptedPages, lang: selectedLang};
    } finally {try {lock.exec('ROLLBACK');} finally {lock.close();}}
  }
  search(id, {query, limit, offset} = {}) {
    if (typeof query !== 'string' || !query.trim() || query.length > 300) fail('invalid_pdf_search_query');
    const terms = [...new Set(query.normalize('NFKC').toLowerCase().split(/\s+/u).filter(Boolean))];
    if (terms.length > 20) fail('invalid_pdf_search_query');
    const size = integer(limit, 8, 1, 20), start = integer(offset, 0, 0, 10000);
    const {document, state, dir} = this.state(id), matches = [];
    for (const row of state.entries) {
      if (row.status !== 'text' && row.status !== 'ocr_text') continue;
      const {text} = JSON.parse(regular(path.join(dir, 'page-' + row.page + '.json')));
      const normalized = text.normalize('NFKC'), lower = normalized.toLowerCase();
      const positions = terms.map(term => lower.indexOf(term)).filter(pos => pos >= 0);
      if (!positions.length) continue;
      const position = Math.min(...positions), from = Math.max(0, position - 200), to = Math.min(normalized.length, position + 1200);
      matches.push({page: row.page, source: row.status === 'ocr_text' ? 'ocr' : 'text_layer',
        score: positions.length, excerpt: normalized.slice(from, to), excerptNormalized: true,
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
      if (!['text', 'no_text', 'ocr_text', 'ocr_empty'].includes(row.status)) {rows.push(row); continue;}
      const {text} = JSON.parse(regular(path.join(dir, 'page-' + page + '.json')));
      const part = text.slice(begin, begin + remaining);
      rows.push({...row, text: part, offset: begin}); remaining -= part.length;
      if (begin + part.length < text.length) return {coverage: this.coverage(document, state), pages: rows, next: {fromPage: page, toPage: to, offset: begin + part.length}};
      if (!remaining && page < to) return {coverage: this.coverage(document, state), pages: rows, next: {fromPage: page + 1, toPage: to, offset: 0}};
    }
    return {coverage: this.coverage(document, state), pages: rows, next: null};
  }
}
