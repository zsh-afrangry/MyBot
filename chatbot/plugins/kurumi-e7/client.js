// Exact public read endpoints only. No arbitrary URL, redirect, cookie, write API or automatic retry.
import {fetchWithSsrFGuard} from 'openclaw/plugin-sdk/ssrf-runtime';
import {E7Error, fail, codePattern, ARTIFACT_PAGE_SIZE, ARTIFACT_MAX_PAGES, GVG_HOMEWORK_PAGE_SIZE, GVG_HOMEWORK_MAX_PAGES} from './policy.js';
import {acceptedImagePath} from './images.js';
import {MAX_IMAGE_BYTES, IMAGE_TYPES, imageType} from '../../packages/qq-delivery/index.js';

const API = 'https://admin.e7.wiki/api/v2/public';
const ASSETS = 'https://assets2.e7.wiki';
export const USER_AGENT = 'kurumi-e7/0.1 (personal read-only wiki client)';
const MAX_ANNOUNCEMENT_BYTES = 12 * 1024 * 1024;

export function announcementAssetUrl(relative) {
  return typeof relative === 'string' && relative.length <= 512 && !relative.includes('..')
    && /^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.pdf$/u.test(relative)
    ? ASSETS + '/announcement' + relative : null;
}

export function endpoint(kind, params = {}) {
  const paged = (path, page, pageSize, extra = '') => ({url: `${API}${path}?page=${page}&pageSize=${pageSize}${extra}`, method: 'GET', envelope: 'v2-paged'});
  if (kind === 'cards') return {url: API + '/characters', method: 'GET', envelope: 'v2'};
  if (kind === 'summary') return {url: API + '/heroes/summary', method: 'GET', envelope: 'v2'};
  if (kind === 'artifacts') {
    const page = params.page ?? 1;
    if (!Number.isInteger(page) || page < 1 || page > ARTIFACT_MAX_PAGES) fail('invalid_query');
    return paged('/artifacts', page, ARTIFACT_PAGE_SIZE);
  }
  if (kind === 'items') return {url: API + '/shop/items', method: 'GET', envelope: 'v2'};
  if (kind === 'gvgHomework') {
    const page=params.page??1;
    if(!Number.isInteger(page)||page<1||page>GVG_HOMEWORK_MAX_PAGES)fail('invalid_query');
    return paged('/gvg/homework', page, GVG_HOMEWORK_PAGE_SIZE);
  }
  if(kind==='gvgHot')return {...paged('/gvg/defenses',1,100),envelope:'v2-paged-list'};
  if(kind==='fates')return {url:API+'/chaos/fates',method:'GET',envelope:'v2'};
  if(kind==='packs')return {url:API+'/shop/gift-packs',method:'GET',envelope:'v2'};
  if(kind==='fateHeroes'||kind==='heroFates'){
    if(typeof params.seasonId!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(params.seasonId)||(kind==='heroFates'&&(typeof params.heroCode!=='string'||!codePattern.test(params.heroCode))))fail('invalid_query');
    return {url:API+'/'+(kind==='fateHeroes'?'chaos/recommend-heroes':'chaos/recommend-hero-fates')+'?seasonId='+encodeURIComponent(params.seasonId)+(kind==='heroFates'?'&heroCode='+encodeURIComponent(params.heroCode):''),method:'GET',envelope:'v2'};
  }
  if (kind === 'hero') {
    if (!codePattern.test(params.heroCode ?? '')) fail('invalid_query');
    return {url: `${ASSETS}/static/heroes/${params.heroCode}.json`, method: 'GET', envelope: false};
  }
  if (kind === 'effects') return {url: ASSETS + '/static/effects.json', method: 'GET', envelope: false};
  if (kind === 'rankings') return {url: API + '/tiers', method: 'GET', envelope: 'v2'};
  if (kind === 'faq') {
    const page = params.page ?? 1;
    if (!Number.isInteger(page) || page < 1 || page > 1000 || (params.query !== undefined && (typeof params.query !== 'string' || !params.query.trim() || [...params.query].length > 128))) fail('invalid_query');
    return paged('/faqs', page, 10, params.query ? '&keyword=' + encodeURIComponent(params.query) : '');
  }
  if (kind === 'builds' || kind === 'reviews') {
    if (typeof params.heroCode !== 'string' || !codePattern.test(params.heroCode)) fail('invalid_query');
    return {url: API + (kind === 'builds' ? '/hero-schemes/by-hero' : '/hero-reviews/by-hero') + '?heroCode=' + encodeURIComponent(params.heroCode),
      method: 'GET', envelope: 'v2'};
  }
  if(kind==='wikiUpdates')return {...paged('/updates',1,50),envelope:'v2-paged-list'};
  if (kind === 'gameNews') {
    const page = params.page ?? 1;
    if (!Number.isInteger(page) || page < 1 || page > 1000 || (params.server !== undefined && ![1, 2].includes(params.server))) fail('invalid_query');
    return paged('/game-announcements', page, 10, params.server ? '&server=' + params.server : '');
  }
  if (kind === 'guides' || kind === 'codes') fail('unknown_resource');
  if (kind === 'announcementPdf') {
    const url = announcementAssetUrl(params.relative);
    if (!url) fail('invalid_query');
    return {url, method: 'GET', binary: 'application/pdf', maxBytes: MAX_ANNOUNCEMENT_BYTES};
  }
  if (kind === 'heroImage') {
    if (!acceptedImagePath(params.kind, params.relative)) fail('invalid_query');
    return {url: ASSETS + params.relative, method: 'GET', binary: 'image/*', maxBytes: MAX_IMAGE_BYTES};
  }
  fail('unknown_resource');
}

export function fetchPolicy(url) {
  const host = new URL(url).hostname;
  if (!['admin.e7.wiki', 'assets2.e7.wiki'].includes(host)) fail('invalid_endpoint');
  // Exact operator-controlled origins, needed for this host's Fake-IP proxy, like the QQ/QWeather clients.
  return {hostnameAllowlist: [host], allowRfc2544BenchmarkRange: true, allowIpv6UniqueLocalRange: true};
}

function limiter(max) {
  let active = 0;
  const queue = [];
  return async (signal, run) => {
    signal?.throwIfAborted();
    if (active < max) active++;
    else await new Promise((resolve, reject) => {
      const entry = {resolve: () => {signal?.removeEventListener('abort', abort); resolve();}};
      const abort = () => {const i = queue.indexOf(entry); if (i >= 0) {queue.splice(i, 1); reject(new E7Error('cancelled'));}};
      queue.push(entry); signal?.addEventListener('abort', abort, {once: true});
    });
    try {signal?.throwIfAborted(); return await run();}
    finally {const next = queue.shift(); if (next) next.resolve(); else active--;}
  };
}
const header = value => typeof value === 'string' && value.length <= 1024 && !/[\r\n]/.test(value) ? value : undefined;
export class E7Client {
  constructor({guardedFetch = fetchWithSsrFGuard, timeoutMs = 15000, maxResponseBytes = 2 * 1024 * 1024, clock = Date.now, observe = () => {}} = {}) {
    this.fetch = guardedFetch; this.timeoutMs = timeoutMs; this.maxBytes = maxResponseBytes;
    this.clock = clock; this.observe = observe; this.slot = limiter(2); this.cooldowns = new Map();
  }
  async read(kind, params = {}, {signal, validators = {}, trace} = {}) {
    const spec = endpoint(kind, params), host = new URL(spec.url).hostname;
    return this.slot(signal, async () => {
      const previous = this.cooldowns.get(host);
      if ((previous?.until ?? 0) > this.clock()) throw new E7Error('upstream_backoff');
      const clearPrevious = () => {if (this.cooldowns.get(host) === previous) this.cooldowns.delete(host);};
      const backoff = minimumDelay => {
        const current = this.cooldowns.get(host), failures = (current?.failures ?? 0) + 1;
        const delay = Math.min(86400000, minimumDelay ?? 30000 * 2 ** Math.min(failures - 1, 6));
        this.cooldowns.set(host, {failures, until: Math.max(current?.until ?? 0, this.clock() + delay)});
      };
      const timeout = AbortSignal.timeout(this.timeoutMs), combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let guard, status = 0, bytes = 0;const started=this.clock();
      try {
        const headers = {Accept: spec.binary ?? 'application/json', 'User-Agent': USER_AGENT};
        if (header(validators.etag)) headers['If-None-Match'] = validators.etag;
        if (header(validators.lastModified)) headers['If-Modified-Since'] = validators.lastModified;
        guard = await this.fetch({url: spec.url, init: {method: spec.method, redirect: 'error', credentials: 'omit', headers},
          signal: combined, timeoutMs: this.timeoutMs, requireHttps: true, maxRedirects: 0, mode: 'trusted_env_proxy',
          policy: fetchPolicy(spec.url), capture: false, auditContext: 'kurumi-e7:public-read'});
        const res = guard.response; status = res.status;
        if (guard.finalUrl && guard.finalUrl !== spec.url) fail('redirect_refused');
        const meta = {url: spec.url, status, etag: header(res.headers.get('etag')), lastModified: header(res.headers.get('last-modified'))};
        if (status === 304) {clearPrevious(); return meta;}
        if (status !== 200) {
          if (status === 403 || status === 429 || status >= 500) {
            const retry = res.headers.get('retry-after');
            const delay = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : retry ? Date.parse(retry) - this.clock() : 0;
            backoff(status === 403 ? Math.max(3600000, delay || 0) : delay ? Math.max(30000, delay) : undefined);
          }
          throw new E7Error(status === 403 ? 'upstream_forbidden' : status === 429 ? 'rate_limited' : status >= 300 && status < 400 ? 'redirect_refused' : status === 404 ? 'not_found' : 'upstream_failed', status);
        }
        const contentType = res.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
        const validType = spec.binary === 'image/*' ? IMAGE_TYPES.includes(contentType)
          : spec.binary ? contentType === spec.binary : /^application\/(?:[\w.-]+\+)?json$/.test(contentType);
        if (!validType) fail('invalid_response');
        const maxBytes = spec.maxBytes ?? this.maxBytes;
        if (Number(res.headers.get('content-length')) > maxBytes) fail('response_too_large');
        const reader = res.body?.getReader();
        if (!reader) fail('invalid_response');
        const chunks = [];
        try {
          while (true) {
            combined.throwIfAborted();
            const part = await reader.read(); if (part.done) break;
            bytes += part.value.byteLength;
            if (bytes > maxBytes) {await reader.cancel(); fail('response_too_large');}
            chunks.push(part.value);
          }
        } finally {reader.releaseLock();}
        const body = Buffer.concat(chunks);
        if (spec.binary) {
          if (spec.binary === 'image/*'
            ? imageType(body) !== contentType : !body.subarray(0, 5).equals(Buffer.from('%PDF-'))) fail('invalid_response');
          clearPrevious();
          return {...meta, data: body, contentType};
        }
        let data;
        try {data = JSON.parse(body.toString('utf8'));} catch {fail('invalid_response');}
        if (spec.envelope === 'v2') {
          if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.hasOwn(data, 'data') || Object.hasOwn(data, 'error')) fail('invalid_response');
          data = data.data;
        } else if (spec.envelope === 'v2-paged' || spec.envelope === 'v2-paged-list') {
          if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.data) || Object.hasOwn(data, 'error')
            || !data.meta || typeof data.meta !== 'object' || Array.isArray(data.meta)) fail('invalid_response');
          const {page, pageSize, total, totalPages} = data.meta;
          if (!Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || !Number.isInteger(total) || total < 0) fail('invalid_response');
          if (spec.envelope === 'v2-paged-list') data = data.data;
          else data = {list: data.data, pagination: {page, size: pageSize, total,
            totalPages: Number.isInteger(totalPages) && totalPages >= 0 ? totalPages : Math.ceil(total / pageSize)}};
        }
        clearPrevious();
        return {...meta, data};
      } catch (error) {
        if (signal?.aborted) throw new E7Error('cancelled');
        if (error instanceof E7Error) throw error;
        if (error?.name === 'GuardedFetchRedirectError') throw new E7Error('redirect_refused');
        backoff();
        throw new E7Error(timeout.aborted ? 'timeout' : 'network_failed');
      } finally {
        try {await guard?.response?.body?.cancel();} catch {}
        await guard?.release();
        try {this.observe({kind, method: spec.method, url: spec.url, status, bytes, durationMs:Math.max(0,this.clock()-started),correlation:trace});} catch {}
      }
    });
  }
}
