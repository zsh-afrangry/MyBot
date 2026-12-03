// Helpers for isolated conversations. Credentials and tool payloads stay in memory.
import fs from 'node:fs';
import path from 'node:path';
import {applyPersonaFile, ownerWorkspaceSkills, personaFiles} from '../../../scripts/fusion/lib/persona-workspaces.mjs';

export function configuredModel(repo) {
  const config = JSON.parse(fs.readFileSync(path.join(repo, 'config/runtime.config.json'), 'utf8'));
  const primary = config.agents.entries.main.model?.primary ?? config.agents.defaults.model.primary;
  const [providerId, modelId] = primary.split('/'), provider = config.models.providers[providerId];
  const url = new URL(provider.baseUrl);
  if (url.origin !== 'https://api.deepseek.com' || url.username || url.password || url.search || url.hash || !modelId) {
    throw Error('unsupported_model_endpoint');
  }
  const env = JSON.parse(fs.readFileSync('/home/afrangry/.openclaw-fusion/runtime-env.json', 'utf8'));
  const key = env[provider.apiKey?.id];
  if (typeof key !== 'string' || !key) throw Error('model_credential_unavailable');
  const spec = provider.models.find(row => row.id === modelId);
  if (!spec) throw Error('configured_model_missing');
  return {primary, modelId, url: url.href.replace(/\/$/u, '') + '/chat/completions', key,
    maxTokens: spec.maxTokens, contextWindow: spec.contextWindow, reasoning: spec.reasoning === true};
}

export async function relayConfiguredModel(upstream, request, reply, {maxTokens = 2000, timeoutMs = 60000} = {}) {
  const response = await fetch(upstream.url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + upstream.key},
    body: JSON.stringify({...request, model: upstream.modelId, max_tokens: maxTokens, temperature: 0}),
  });
  if (!response.ok) throw Error('Configured model HTTP ' + response.status);
  reply.writeHead(200, {'Content-Type': response.headers.get('content-type') ?? 'application/json'});
  for await (const chunk of response.body) reply.write(chunk);
  reply.end();
}

export function syntheticPersona({repo, root, config, policy, userFile}) {
  const source = path.join(root, 'persona-source');
  const put = (file, bytes) => {
    fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    fs.writeFileSync(file, bytes, {mode: 0o600});
  };
  const {identityName, roleFile} = JSON.parse(fs.readFileSync(path.join(repo, 'config/persona.json'), 'utf8'));
  put(path.join(source, 'config/persona.json'), JSON.stringify({identityName, roleFile, userFile,
    agentsIntro: '你正在协助合成测试用户。'}));
  put(path.join(source, 'config/access-control.json'), JSON.stringify(policy));
  put(path.join(source, 'config/runtime.config.json'), JSON.stringify(config));
  for (const file of [roleFile, 'scripts/fusion/templates/AGENTS.md', 'scripts/fusion/templates/MEMBER_AGENTS.md']) {
    put(path.join(source, file), fs.readFileSync(path.join(repo, file)));
  }
  for (const [name, text] of ownerWorkspaceSkills(repo)) put(path.join(source, 'skills', name, 'SKILL.md'), text);
  for (const [file, text] of personaFiles(source, root).files) applyPersonaFile(file, text);
}

export function observedToolCall({name, arguments: payload}) {
  let args;
  try {args = JSON.parse(payload);} catch {args = {};}
  if (name === 'dispatch_action' && typeof args?.id === 'string') {
    const tool = /^openclaw:[^:]+:([^:]+)$/u.exec(args.id)?.[1] ?? args.id;
    return {tool, args: args.args ?? {}};
  }
  return {tool: name, args: args ?? {}};
}

export function findObservedToolResult(results, tool, identifiers) {
  return results.findLast(row => row.tool === tool
    && Object.entries(identifiers ?? {}).every(([key, value]) => row.args?.[key] === value));
}

// A confirmation may identify a proposal through the host's presentation
// focus, so correlate the returned grant rather than the model's arguments.
export function observedAuthorization(results, {domain, proposalId, payloadHash}) {
  return results.some(row => row.tool === 'personal_confirmation' && row.args?.action === 'confirm'
    && row.args.domain === domain && row.value?.ok === true
    && (row.value.results ?? [row.value]).some(grant => grant.ok === true && grant.status === 'authorized'
      && grant.domain === domain && grant.proposalId === proposalId && grant.payloadHash === payloadHash));
}

// Only unwrap a complete matching external boundary. Headers are metadata, never JSON.
export function unwrapObservedResult(content) {
  let value = content;
  for (let i = 0; i < 12; i++) {
    if (typeof value === 'string') {
      const boundary = /<<<EXTERNAL_UNTRUSTED_CONTENT id="([a-zA-Z0-9_-]+)">>>\n([\s\S]*?)\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="\1">>>/u.exec(value);
      if (boundary) value = boundary[2].replace(/^Source:[^\n]*\n(?:Task:[^\n]*\n)?---\n/u, '');
      try {value = JSON.parse(value); continue;} catch {return value;}
    }
    if (Array.isArray(value) && value.length === 1) {value = value[0].text; continue;}
    if (value?.result) {value = value.result; continue;}
    if (value?.content?.length === 1) {value = value.content[0].text; continue;}
    return value;
  }
  throw Error('tool_result_unwrap_failed');
}

export function observeToolResults() {
  const calls = new Map(), seen = new Set();
  return (messages, results) => {
    for (const message of messages) for (const call of message.tool_calls ?? []) {
      calls.set(call.id, observedToolCall(call.function));
    }
    for (const message of messages) {
      const id = message.tool_call_id;
      if (message.role !== 'tool' || !id || seen.has(id) || !calls.has(id)) continue;
      seen.add(id);
      const value = unwrapObservedResult(message.content);
      results.push({...calls.get(id), value});
    }
  };
}
