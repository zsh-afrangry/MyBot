import assert from 'node:assert/strict';
import {test} from 'node:test';
import {describe, flightProps, literalResource, matchWhere, pageText, pointer, publicTextData, readSelection, staticJSONLiterals, validateContent} from '../../plugins/kurumi-promilia/content.js';
import {MODULES, validateJSON} from '../../plugins/kurumi-promilia/policy.js';

test('16 public modules have strict catalog/detail identity contracts', () => {
  assert.equal(Object.keys(MODULES).length, 16);
  for (const module of Object.keys(MODULES)) {
    const row = {id: 'a-1', title: 'test', detailUrl: `/content/v2/details/${module}/a-1.json.gz`};
    assert.equal(validateContent({schemaVersion: 'azpr-content/2', module, count: 1, items: [row]}, {module, catalog: true}).items[0], row);
    assert.throws(() => validateContent({schemaVersion: 'azpr-content/2', module, count: 2, items: [row]}, {module, catalog: true}), {code: 'invalid_response'});
    assert.throws(() => validateContent({schemaVersion: 'azpr-content/3', module, id: 'a-1'}, {module, id: 'a-1'}), {code: 'schema_changed'});
  }
});
test('data-only Next payload extraction never evaluates scripts', () => {
  const row = 'a:' + JSON.stringify(['$', '$L5', null, {data: {version: 'v1', items: [1, 2]}}]) + '\n';
  const html = `<script>self.__next_f.push(${JSON.stringify([1, row.slice(0, 20)])})</script><script>self.__next_f.push(${JSON.stringify([1, row.slice(20)])})</script>`;
  assert.deepEqual(flightProps(html, 'data'), {version: 'v1', items: [1, 2]});
  assert.throws(() => flightProps('<script>throw Error("must not execute")</script>', 'data'), {code: 'schema_changed'});
});
test('static JSON literals are decoded, not executed; no expressions or imports', () => {
  assert.deepEqual(staticJSONLiterals(String.raw`JSON.parse('{"a":"\u661f\xE5","b":"x\\\\y"}')`), [{a: '星å', b: 'x\\y'}]);
  assert.deepEqual(staticJSONLiterals('JSON.parse(globalThis.secrets); JSON.parse("{}"+evil())'), []);
  assert.deepEqual(literalResource(`JSON.parse('{"id":1}',);JSON.parse('{"other":2}')`, ['id']), {id: 1});
  assert.throws(() => literalResource('JSON.parse("{}")', ['unknown']), {code: 'schema_changed'});
});
test('schema discovery, JSON pointers, nested filtering, projection and pagination', () => {
  const data = {items: [{id: 'a', stats: {power: 2}}, {id: 'b', stats: {power: 9}}], 'a/b': {'~x': 3}};
  assert.equal(pointer(data, '/a~1b/~0x'), 3);
  assert.equal(describe(data, '/items').length, 2);
  assert.deepEqual(readSelection(data, {path: '/items', where: [{path: '/stats/power', op: 'gte', value: 5}], fields: ['/id']}),
    {path: '/items', total: 1, offset: 0, items: [{'/id': 'b'}], nextOffset: null});
  assert.equal(readSelection(data, {path: '/items', limit: 1}).nextOffset, 1);
  assert.equal(matchWhere(data.items[0], [{path: '/missing', op: 'eq', value: null}]), false);
  assert.throws(() => pointer(data, '/__proto__/secret'), {code: 'invalid_path'});
  assert.throws(() => validateJSON(JSON.parse('{"__proto__":{"x":1}}')), {code: 'invalid_input'});
});
test('text content excludes media and preserves unavailable, unknown and explicit zero', () => {
  assert.deepEqual(publicTextData({image: {url: 'x'}, voices: [{name: 'spoken text', lines: ['hello']}], value: 0, unknown: null}),
    {voices: [{name: 'spoken text', lines: ['hello']}], value: 0, unknown: null});
  const page = pageText('<html><main><h1>行情</h1><p>今日行情待同步</p><script>fakePrice=5</script><a href="/items/1">物品</a></main></html>', '/market');
  assert.equal(page.livePricesAvailable, false); assert(!page.paragraphs.join('').includes('fakePrice')); assert.deepEqual(page.links, ['/items/1']);
});
