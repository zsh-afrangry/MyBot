// Exact public HTTPS GET resources only; no cookies, arbitrary URLs, media, redirects or retries.
import {gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {fetchWithSsrFGuard} from 'openclaw/plugin-sdk/ssrf-runtime';
import {MODULES, ORIGIN, PAGES, RESOURCES, PromiliaError, fail, identifier} from './policy.js';

export function endpoint(kind, {module, id, resource} = {}) {
  if (kind === 'catalog' && Object.hasOwn(MODULES, module)) return {path: `/content/v2/catalogs/${module}.json.gz`, type: 'json'};
  if (kind === 'detail' && Object.hasOwn(MODULES, module)) return {path: `/content/v2/details/${module}/${identifier(id)}.json.gz`, type: 'json'};
  if (kind === 'search') return {path: '/content/v2/search-index.json.gz', type: 'json'};
  if (kind === 'resource' && Object.hasOwn(RESOURCES, resource)) return {path: RESOURCES[resource].path ?? RESOURCES[resource].page,
    type: RESOURCES[resource].page ? 'html' : RESOURCES[resource].format === 'literal' ? 'script-data' : 'json', sha256: RESOURCES[resource].sha256};
  if (kind === 'page' && Object.hasOwn(PAGES, module)) return {path: PAGES[module], type: 'html'};
  fail('unknown_resource');
}
function semaphore(max) {
  let active = 0;
  const queue = [];
  return async (signal, fn) => {
    signal?.throwIfAborted();
    if (active < max) active++;
    else await new Promise((resolve, reject) => {
      const entry = () => {signal?.removeEventListener('abort', abort); resolve();};
      const abort = () => {const i = queue.indexOf(entry); if (i >= 0) {queue.splice(i, 1); reject(new PromiliaError('cancelled'));}};
      queue.push(entry); signal?.addEventListener('abort', abort, {once: true});
    });
    try {signal?.throwIfAborted(); return await fn();}
    finally {const next = queue.shift(); if (next) next(); else active--;}
  };
}
const safeHeader = value => typeof value === 'string' && value.length <= 1024 && !/[\r\n]/u.test(value) ? value : undefined;
export class PromiliaClient {
  constructor({guardedFetch = fetchWithSsrFGuard, timeoutMs = 20000, maxBytes = 8 * 1024 * 1024, maxExpandedBytes = 16 * 1024 * 1024,
    clock = Date.now, observe = () => {}} = {}) {
    this.fetch = guardedFetch; this.timeoutMs = timeoutMs; this.maxBytes = maxBytes; this.maxExpanded = maxExpandedBytes;
    this.clock = clock; this.observe = observe; this.slot = semaphore(2); this.cooldown = 0;
  }
  async read(kind, params, {validators = {}, signal, trace} = {}) {
    const spec = endpoint(kind, params), url = ORIGIN + spec.path;
    return this.slot(signal, async () => {
      if (this.clock() < this.cooldown) fail('upstream_backoff');
      const timeout = AbortSignal.timeout(this.timeoutMs), combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let guard, status = 0, bytes = 0;
      const started = this.clock();
      try {
        const headers = {Accept: spec.type === 'html' ? 'text/html' : 'application/gzip, application/json', 'User-Agent': 'kurumi-promilia/0.1 (personal read-only wiki client)'};
        if (safeHeader(validators.etag)) headers['If-None-Match'] = validators.etag;
        if (safeHeader(validators.lastModified)) headers['If-Modified-Since'] = validators.lastModified;
        guard = await this.fetch({url, init: {method: 'GET', redirect: 'error', credentials: 'omit', headers}, signal: combined,
          timeoutMs: this.timeoutMs, requireHttps: true, maxRedirects: 0, mode: 'trusted_env_proxy', capture: false,
          // Exact origin controlled by the operator. Supports this host's Fake-IP proxy, not arbitrary destinations.
          policy: {hostnameAllowlist: ['promilia.wiki'], allowRfc2544BenchmarkRange: true, allowIpv6UniqueLocalRange: true}, auditContext: 'kurumi-promilia:public-read'});
        if (guard.finalUrl && guard.finalUrl !== url) fail('redirect_refused');
        const response = guard.response; status = response.status;
        const meta = {url, status, etag: safeHeader(response.headers.get('etag')), lastModified: safeHeader(response.headers.get('last-modified'))};
        if (status === 304) return meta;
        if (status !== 200) {
          if ([403, 429].includes(status) || status >= 500) {
            const retry = response.headers.get('retry-after'), seconds = /^\d+$/u.test(retry ?? '') ? Number(retry) : 0;
            this.cooldown = Math.max(this.cooldown, this.clock() + Math.min(86400000, Math.max(status === 403 ? 3600000 : 30000, seconds * 1000)));
          }
          fail(status === 404 ? 'not_found' : status === 403 ? 'upstream_forbidden' : status === 429 ? 'rate_limited'
            : status >= 300 && status < 400 ? 'redirect_refused' : 'upstream_failed');
        }
        const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if (spec.type === 'html' ? mime !== 'text/html' : spec.type === 'script-data' ? !['text/javascript', 'application/javascript'].includes(mime)
          : !['application/json', 'application/gzip', 'application/x-gzip', 'application/octet-stream'].includes(mime)) fail('invalid_response');
        if (Number(response.headers.get('content-length')) > this.maxBytes) fail('response_too_large');
        const reader = response.body?.getReader(); if (!reader) fail('invalid_response');
        const chunks = [];
        try {
          while (true) {
            combined.throwIfAborted(); const row = await reader.read(); if (row.done) break;
            bytes += row.value.byteLength;
            if (bytes > this.maxBytes) {await reader.cancel(); fail('response_too_large');}
            chunks.push(row.value);
          }
        } finally {reader.releaseLock();}
        let body = Buffer.concat(chunks);
        if (body[0] === 31 && body[1] === 139) {
          try {body = gunzipSync(body, {maxOutputLength: this.maxExpanded});} catch {fail('invalid_compression');}
        }
        if (body.length > this.maxExpanded) fail('response_too_large');
        meta.rawSha256 = createHash('sha256').update(body).digest('hex');
        const text = new TextDecoder('utf-8', {fatal: true}).decode(body);
        if (spec.type === 'script-data' && meta.rawSha256 !== spec.sha256) fail('adapter_update_required');
        if (spec.type === 'html' || spec.type === 'script-data') return {...meta, data: text};
        let data; try {data = JSON.parse(text);} catch {fail('invalid_response');}
        return {...meta, data};
      } catch (error) {
        if (signal?.aborted) fail('cancelled');
        if (error instanceof PromiliaError) throw error;
        if (error?.name === 'GuardedFetchRedirectError') fail('redirect_refused');
        this.cooldown = Math.max(this.cooldown, this.clock() + 30000);
        fail(timeout.aborted ? 'timeout' : 'network_failed');
      } finally {
        try {await guard?.response?.body?.cancel();} catch {}
        await guard?.release();
        try {this.observe({kind: 'promilia.fetch', resourceKind: kind, path: spec.path, status, bytes, durationMs: this.clock() - started, correlation: trace});} catch {}
      }
    });
  }
}
