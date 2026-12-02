// Thin adapter: native Host sessions own research execution, status, cancellation and delivery.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {callGatewayTool} from 'openclaw/plugin-sdk/agent-harness-runtime';
import {authorizedOwner as authorized} from '../../packages/access-control/index.js';

const json = result => ({content: [{type: 'text', text: JSON.stringify(result)}]});
const sessionKeyPattern = /^agent:researcher:kurumi-task-[a-f0-9]{24}$/;

export default {id: 'kurumi-tasks', name: 'Kurumi native research sessions', register(api) {
  api.registerTool({contextVersion: 2, create: ctx => ({
    name: 'kurumi_task', label: 'Background research task',
    description: '启动论文研究后台任务（start须kind=research），或list/status/cancel研究任务。主聊天可继续；Host完成后回到本人QQ。保留返回的真实runId/sessionKey供查询或取消。',
    parameters: {type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: {type: 'string', enum: ['list', 'start', 'status', 'cancel']},
      kind: {type: 'string', enum: ['research']}, task: {type: 'string'},
      sessionKey: {type: 'string'}, runId: {type: 'string'},
    }},
    async execute(callId, args, signal) {
      const cfg = ctx.getRuntimeConfig?.() ?? api.config;
      if (!authorized(ctx, cfg, args.action === 'start' ? 'tasks.research' : 'tasks.read')) {
        throw Error('Task requires trusted owner private context');
      }
      ctx.assertInvocationCurrent();
      signal?.throwIfAborted();
      if (!['list', 'start', 'status', 'cancel'].includes(args.action)) throw Error('Unknown task action');
      if (args.action === 'start' && args.kind !== 'research') throw Error('Task kind must be research');
      const receiptFile = cfg.channels['kurumi-qq'].stateDir + '/task-receipts.jsonl';
      const saved = fs.existsSync(receiptFile) ? fs.readFileSync(receiptFile, 'utf8').trim().split('\n')
        .filter(Boolean).map(JSON.parse).filter(row => row.kind === 'research') : [];
      const call = (method, params) => {
        ctx.assertInvocationCurrent();
        return callGatewayTool(method, {timeoutMs: 15000}, params,
          {signal, dispatchAuthority: {version: 2, kind: 'run', assertCurrent: ctx.assertInvocationCurrent}});
      };
      if (args.action === 'list') return json({researchAvailable: !!cfg.agents?.entries?.researcher,
        recent: saved.filter(row => row.action === 'start').slice(-10).map(row => ({kind: row.kind, at: row.at, ...row.result}))});
      let result;
      if (args.action === 'start') {
        if (typeof args.task !== 'string' || !args.task.trim() || args.task.length > 8000) throw Error('Task must be 1–8000 characters');
        if (!cfg.agents?.entries?.researcher) throw Error('Researcher unavailable');
        const key = createHash('sha256').update(ctx.sessionId + ':' + callId).digest('hex').slice(0, 24);
        result = await call('agent', {agentId: 'researcher', sessionKey: `agent:researcher:kurumi-task-${key}`,
          message: args.task, deliver: true, replyChannel: 'kurumi-qq',
          replyTo: 'user:' + cfg.channels['kurumi-qq'].ownerId, replyAccountId: 'default',
          idempotencyKey: key, timeout: 600});
      } else {
        if (!sessionKeyPattern.test(args.sessionKey ?? '')
          || !/^(?:[a-f0-9]{24}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.test(args.runId ?? '')) {
          throw Error('Invalid task identity');
        }
        if (!saved.some(row => row.action === 'start' && row.result?.runId === args.runId && row.result?.sessionKey === args.sessionKey)) {
          throw Error('Task run/session binding mismatch');
        }
        result = args.action === 'status' ? await call('agent.wait', {runId: args.runId, timeoutMs: 0})
          : await call('chat.abort', {sessionKey: args.sessionKey, runId: args.runId});
      }
      fs.appendFileSync(receiptFile, JSON.stringify({at: Date.now(), action: args.action, kind: 'research', result}) + '\n', {mode: 0o600});
      return json(result);
    },
  })}, {name: 'kurumi_task', optional: true});
}};
