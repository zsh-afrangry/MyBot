import assert from 'node:assert/strict';
import test from 'node:test';
import {findObservedToolResult, observedAuthorization, observeToolResults, relayConfiguredModel, unwrapObservedResult} from './configured-dialogue.mjs';

function exchange(id, name, args, value) {
  return [
    {role: 'assistant', tool_calls: [{id, function: {name, arguments: JSON.stringify(args)}}]},
    {role: 'tool', tool_call_id: id, content: JSON.stringify(value)},
  ];
}

test('normalizes hosted dispatch targets while preserving direct tool arguments', () => {
  const results = [];
  observeToolResults()([
    ...exchange('a', 'dispatch_action', {id: 'openclaw:plugin:lookup', args: {id: 'record'}}, {ok: true}),
    ...exchange('b', 'lookup', {id: 'direct', args: {nested: true}}, {ok: false}),
  ], results);
  assert.deepEqual(results, [
    {tool: 'lookup', args: {id: 'record'}, value: {ok: true}},
    {tool: 'lookup', args: {id: 'direct', args: {nested: true}}, value: {ok: false}},
  ]);
});

test('selects the requested proposal receipt when the same turn also queries current state', () => {
  const results = [];
  observeToolResults()([
    ...exchange('a', 'state_get', {proposal_id: 'p1'}, {receipt: 'p1'}),
    ...exchange('b', 'state_get', {}, {state: 'current'}),
    ...exchange('c', 'other_state_get', {proposal_id: 'p1'}, {receipt: 'unrelated'}),
  ], results);
  assert.deepEqual(findObservedToolResult(results, 'state_get', {proposal_id: 'p1'}).value, {receipt: 'p1'});
  assert.equal(findObservedToolResult(results, 'state_get', {proposal_id: 'missing'}), undefined);
});

test('matches a focused confirmation by the authorized proposal in the response', () => {
  const results = [], draft = {domain: 'host_sudo', proposalId: 'p1', payloadHash: 'frozen'};
  observeToolResults()(exchange('a', 'dispatch_action', {
    id: 'openclaw:personal-confirmation:personal_confirmation', args: {action: 'confirm', domain: draft.domain},
  }, {ok: true, status: 'authorized', results: [{...draft, status: 'authorized', ok: true}]}), results);
  assert(observedAuthorization(results, draft));
  assert(!observedAuthorization(results, {...draft, proposalId: 'p2'}));
  assert(!observedAuthorization(results, {...draft, payloadHash: 'other'}));
});
test('external tool results require matching boundaries and remove Source and Task headers', () => {
  const payload = {status: 'ok', value: {zero: 0}}, wrap = end => 'Warning: untrusted\n<<<EXTERNAL_UNTRUSTED_CONTENT id="ab12">>>\nSource: API\nTask: 合成\n---\n' + JSON.stringify(payload) + '\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="' + end + '">>>';
  assert.deepEqual(unwrapObservedResult([{text: wrap('ab12')}]), payload);
  assert.equal(unwrapObservedResult(wrap('bad')), wrap('bad'));
  const rows = []; observeToolResults()(exchange('a', 'kurumi_promilia', {action: 'discover'}, {content: [{text: wrap('ab12')}]}), rows);
  assert.deepEqual(rows[0].value, payload);
});
test('configured relay keeps short defaults and explicitly accepts the configured output and transport time budgets', async t => {
  const requests = [], timeouts = [];
  t.mock.method(AbortSignal, 'timeout', timeoutMs => {timeouts.push(timeoutMs); return new AbortController().signal;});
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({url, ...options, body: JSON.parse(options.body)});
    return new Response('synthetic reply', {headers: {'content-type': 'application/json'}});
  });
  const upstream = {url: 'https://model.invalid/v1/chat/completions', key: 'synthetic', modelId: 'configured'}, request = {model: 'relay', max_tokens: 123, reasoning_effort: 'low'};
  for (const options of [undefined, {maxTokens: 32768}, {maxTokens: 32768, timeoutMs: 300000}]) {
    const chunks = [], reply = {writeHead(status) {assert.equal(status, 200);}, write(chunk) {chunks.push(chunk);}, end() {}};
    await relayConfiguredModel(upstream, request, reply, options);
    assert.equal(Buffer.concat(chunks).toString(), 'synthetic reply');
  }
  assert.deepEqual(requests.map(row => row.body.max_tokens), [2000, 32768, 32768]);
  assert.deepEqual(timeouts, [60000, 60000, 300000]);
  assert(requests.every(row => row.redirect === 'error' && row.body.model === 'configured' && row.body.reasoning_effort === 'low'));
});
