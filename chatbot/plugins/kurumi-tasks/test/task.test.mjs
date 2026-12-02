import {withAccess} from '../../../tests/access-control/fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import plugin from '../index.js';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-tasks-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const cfg = withAccess({channels: {'kurumi-qq': {stateDir: dir}}, agents: {entries: {researcher: {}}}});
  const factories = [];
  plugin.register({config: cfg, registerTool: (factory, options) => factories.push({factory, ...options})});
  const ctx = {agentId: 'main', senderIsOwner: true, requesterSenderId: cfg.channels['kurumi-qq'].ownerId,
    messageChannel: 'kurumi-qq', sessionKey: 'agent:main:kurumi-qq:direct:' + cfg.channels['kurumi-qq'].ownerId,
    assertInvocationCurrent: () => {}, getRuntimeConfig: () => cfg};
  return {dir, cfg, ctx, factories, make: c => factories[0].factory.create(c)};
}

test('Owner research tool refuses other users and sessions before effects', async t => {
  const {ctx, make} = setup(t);
  for (const patch of [{senderIsOwner: false}, {requesterSenderId: '9'}, {messageChannel: 'qqbot'},
    {sessionKey: 'agent:researcher:kurumi-task-123'}]) {
    await assert.rejects(make({...ctx, ...patch}).execute('x', {action: 'start', kind: 'research', task: 'check'}), /trusted owner/);
  }
});

test('Research run IDs require a saved matching research session', async t => {
  const {ctx, make, dir} = setup(t);
  const runId = 'a'.repeat(24), sessionKey = 'agent:researcher:kurumi-task-' + runId;
  await assert.rejects(make(ctx).execute('x', {action: 'status', runId, sessionKey}), /binding mismatch/);
  fs.writeFileSync(path.join(dir, 'task-receipts.jsonl'), JSON.stringify({action: 'start', kind: 'research',
    result: {runId, sessionKey: sessionKey.replace(/a$/, 'b')}}) + '\n');
  await assert.rejects(make(ctx).execute('x', {action: 'cancel', runId, sessionKey}), /binding mismatch/);
  for (const agent of ['worker', 'project-fusion', 'main']) {
    await assert.rejects(make(ctx).execute('x', {action: 'status', runId,
      sessionKey: `agent:${agent}:kurumi-task-${runId}`}), /Invalid task identity/);
  }
});

test('Only the research task is registered and listed; invalid starts never dispatch', async t => {
  const {ctx, cfg, make, dir, factories} = setup(t);
  assert.deepEqual(factories.map(row => row.name), ['kurumi_task']);
  const tool = make(ctx);
  assert.deepEqual(tool.parameters.properties.kind.enum, ['research']);
  assert.equal(Object.hasOwn(tool.parameters.properties, 'projectId'), false);
  for (const kind of [undefined, 'code']) {
    await assert.rejects(tool.execute('x', {action: 'start', kind, task: 'must never dispatch'}), /kind must be research/);
  }
  assert.equal(fs.existsSync(path.join(dir, 'task-receipts.jsonl')), false);
  const runId = 'a'.repeat(24), sessionKey = 'agent:researcher:kurumi-task-' + runId;
  fs.writeFileSync(path.join(dir, 'task-receipts.jsonl'), [
    {action: 'start', kind: 'research', at: 1, result: {runId, sessionKey}},
    {action: 'start', kind: 'code', at: 2, projectId: 'fusion', result: {runId: 'b'.repeat(24)}},
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.deepEqual(JSON.parse((await tool.execute('x', {action: 'list'})).content[0].text),
    {researchAvailable: true, recent: [{kind: 'research', at: 1, runId, sessionKey}]});
  await assert.rejects(tool.execute('x', {action: 'start', kind: 'research', task: ''}), /Task must be/);
  delete cfg.agents.entries.researcher;
  await assert.rejects(tool.execute('x', {action: 'start', kind: 'research', task: 'check'}), /Researcher unavailable/);
});
