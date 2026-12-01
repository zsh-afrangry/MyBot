import assert from 'node:assert/strict';
import test from 'node:test';
import {withHostControl} from './host-config.mjs';

test('temporary QQ fixtures declare Workshop policy without expanding agent or plugin grants', () => {
  const config = {
    meta: {lastTouchedVersion: 'fixture', migrations: {modelPolicyAllowlist: true}},
    agents: {entries: {main: {tools: {allow: ['fixture_tool'], deny: ['read', 'exec']}}}},
    plugins: {allow: ['kurumi-qq'], load: {paths: ['/fixture/chatbot/plugins/kurumi-qq']},
      entries: {'kurumi-qq': {enabled: true}}},
  };
  const agents = structuredClone(config.agents);
  assert.equal(withHostControl(config, '/fixture'), config);
  assert.deepEqual(config.meta, {lastTouchedVersion: 'fixture',
    migrations: {modelPolicyAllowlist: true, skillWorkshopPlugin: true}});
  assert.deepEqual(config.plugins.entries['skill-workshop'], {enabled: false});
  assert.deepEqual(config.plugins.allow, ['kurumi-qq', 'kurumi-host-control']);
  assert.deepEqual(config.plugins.load.paths, ['/fixture/chatbot/plugins/kurumi-qq', '/fixture/chatbot/plugins/kurumi-host-control']);
  assert.deepEqual(config.agents, agents);
  const once = structuredClone(config);
  withHostControl(config, '/fixture');
  assert.deepEqual(config, once);
});

test('fixtures without active QQ remain untouched', () => {
  const config = {plugins: {entries: {'kurumi-qq': {enabled: false}}}};
  const before = structuredClone(config);
  assert.equal(withHostControl(config, '/fixture'), config);
  assert.deepEqual(config, before);
});
