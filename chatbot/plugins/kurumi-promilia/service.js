// Bounded progressive queries. Public resource cache and private plans/results never share a namespace.
import path from 'node:path';
import {PromiliaClient, endpoint} from './client.js';
import {AccountStore, PlanStore, PublicCache, canonical, digest} from './store.js';
import {citations, describe, flightProps, literalResource, matchWhere, pageText, pointer, publicTextData, readSelection, validateContent} from './content.js';
import {ACTIONS, SEARCH_SCHEMA, DEFERRED, MODEL_VERSION, MODULES, ORIGIN, PAGES, RESOURCES, PromiliaError, fail, identifier, integer, keysOnly, normalize, object, validateJSON} from './policy.js';
import {ACCOUNT_GUIDE, OPERATIONS, PLAN_GUIDE, QUERY_GUIDE, USAGE, operationContract} from './contracts.js';
import {calculate} from './calculator.js';
import {queryAccount, requireArchive} from './account.js';

const SELECT = ['path', 'fields', 'where', 'query', 'limit', 'cursor'];
const ARGS = {
  discover: ['topic', 'operation'], schema: ['target', 'path', 'resultId', 'limit', 'cursor'], search: ['module', 'query', 'where', 'limit', 'cursor'],
  read: ['target', ...SELECT], calculate: ['operation', 'input', 'batch', 'fields', 'useAccount'], result: ['resultId', ...SELECT],
  plan_list: ['query', 'limit', 'cursor'], plan_get: ['planId', ...SELECT], plan_save: ['plan'], plan_compare: ['planIds', 'fields'],
  account_import_preview: ['importFile', 'revealUid'], account_import: ['importFile', 'proposalId', 'requestKey', 'revealUid'],
  account_summary: ['revealUid'], account_query: ['section', ...SELECT, 'revealUid'],
  account_export: ['revealUid'], account_clear: ['proposalId'],
};
function waitFor(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(new PromiliaError('cancelled'));
    signal.addEventListener('abort', abort, {once: true});
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
function targetSpec(target) {
  if (!object(target)) fail('invalid_input');
  if (Object.hasOwn(target, 'module')) {
    keysOnly(target, ['module', 'id'], ['module']);
    if (!Object.hasOwn(MODULES, target.module)) fail('unknown_module');
    if (target.id !== undefined) identifier(target.id);
    return {kind: target.id === undefined ? 'catalog' : 'detail', params: target};
  }
  if (Object.hasOwn(target, 'resource')) {keysOnly(target, ['resource']); if (!Object.hasOwn(RESOURCES, target.resource)) fail('unknown_resource'); return {kind: 'resource', params: target};}
  if (Object.hasOwn(target, 'page')) {keysOnly(target, ['page']); if (!Object.hasOwn(PAGES, target.page)) fail('unknown_resource'); return {kind: 'page', params: {module: target.page}};}
  fail('invalid_input');
}
function decodeCursor(cursor, fingerprint, hash) {
  if (cursor === undefined) return 0;
  if (typeof cursor !== 'string' || cursor.length > 512 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) fail('invalid_cursor');
  let parsed; try {parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));} catch {fail('invalid_cursor');}
  if (!object(parsed) || parsed.q !== fingerprint || !Number.isSafeInteger(parsed.offset) || parsed.offset < 1 || parsed.offset > 1000000) fail('invalid_cursor');
  if (parsed.hash !== hash) fail('snapshot_changed');
  return parsed.offset;
}
const nextCursor = (offset, fingerprint, hash) => offset === null || offset === undefined ? null : Buffer.from(JSON.stringify({offset, q: fingerprint, hash})).toString('base64url');
export class PromiliaService {
  constructor(config = {}, {client, cache, plans, clock = Date.now, observe = () => {}, calculator} = {}) {
    keysOnly(config, ['cacheRoot', 'planRoot', 'importRoot', 'exportRoot', 'timeoutMs', 'ttlMinutes', 'liveTtlMinutes', 'maxOutputBytes'], ['cacheRoot', 'planRoot']);
    for (const key of ['cacheRoot', 'planRoot', ...['importRoot', 'exportRoot'].filter(key => Object.hasOwn(config, key))]) {
      if (typeof config[key] !== 'string' || !path.isAbsolute(config[key]) || config[key].includes('\0')) fail('invalid_config');
    }
    this.config = {timeoutMs: 20000, ttlMinutes: 360, liveTtlMinutes: 10, maxOutputBytes: 20000, exportRoot: path.join(config.planRoot, 'exports'), ...config};
    integer(this.config.timeoutMs, 100, 60000); integer(this.config.ttlMinutes, 1, 1440); integer(this.config.liveTtlMinutes, 1, 60); integer(this.config.maxOutputBytes, 4096, 24000);
    this.clock = clock; this.observe = observe; this.calculator = calculator ?? calculate;
    this.client = client ?? new PromiliaClient({timeoutMs: this.config.timeoutMs, clock, observe});
    this.cache = cache ?? new PublicCache(config.cacheRoot, {clock}); this.plans = plans ?? new PlanStore(config.planRoot, {clock});
    this.accounts = new AccountStore(config.planRoot, {clock});
    this.flights = new Map(); this.controller = new AbortController(); this.closed = false;
  }
  start() {if (this.closed) fail('service_stopped');} // Demand-only, no crawler or startup traffic.
  async stop() {
    if (this.closed) return;
    this.closed = true; this.controller.abort(); await Promise.allSettled(this.flights.values()); this.cache.close(); this.plans.close(); this.accounts.close();
  }
  validate(kind, params, body) {
    if (kind === 'catalog' || kind === 'detail') return validateContent(body, {...params, catalog: kind === 'catalog'});
    if (kind === 'search') {
      if (!object(body) || body.schemaVersion !== SEARCH_SCHEMA || !Array.isArray(body.items)) fail('schema_changed');
      const ids = new Set();
      for (const row of body.items) {
        if (!object(row) || !Object.hasOwn(MODULES, row.module)) fail('invalid_response');
        identifier(row.id);
        if (typeof row.title !== 'string' || row.detailUrl !== `/content/v2/details/${row.module}/${row.id}.json.gz` || ids.has(`${row.module}:${row.id}`)) fail('invalid_response');
        ids.add(`${row.module}:${row.id}`);
      }
      return body;
    }
    if (kind === 'page') return pageText(body, PAGES[params.module]);
    const spec = RESOURCES[params.resource];
    if (spec.format === 'literal') return literalResource(body, spec.keys);
    return validateContent(spec.prop ? flightProps(body, spec.prop) : body, {schema: spec.schema});
  }
  async resource(kind, params, {signal, trace, force = false} = {}) {
    if (this.closed) fail('service_stopped'); signal?.throwIfAborted();
    endpoint(kind, params);
    const key = JSON.stringify([kind, canonical(params)]);
    if (!this.flights.has(key)) {
      const task = this.load(kind, params, key, {force, trace}); this.flights.set(key, task);
      task.finally(() => {if (this.flights.get(key) === task) this.flights.delete(key);}).catch(() => {});
    }
    const result = await waitFor(this.flights.get(key), signal);
    try {this.observe({kind: 'promilia.resource', correlation: trace, data: {resourceKind: kind, params, cacheMode: result.cacheMode, hash: result.hash, stale: result.stale}});} catch {}
    return {...result, sourceKey: key};
  }
  async load(kind, params, key, {force, trace}) {
    const old = this.cache.get(key), ttl = (kind === 'page' ? this.config.liveTtlMinutes : this.config.ttlMinutes) * 60000;
    if (old && !force && this.clock() - Date.parse(old.checkedAt) < ttl) return {...old, stale: false, cacheMode: 'fresh_cache'};
    try {
      const response = await this.client.read(kind, params, {validators: old ?? {}, signal: this.controller.signal, trace});
      const now = new Date(this.clock()).toISOString(); let record;
      if (response.status === 304) {if (!old) fail('unexpected_not_modified'); record = {...old, checkedAt: now};}
      else {
        const data = this.validate(kind, params, response.data);
        if (old && ['catalog', 'search'].includes(kind) && data.items.length < old.data.items.length * 0.9) fail('catalog_shrank');
        const hash = digest(data);
        record = {data, hash, checkedAt: now, retrievedAt: hash === old?.hash ? old.retrievedAt : now, url: ORIGIN + endpoint(kind, params).path,
          ...(response.rawSha256 ? {rawSha256: response.rawSha256} : {}),
          ...(response.etag ? {etag: response.etag} : {}), ...(response.lastModified ? {lastModified: response.lastModified} : {})};
      }
      this.controller.signal.throwIfAborted(); this.cache.put(key, record);
      return {...record, stale: false, cacheMode: response.status === 304 ? 'revalidated' : 'fetched'};
    } catch (error) {
      if (this.controller.signal.aborted) fail('cancelled');
      // A changed schema/script is not silently replaced by old data, including calculations.
      if (old && ['timeout', 'network_failed', 'rate_limited', 'upstream_forbidden', 'upstream_failed', 'upstream_backoff'].includes(error.code)) return {...old, stale: true, warning: error.code, cacheMode: 'stale_fallback'};
      throw error;
    }
  }
  async target(target, options) {
    const spec = targetSpec(target);
    if (spec.kind === 'detail') {
      const catalog = await this.resource('catalog', {module: target.module}, options);
      if (!catalog.data.items.some(row => row.id === target.id)) fail('entity_not_in_catalog');
    }
    return this.resource(spec.kind, spec.params, options);
  }
  privateResult(owner, id, assertAccountRead, {allowAccount = true} = {}) {
    try {return this.plans.getResult(owner, id);}
    catch (error) {if (error.code !== 'result_not_found') throw error;}
    const record = this.accounts.getResult(owner, id);
    assertAccountRead();
    if (!allowAccount) fail('account_result_requires_opt_in');
    return record;
  }
  planContinuation(plan, getResult) {
    const results = [], seen = new Set();
    const visit = (value, at) => {
      if (results.length >= 8) return;
      if (typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) && !seen.has(value)) {
        seen.add(value); let record;
        try {record = getResult(value);}
        catch (error) {if (['result_not_found', 'capability_not_allowed'].includes(error.code)) return; throw error;}
        const batch = Array.isArray(record.items);
        const link = {resultId: value, payloadPath: at, operation: record.operation,
          readInput: {action: 'result', resultId: value, path: batch ? '/items' : '/input', ...(batch ? {fields: ['/input']} : {})},
          inspectOutput: {action: 'schema', resultId: value, path: batch ? '/items/0/output' : '/output'}};
        if (Buffer.byteLength(JSON.stringify([...results, link])) <= this.config.maxOutputBytes / 3) results.push(link);
      } else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) visit(child, at + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1'));
    };
    visit(plan.payload, '/payload');
    return {results, limit: 8, notice: '这里只是本身份已有结果的导航（最多8个且受单次输出预算限制），不是原始计算内容。续接/核对先执行readInput读取规范化条件，再用inspectOutput找字段并result读取所需原始输出；不能只抄payload摘要，也不能把新结果当成核对过旧记录。'};
  }
  select(data, args, hash, scope, envelope = {}) {
    const recipe = Object.fromEntries(Object.entries(args).filter(([key]) => !['cursor', 'limit'].includes(key))), fingerprint = digest([scope, canonical(recipe)]);
    const offset = decodeCursor(args.cursor, fingerprint, hash);
    let limit = args.limit ?? 8;
    while (true) {
      const selection = readSelection(data, {...args, offset, limit}), result = {...envelope, ...selection, snapshotHash: hash};
      result.nextCursor = nextCursor(selection.nextOffset, fingerprint, hash); delete result.nextOffset;
      if (Buffer.byteLength(JSON.stringify(result)) <= this.config.maxOutputBytes) return result;
      if (limit > 1 && (selection.items || selection.text !== undefined)) {limit = Math.max(1, Math.floor(limit / 2)); continue;}
      const structure = describe(data, args.path ?? '');
      if (structure.fields) {structure.fieldCount = structure.fields.length; structure.fields = structure.fields.slice(0, 24);}
      return {...envelope, status: 'needs_projection', path: args.path ?? '', structure, snapshotHash: hash,
        notice: '选择结果超过单次输出边界，未返回或默默丢弃字段。选择更深path/fields；长字符串用此path按cursor读取。'};
    }
  }
  async query(args, {actor, assertCurrent = () => {}, assertAccountRead = () => {}, signal, trace, scope} = {}) {
    validateJSON(args); if (!ACTIONS.includes(args?.action)) fail('unknown_action');
    keysOnly(args, ['action', ...ARGS[args.action]], ['action']);
    if (this.closed) fail('service_stopped'); signal?.throwIfAborted(); assertCurrent();
    const opts = {signal, trace}, privateKey = () => {if (!actor?.owner || typeof actor.key !== 'string') fail('access_denied'); return actor.key;};
    const privateResult = id => this.privateResult(privateKey(), id, assertAccountRead);
    const sources = snapshot => ({sources: [{...citations(snapshot), stale: snapshot.stale, ...(snapshot.warning ? {warning: snapshot.warning} : {})}]});
    let result;
    if (args.action === 'discover') {
      if (args.operation) result = operationContract(args.operation);
      else if (args.topic === 'query') result = QUERY_GUIDE;
      else if (args.topic === 'plans') result = PLAN_GUIDE;
      else if (args.topic === 'account') result = ACCOUNT_GUIDE;
      else if (args.topic === 'usage') result = {instructions: USAGE};
      else if (args.topic && Object.hasOwn(MODULES, args.topic)) result = {...MODULES[args.topic], target: {module: args.topic}, next: 'schema target目录；search/query解析实体ID，详情schema加id。'};
      else if (args.topic && Object.hasOwn(RESOURCES, args.topic)) result = {resource: args.topic, ...RESOURCES[args.topic], target: {resource: args.topic}, next: 'schema target，再按path读所需字段。'};
      else if (args.topic && args.topic !== 'operations') fail('unknown_topic');
      else result = {modules: Object.values(MODULES).map(({id, title}) => ({id, title})), resources: Object.entries(RESOURCES).map(([id, row]) => ({id, purpose: row.purpose})),
        pages: PAGES, operations: Object.entries(OPERATIONS).map(([id, row]) => ({id, purpose: row.purpose})), topics: ['usage', 'query', 'plans', 'account', 'operations'], deferred: DEFERRED,
        next: '目录→schema→read；参数契约discover topic=query；使用策略topic=usage；计算契约discover operation=<id>。'};
    } else if (args.action === 'schema') {
      if (Boolean(args.target) === Boolean(args.resultId)) fail('invalid_input');
      const snapshot = args.resultId ? null : await this.target(args.target, opts);
      const data = snapshot ? publicTextData(snapshot.data) : privateResult(args.resultId), structure = describe(data, args.path);
      if (structure.fields) {
        const page = this.select(structure.fields, {limit: args.limit ?? 24, ...(args.cursor ? {cursor: args.cursor} : {})}, digest(data), ['schema', args.target ?? args.resultId, args.path ?? '']);
        result = {structure: {...structure, fields: page.items, fieldCount: page.total}, nextCursor: page.nextCursor};
      } else {if (args.cursor) fail('invalid_cursor'); result = {structure};}
      if (snapshot) Object.assign(result, sources(snapshot));
    } else if (args.action === 'read') {
      const snapshot = await this.target(args.target, opts);
      const selected = {...args}; delete selected.action; delete selected.target;
      result = this.select(publicTextData(snapshot.data), selected, snapshot.hash, ['read', args.target], sources(snapshot));
    } else if (args.action === 'search') {
      if (args.module !== undefined && !Object.hasOwn(MODULES, args.module)) fail('unknown_module');
      if (args.query !== undefined && (typeof args.query !== 'string' || !normalize(args.query) || args.query.length > 128)) fail('invalid_input');
      const snapshot = await this.resource(args.module ? 'catalog' : 'search', args.module ? {module: args.module} : {}, opts);
      const word = normalize(args.query), items = snapshot.data.items.filter(row => (!word || normalize(JSON.stringify(row)).includes(word)) && matchWhere(row, args.where));
      const score = row => normalize(row.title) === word ? 0 : normalize(row.title).includes(word) ? 1 : 2;
      items.sort((a, b) => score(a) - score(b) || a.id.localeCompare(b.id));
      const exact = items.filter(row => normalize(row.title) === word);
      const identities = items.map(row => ({module: row.module ?? args.module, id: row.id, title: row.title, subtitle: row.subtitle, category: row.category, tags: row.tags, facets: row.facets,
        href: row.href, match: score(row) < 2 ? 'title' : 'text', next: {module: row.module ?? args.module, id: row.id}}));
      result = this.select(identities, {limit: args.limit ?? 8, ...(args.cursor ? {cursor: args.cursor} : {})}, snapshot.hash, ['search', args.module ?? null, args.query ?? '', args.where ?? []],
        {...sources(snapshot), resolution: exact.length === 1 ? {status: 'unique_exact_title', id: exact[0].id, module: exact[0].module ?? args.module} : {status: items.length > 1 ? 'candidates' : items.length ? 'single_candidate' : 'no_match'},
          coverage: args.module ? `模块${args.module}目录的文字/分类` : '公开搜索索引；不保证详情所有字段或别名被收录', notice: '候选需读详情核对；无命中不是全站不存在。'});
    } else if (args.action === 'plan_list') {
      const owner = privateKey();
      // A stable hash covers the complete private list, not just the first display page.
      const all = this.plans.catalog(owner, args.query ?? '');
      result = this.select(all, {limit: args.limit ?? 8, ...(args.cursor ? {cursor: args.cursor} : {})}, digest(all), ['plans', args.query ?? ''],
        {notice: 'planId须逐字使用items返回的id，不猜写；plan_not_found先重新列表核对完整ID，不重复同一失败参数或要求重建仍在列表的方案。get后按结果引用读取原始input/output再续算。'});
    } else if (args.action === 'plan_get' || args.action === 'result') {
      const data = args.action === 'result' ? privateResult(args.resultId) : this.plans.get(privateKey(), args.planId);
      const selected = Object.fromEntries(SELECT.filter(key => args[key] !== undefined).map(key => [key, args[key]]));
      result = this.select(data, selected, digest(data), [args.action, args.planId ?? args.resultId], args.action === 'plan_get' ? {continuation: this.planContinuation(data, privateResult)} : {});
    } else if (args.action === 'plan_save') {
      const owner = privateKey(); assertCurrent(); signal?.throwIfAborted();
      result = this.plans.save(owner, args.plan);
      result = {status: 'saved', id: result.id, version: result.version, name: result.name, nature: result.nature, notice: result.notice};
    } else if (args.action === 'plan_compare') {
      result = this.plans.compare(privateKey(), args.planIds, args.fields);
      if (Buffer.byteLength(JSON.stringify(result)) > this.config.maxOutputBytes) fail('projection_too_large');
    } else if (args.action.startsWith('account_')) {
      result = queryAccount(this, args, privateKey(), scope);
    } else if (args.action === 'calculate') {
      operationContract(args.operation);
      if (!this.calculator) fail('calculation_not_ready');
      const owner = privateKey();
      if (args.useAccount !== undefined && typeof args.useAccount !== 'boolean') fail('invalid_input');
      let account;
      if (args.useAccount) {assertAccountRead(); account = requireArchive(this.accounts, owner).doc;}
      result = await this.calculator(this, args, {...opts, account, getResult: id => {
        assertCurrent();
        return this.privateResult(owner, id, assertAccountRead, {allowAccount: args.useAccount === true});
      }});
      assertCurrent(); signal?.throwIfAborted();
      if (account) assertAccountRead();
      const resultId = (account ? this.accounts : this.plans).putResult(owner, {modelVersion: MODEL_VERSION, operation: args.operation, ...result});
      result = this.select(result, {fields: args.fields}, digest(result), ['calculation', resultId], {resultId});
    }
    assertCurrent(); signal?.throwIfAborted();
    return {status: 'ok', ...result};
  }
}
