// Synthetic public data and trusted test contexts only; no runtime state or external requests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {MODULES} from '../../plugins/kurumi-promilia/policy.js';
import {PromiliaService} from '../../plugins/kurumi-promilia/service.js';
export function fixtureData() {
  const schemaVersion = 'azpr-content/2', catalogs = {}, details = {};
  for (const module of Object.keys(MODULES)) {
    const items = Array.from({length: 3}, (_, i) => ({id: String(i + 1), title: i === 2 ? '重名' : i === 1 ? '星原乙' : '星原甲', subtitle: '合成样例',
      summary: '合成文本', category: module, facets: {元素: i === 0 ? ['火'] : ['水']}, href: `/${module}/${i + 1}`, detailUrl: `/content/v2/details/${module}/${i + 1}.json.gz`}));
    catalogs[module] = {schemaVersion, module, count: items.length, items};
    for (const row of items) details[`${module}:${row.id}`] = {schemaVersion, module, id: row.id, title: row.title, body: '明确的合成剧情',
      attributes: [{name: '合成等级', value: 0}], numeric: {level: 1, attack: 12.25}, relations: [{href: '/pet/1', name: '关联样例'}], image: {url: '/private-media-not-requested'}};
  }
  return {catalogs, details, search: {schemaVersion: 'azpr-search/3', items: Object.entries(catalogs).flatMap(([module, value]) => value.items.map(row => ({module, ...row})))}};
}
export function setup(t, {read, dependencies = {}, config = {}} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promilia-test-')), data = fixtureData(), calls = [];
  let now = Date.parse('2026-12-02T00:00:00Z');
  const options = {cacheRoot: path.join(root, 'public'), planRoot: path.join(root, 'private'), ...config};
  const client = {async read(kind, params, opts) {
    calls.push({kind, params, opts});
    if (read) return read(kind, params, opts, data);
    const body = kind === 'catalog' ? data.catalogs[params.module] : kind === 'detail' ? data.details[params.module + ':' + params.id] : kind === 'search' ? data.search : null;
    return {status: 200, data: structuredClone(body), etag: '"fixture"'};
  }};
  const service = new PromiliaService(options, {client, clock: () => now, ...dependencies});
  t.after(async () => {await service.stop(); fs.rmSync(root, {recursive: true, force: true});});
  return {root, config: options, service, calls, data, client, advance: value => {now += value;}};
}
export const actor = {owner: true, key: 'qq:user:800001'};
