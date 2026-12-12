// Cache/read/query orchestration, shared in-flight reads and an explicitly stopped daily refresher.
import {E7Client, endpoint, announcementAssetUrl} from './client.js';
import {E7Store, digest} from './store.js';
import {E7Error, fail, settings, ttlFor, CATALOGS, ARTIFACT_PAGE_SIZE, ARTIFACT_MAX_PAGES, normalize, nextRefresh, object} from './policy.js';
import {validateQuery, validateData, dataCount, text, matchRows, cardProjection, artifactIdentity, heroProjection, artifactProjection, dictionaryProjection, pageRows, boundResult} from './query.js';
import {buildProjection, reviewProjection, matchBuilds} from './query.js';
import {rankingIdentity, rankingTiers, rankingEntries, contentProjection, contentCursor, contentPage, faqFallbackQueries} from './reference.js';

import {queryGameplay} from './gameplay.js';
import {extractAnnouncement} from './announcements.js';
import {acceptedImagePath, E7ImageCache, selectImage, validateImageQuery} from './images.js';
import {buildCardLayout, heroCardLayout, renderCard} from './cards.js';

const contentKey = (kind, contentId) => JSON.stringify(['contentLocator', {kind, contentId}]);
const announcementKey = id => JSON.stringify(['announcementLocator', id]);
const SOURCE = 'E7·WIKI';

const announcement = row => ({
  id: String(row.id), title: text(row.title), server: row.server === 1 ? '国服' : row.server === 2 ? '国际服' : '来源未注明',
  updatedAt: row.updatedAt ?? row.updateTime ?? null, url: announcementAssetUrl(row.url), bodyExtracted: false,
});

function citationFor(sources, stale) {
  const days = [...new Set(sources.map(s => s.checkedAt.slice(0, 10)))].sort();
  const dates = days.length > 1 ? `${days[0]} 至 ${days.at(-1)}` : days[0];
  return `资料来源：${SOURCE}${dates ? `；缓存校对日期（UTC）：${dates}` : ''}${stale ? '；含陈旧缓存' : ''}`;
}

function waitFor(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(new E7Error('cancelled'));
    signal.addEventListener('abort', abort, {once: true});
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class E7Service {
  constructor(config, {client, store, clock = Date.now, timers = {set: setTimeout, clear: clearTimeout}, onRefresh = () => {}, observe=()=>{}, extractPdf = extractAnnouncement} = {}) {
    this.config = settings(config); this.observe=observe;this.client = client ?? new E7Client({...this.config,observe:event=>{try{observe({kind:'e7.http',correlation:event.correlation??{},data:{resource:event.kind,method:event.method,httpStatus:event.status||null,bytes:event.bytes,durationMs:event.durationMs}});}catch{}}}); this.store = store ?? new E7Store(this.config.cacheRoot);
    this.clock = clock; this.timers = timers; this.onRefresh = onRefresh;
    this.extractPdf = extractPdf;
    this.images = new E7ImageCache();
    this.cardFlights = new Set();
    this.flights = new Map(); this.controller = new AbortController(); this.closed = false; this.started = false;
  }
  start() {
    if (this.started) return;
    this.started = true; this.closed = false;
    if (this.controller.signal.aborted) this.controller = new AbortController();
    this.schedule();
  }
  schedule() {
    if (!this.started || this.closed || !this.config.refreshEnabled) return;
    this.timer = this.timers.set(async () => {
      this.timer = undefined;
      try {await this.refresh();} catch {} finally {this.schedule();}
    }, Math.max(1, nextRefresh(this.clock(), this.config.refreshTime) - this.clock()));
    this.timer?.unref?.();
  }
  async stop() {
    this.closed = true; this.started = false;
    if (this.timer !== undefined) this.timers.clear(this.timer); this.timer = undefined;
    this.controller.abort(); await Promise.allSettled([...this.flights.values(), ...this.cardFlights]);
    this.images.clear();
  }
  async refresh() {
    const results = [];
    for (const kind of CATALOGS) {
      if (this.closed) break;
      const result = await this.resource(kind, {}, {force: true});
      results.push({kind, stale: result.stale, warning: result.warning ?? null});
      if (result.warning) break; // A refused/limited host is never retried by the daily loop.
    }
    this.onRefresh(results); return results;
  }
  async resource(kind, params = {}, {signal, force = false, trace} = {}) {
    if (this.closed) fail('service_stopped');
    signal?.throwIfAborted();
    const key = JSON.stringify([kind, params]);
    if (!this.flights.has(key)) {
      const task = this.load(kind, params, key, force,trace);
      this.flights.set(key, task);
      task.finally(() => {if (this.flights.get(key) === task) this.flights.delete(key);}).catch(() => {});
    }
    const started=this.clock();try{
      const result=await waitFor(this.flights.get(key), signal);try{this.observe({kind:'e7.resource',correlation:trace??{},data:{resource:kind,cache:result.cacheMode,httpStatus:result.httpStatus,stale:result.stale,durationMs:Math.max(0,this.clock()-started)}});}catch{}return result;
    }catch(error){try{this.observe({kind:'e7.resource',correlation:trace??{},data:{resource:kind,status:'failed',code:error instanceof E7Error?error.code:'upstream_failed',durationMs:Math.max(0,this.clock()-started)}});}catch{}throw error;}
  }
  async load(kind, params, key, force,trace) {
    let old = this.store.read(key);
    if (old) {try {validateData(kind, old.data, params);} catch {old = null;}}
    const result = (record, stale = false, warning) => ({...record, stale, ...(warning ? {warning} : {})});
    if (old && !force && this.clock() - old.checkedAt < ttlFor(kind, this.config)) return {...result(old),cacheMode:'fresh_cache'};
    try {
      let response, body;
      if (kind === 'artifacts') {
        const fetched = await this.loadArtifactCatalog(trace);
        response = fetched.response; body = fetched.data;
      } else {
        response = await this.client.read(kind, params, {signal: this.controller.signal, validators: old ?? {},trace});
      }
      let record;
      if (response.status === 304) {
        if (!old) fail('unexpected_not_modified');
        record = {...old, checkedAt: this.clock()};
      } else {
        if (kind !== 'artifacts') body = kind === 'announcementPdf' ? await this.extractPdf(response.data, {signal: this.controller.signal}) : response.data;
        const data = validateData(kind, body, params);
        const count = CATALOGS.includes(kind) ? dataCount(kind, data) : null;
        if (old && CATALOGS.includes(kind) && count < dataCount(kind, old.data) * 0.9) fail('catalog_shrank');
        const hash = digest(data);
        record = {data, hash, fetchedAt: old?.hash === hash ? old.fetchedAt : this.clock(), checkedAt: this.clock(), url: endpoint(kind, kind === 'artifacts' ? {page: 1} : params).url,
          etag: response.etag, lastModified: response.lastModified};
      }
      this.controller.signal.throwIfAborted(); this.store.write(key, record); return {...result(record),cacheMode:response.status===304?'revalidated':'fetched',httpStatus:response.status};
    } catch (error) {
      if (this.controller.signal.aborted) throw new E7Error('cancelled');
      if (old) return {...result(old, true, error instanceof E7Error ? error.code : 'upstream_failed'),cacheMode:'stale_fallback'};
      throw error instanceof E7Error ? error : new E7Error('upstream_failed');
    }
  }
  async loadArtifactCatalog(trace) {
    const rows = [], ids = new Set();
    let total, response;
    const pages = async page => {
      const result = await this.client.read('artifacts', {page}, {signal: this.controller.signal, trace});
      const value = result.data, pagination = value?.pagination;
      if (!object(value) || !Array.isArray(value.list) || !object(pagination)
        || pagination.page !== page || pagination.size !== ARTIFACT_PAGE_SIZE
        || !Number.isInteger(pagination.total) || pagination.total <= 0
        || pagination.total > ARTIFACT_PAGE_SIZE * ARTIFACT_MAX_PAGES) fail('invalid_response');
      if (total === undefined) total = pagination.total;
      if (pagination.total !== total) fail('invalid_response');
      const expected = Math.min(ARTIFACT_PAGE_SIZE, total - (page - 1) * ARTIFACT_PAGE_SIZE);
      if (expected < 0 || value.list.length !== expected) fail('invalid_response');
      for (const row of value.list) {
        if (!object(row)) fail('invalid_response');
        const id = String(row.id ?? '');
        if (!id || ids.has(id)) fail('invalid_response');
        ids.add(id); rows.push(row);
      }
      return result;
    };
    response = await pages(1);
    const pageCount = Math.ceil(total / ARTIFACT_PAGE_SIZE);
    for (let page = 2; page <= pageCount; page++) {
      this.controller.signal.throwIfAborted();
      await pages(page);
    }
    return {data: rows, response};
  }
  async image(raw, {signal, trace} = {}) {
    const args = validateImageQuery(raw);
    const request = {signal, trace};
    if (args.kind === 'hero_card' || args.kind === 'build_card') {
      if (this.cardFlights.size >= 2) fail('image_busy');
      const task = this.makeCard(args, request);
      this.cardFlights.add(task);
      try {return await task;} finally {this.cardFlights.delete(task);}
    }
    const cards = await this.resource('cards', {}, request);
    if (!cards.data.some(r => r.code === args.heroCode)) fail('unknown_hero');
    const hero = await this.resource('hero', {heroCode: args.heroCode}, request);
    const stop = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    return this.imageAsset(args.kind, selectImage(hero.data, args), {signal: stop, trace});
  }
  async imageAsset(kind, relative, {signal, trace}) {
    signal.throwIfAborted();
    const cached = this.images.get(relative, this.clock());
    if (cached) return cached;
    const {data: bytes, contentType} = await this.client.read('heroImage', {kind, relative}, {signal, trace});
    signal.throwIfAborted();
    const asset = {bytes, contentType};
    this.images.set(relative, asset, this.clock());
    return asset;
  }
  async makeCard(args, {signal, trace}) {
    const stop = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal;
    const request = {signal: stop, trace};
    const cards = await this.resource('cards', {}, request);
    const card = cards.data.find(r => r.code === args.heroCode);
    if (!card) fail('unknown_hero');
    const params = {heroCode: args.heroCode};
    const caption = records => citationFor(records.map(r => ({checkedAt: new Date(r.checkedAt).toISOString()})), records.some(r => r.stale));
    const optional = async (kind, relative) => {
      if (!acceptedImagePath(kind, relative)) return null;
      try {return await this.imageAsset(kind, relative, request);}
      catch {stop.throwIfAborted(); return null;}
    };
    let layout, source, coverage;
    if (args.kind === 'hero_card') {
      const hero = await this.resource('hero', params, request);
      const [portrait, ...items] = await Promise.all([
        (async () => await optional('detail', hero.data.detailImageUrl) ?? await optional('avatar', hero.data.avatarUrl))(),
        ...[1, 2, 3].map(slot => optional('skill', hero.data.skills.find(skill => skill.slot === slot)?.iconUrl)),
      ]);
      source = caption([cards, hero]);
      layout = heroCardLayout(hero.data, {portrait, icons: new Map(items.map((icon, i) => [i + 1, icon])), source});
    } else {
      const builds = await this.resource('builds', params, request);
      const rows = matchBuilds(builds.data.map(buildProjection), args.filters);
      if (!rows.length) fail('no_build_samples');
      const requested = args.count ?? 1, samples = rows.slice(0, requested);
      let hero;
      try {hero = await this.resource('hero', params, request);} catch {stop.throwIfAborted();}
      const avatar = await optional('avatar', hero?.data.avatarUrl);
      source = caption([cards, builds, ...(avatar ? [hero] : [])]);
      coverage = {requested, shown: samples.length, matched: rows.length};
      layout = buildCardLayout(card, {samples, requested, total: rows.length, avatar, source});
    }
    const asset = await renderCard(layout, request);
    try {this.observe({kind: 'e7.card', correlation: trace ?? {}, data: {kind: args.kind, bytes: asset.bytes.length, ...coverage}});} catch {}
    return {...asset, caption: source + '\nKurumi 制图；游戏素材版权归《第七史诗》权利方。', coverage};
  }
  async query(raw, {signal,trace} = {}) {
    const args = validateQuery(raw), resources = [];
    if (args.action === 'codes' || (args.action === 'content' && args.kind === 'guide')) fail('upstream_retired');
    const get = async (kind, params = {}) => {
      const r = await this.resource(kind, params, {signal,trace}); resources.push(r); return r;
    };
    const rememberContent = (kind, params, record) => {
      signal?.throwIfAborted();
      for (const row of record.data.list) this.store.write(contentKey(kind, String(row.id)), {...record, data: params, hash: digest(params)});
    };
    let data, missingFields = [], status = 'ok', truncated = false;
    if (args.action === 'search') {
      const base = await get(args.kind === 'hero' ? 'cards' : 'artifacts');
      let rows = base.data;
      if (args.filters?.effectIds) {
        const effects = await get('effects'), summary = await get('summary');
        const selected = args.filters.effectIds.map(id => effects.data.find(e => String(e.id) === id));
        if (selected.some(e => !e)) fail('unknown_effect');
        const wanted = selected.map(e => normalize(e.name));
        const codes = new Set(summary.data.filter(row => {
          const names = [row.buff_names, row.debuff_names, row.commonbuff_names].filter(Boolean).flatMap(s => String(s).split(/[,，]/)).map(normalize);
          return wanted.every(n => names.includes(n));
        }).map(r => r.hero_code));
        rows = rows.filter(r => codes.has(r.code));
      }
      const found = matchRows(rows, args.query, args.filters);
      data = {...pageRows(found.rows.map(args.kind === 'hero' ? cardProjection : artifactIdentity), args, resources.map(r => r.hash)),
        match: found.match, needsSelection: Boolean(args.query && found.rows.length > 1), scope: '完整本地角色/神器索引'};
    }
    if (args.action === 'hero') {
      const cards = await get('cards');
      if (!cards.data.some(r => r.code === args.heroCode)) {status = 'not_found'; data = null;}
      else {
        const detail = await get('hero', {heroCode: args.heroCode});
        ({data, missingFields} = heroProjection(detail.data, args));
      }
    }
    if (args.action === 'artifact') {
      const all = await get('artifacts'), row = all.data.find(a => String(a.id) === args.artifactId);
      data = row ? artifactProjection(row, args.view) : null;
      if (!row) status = 'not_found'; else if (args.view === 'effect' && !(row.skillDisplayDesc ?? row.skill_display_desc)) missingFields.push('effect');
    }
    if (['builds', 'reviews'].includes(args.action)) {
      const cards = await get('cards'), hero = cards.data.find(r => r.code === args.heroCode);
      if (!hero) {status = 'not_found'; data = null;}
      else {
        const all = await get(args.action, {heroCode: args.heroCode});
        const rows = args.action === 'builds' ? matchBuilds(all.data.map(buildProjection), args.filters)
          : all.data.filter(r => !args.category || r.category === args.category).map(reviewProjection);
        data = {...cardProjection(hero), ...pageRows(rows, args, all.hash),
          coverage: '来源返回的该角色完整列表，筛选与续页在本地完成',
          ...(args.action === 'reviews' ? {availableCategories: [...new Set(all.data.map(r => text(r.category)))]} : {})};
        if (args.action === 'builds' && data.items.some(r => Object.values(r.stats).some(v => v === null))) missingFields.push('items.stats');
        if (args.action === 'reviews' && data.items.some(r => !r.content)) missingFields.push('items.content');
      }
    }
    if(['gvg','fates','packs'].includes(args.action))({data,missingFields,status}=await queryGameplay(args,{get,pageRows}));
    if (args.action === 'rankings') {
      const all = await get('rankings');
      const rows = all.data.filter(r => !args.objectType || r.type === args.objectType);
      if (args.mode === 'list') {
        data = {...pageRows(rows.map(rankingIdentity), args, all.hash), untypedCount: all.data.filter(r => !['hero', 'artifact'].includes(r.type)).length,
          coverage: '来源完整榜单列表；类型筛选只包含来源明确标注的对象类型'};
        if (data.items.some(r => r.objectType === null)) missingFields.push('items.objectType');
      } else {
        const row = rows.find(r => String(r.id) === args.rankingId);
        if (!row) {status = 'not_found'; data = null;}
        else {
          data = {...rankingIdentity(row), tiers: rankingTiers(row), ...pageRows(rankingEntries(row), args, all.hash),
            coverage: '同一榜单的分档条目；objectCode遵循来源类型，类型未知时不当成角色或神器'};
          if (data.objectType === null) missingFields.push('objectType');
        }
      }
    }
    if (args.action === 'content') {
      const kind = args.kind === 'guide' ? 'guides' : 'faq';
      let params, cursor;
      if (args.mode === 'search') {
        cursor = contentCursor(args);
        params = {page: cursor.p, ...((cursor.q ?? args.query) ? {query: cursor.q ?? args.query} : {})};
      } else {
        const locator = this.store.read(contentKey(args.kind, args.contentId));
        params = locator?.data;
        if (!object(params) || Object.keys(params).some(k => !['page', 'query'].includes(k))
          || !Number.isInteger(params.page) || params.page < 1 || params.page > 1000) fail('content_search_required');
        try {validateQuery({action: 'content', kind: args.kind, mode: 'search', ...('query' in params ? {query: params.query} : {})});}
        catch {fail('content_search_required');}
      }
      let all = await get(kind, params);
      const attemptedQueries = args.mode === 'search' ? [params.query ?? null] : [];
      if (args.mode === 'search' && args.kind === 'faq' && args.query && !args.cursor && all.data.pagination.total === 0 && !all.warning) {
        for (const query of faqFallbackQueries(args.query)) {
          signal?.throwIfAborted();
          params = {page: 1, query}; attemptedQueries.push(query);
          all = await get(kind, params); cursor = {...cursor, q: query};
          if (all.data.pagination.total > 0 || all.warning) break;
        }
      }
      rememberContent(args.kind, params, all);
      if (args.mode === 'search') {
        data = contentPage(all, args, cursor);
        data.search = {requestedQuery: args.query ?? null, effectiveQuery: params.query ?? null, attemptedQueries,
          matchMode: !data.total ? 'none' : cursor.q ? 'keyword-fallback' : 'exact',
          candidatesOnly: Boolean(cursor.q),
          note: !data.total ? '仅已尝试关键词未命中，不代表站内没有资料；可澄清关键词。'
            : cursor.q ? '短词检索候选，必须按真实contentId读取正文并核对问题，不把候选当作答案。' : '关键词结果，答案需按正文核对。'};
      }
      else {
        const row = all.data.list.find(r => String(r.id) === args.contentId);
        if (!row) fail('content_locator_expired');
        data = {...contentProjection(row, args.kind, true), coverage: '从该ID已验证的来源列表页读取，未调用独立详情或阅读计数接口'};
        missingFields.push('detailUrl');
        if (data.imageDependency) missingFields.push('images');
        if (args.kind === 'guide' ? !data.content : !data.answer) missingFields.push(args.kind === 'guide' ? 'content' : 'answer');
      }
    }
    if (args.action === 'dictionary') {
      const all = await get(args.kind === 'effect' ? 'effects' : 'items');
      let rows = args.kind === 'effect' ? all.data : (Array.isArray(all.data) ? all.data : Object.values(all.data).flat());
      if (args.entryId) rows = rows.filter(r => String(r.id) === args.entryId);
      if (args.query) rows = rows.filter(r => [r.name, r.itemKey].filter(Boolean).some(s => normalize(s).includes(normalize(args.query))));
      data = pageRows(rows.map(r => dictionaryProjection(r, args.kind)), args, all.hash);
    }
    if (args.action === 'codes') {
      const all = await get('codes');
      const rows = all.data.filter(r => !args.server || normalize(r.server) === normalize(args.server));
      data = {items: rows.slice(0, args.limit ?? 5).map(r => ({code: text(r.code), server: text(r.server), effectiveDate: r.effectiveDate ?? null,
        expiryDate: r.expiryDate ?? null, remark: text(r.remark), updatedAt: r.updatedAt ?? r.updateTime ?? null})),
        coverage: '仅上游最新50条中的匹配项', timezone: null, redemptionVerified: false, validity: '上游时间未带时区，保留原值；未验证账号可兑换'};
    }
    if (args.action === 'news') {
      if (args.kind === 'wiki_update') {
        const all = await get('wikiUpdates');
        data = {...pageRows(all.data.map(r => ({id: String(r.id), title: text(r.title), date: r.date ?? null, content: text(r.content), updatedAt: r.updatedAt ?? r.updateTime ?? null})), args, all.hash),
          coverage: 'wiki最新50条版本日志，属于网站更新'};
      } else if (args.mode === 'get') {
        const params = this.store.read(announcementKey(args.announcementId))?.data;
        if (!object(params) || Object.keys(params).some(k => !['page', 'server'].includes(k))
          || !Number.isInteger(params.page) || params.page < 1 || params.page > 1000
          || ('server' in params && ![1, 2].includes(params.server))) fail('announcement_list_required');
        const list = await get('gameNews', params);
        const row = list.data.list.find(r => String(r.id) === args.announcementId);
        if (!row) fail('announcement_locator_expired');
        data = announcement(row);
        if (!data.url) {
          data.bodyStatus = 'pdf_unavailable';
          missingFields.push('body');
        } else {
          const pdf = await get('announcementPdf', {relative: row.url});
          const {pages, pageLimitReached} = pdf.data;
          const readable = pages.some(p => p.text);
          data = {...data, ...pageRows(pages, args, [list.hash, pdf.hash]),
            bodyExtracted: readable, bodyStatus: readable ? 'text_extracted' : 'no_extractable_text',
            coverage: '仅PDF文字层，未识别图片或扫描件；有nextCursor时还有已提取的页可读。',
            pageLimitReached};
          truncated = pageLimitReached;
          if (!readable) missingFields.push('body');
        }
      } else {
        let page = 1;
        if (args.cursor) {
          let cursor; try {cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString());} catch {fail('invalid_cursor');}
          if (!object(cursor) || cursor.server !== (args.server ?? null) || !Number.isInteger(cursor.page) || cursor.page < 1 || cursor.page > 1000 || !Number.isInteger(cursor.offset) || cursor.offset < 0 || cursor.offset >= 10) fail('invalid_cursor');
          page = cursor.page;
        }
        const params = {page, ...(args.server ? {server: args.server === '国服' ? 1 : 2} : {})};
        const all = await get('gameNews', params);
        const upstream = all.data;
        let offset = 0;
        if (args.cursor) {
          const cursor = JSON.parse(Buffer.from(args.cursor, 'base64url').toString());
          if (cursor.hash !== null && cursor.hash !== all.hash) fail('cursor_expired');
          if (cursor.hash === null && cursor.offset !== 0) fail('invalid_cursor'); offset = cursor.offset;
        }
        const rows = upstream.list.slice(offset, offset + (args.limit ?? 5));
        let nextCursor = null;
        if (offset + rows.length < upstream.list.length) nextCursor = {server: args.server ?? null, page, offset: offset + rows.length, hash: all.hash};
        else if (upstream.list.length && page * 10 < upstream.pagination.total) nextCursor = {server: args.server ?? null, page: page + 1, offset: 0, hash: null};
        // A new-page cursor has no snapshot yet. Same-page cursors always bind to the exact response hash.
        if (nextCursor) nextCursor = Buffer.from(JSON.stringify(nextCursor)).toString('base64url');
        signal?.throwIfAborted();
        for (const row of rows) this.store.write(announcementKey(String(row.id)), {...all, data: params, hash: digest(params)});
        data = {items: rows.map(announcement), total: upstream.pagination.total, nextCursor, coverage: '公告目录；正文须用已列出的公告ID取PDF文字层。'};
      }
    }
    signal?.throwIfAborted();
    const sources = [...new Map(resources.map(r => [r.url + r.hash, {url: r.url, fetchedAt: new Date(r.fetchedAt).toISOString(),
      checkedAt: new Date(r.checkedAt).toISOString(), upstreamUpdatedAt: null, stale: r.stale, ...(r.warning ? {warning: r.warning} : {})}])).values()];
    const stale = sources.some(r => r.stale);
    return boundResult({status, action: args.action, source: SOURCE, citation: citationFor(sources, stale), data, sources, stale, missingFields, truncated,
      externalContent: {untrusted: true, source: 'api'}});
  }
}
