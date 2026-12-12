// Fixed CLI adapter; complete authorized log content, no shell or caller-supplied roots.
import {spawn} from 'node:child_process';
import {QQ_ID} from '../../packages/access-control/index.js';
import {LogQueryError, logQueryRunner} from './policy.js';
export function cliArguments(config, q, {ownerId} = {}) {
  // The host captures plugin modules outside the source tree. Only the trusted
  // deployment root locates this fixed backend; import.meta.url cannot do so.
  // Fit the actual text weight as well as bytes. Leave room below the host's
  // minimum 16k live text cap and this plugin's 24KiB final envelope cap.
  const args = [logQueryRunner(config.backendRoot),'--runtime-root',config.runtimeRoot,'--json'];
  if (q.view === 'daily-feedback') {
    args.push('--daily-feedback', q.broadcast, '--scheduled-at', q.scheduledAt);
    if (q.cronJobId) args.push('--cron-job-id', q.cronJobId);
    return args;
  }
  args.push('--from',q.from,'--to',q.to,'--output-bytes','18000','--output-chars','12000');
  if (q.view === 'qq-messages' || q.view === 'qq-evidence') {
    const evidence = q.view === 'qq-evidence';
    const peer = q.peer ?? ownerId;
    if (typeof peer !== 'string' || !QQ_ID.test(peer) || evidence && peer!==ownerId) throw new LogQueryError('invalid_query');
    args.push(evidence?'--qq-evidence':'--qq-messages',`--peer=${peer}`,'--limit',String(q.limit),'--offset',String(q.offset));
    for (const [key,flag] of [['direction','--direction'],['messageId','--message-id'],['eventRef','--event-ref'],['contentOffset','--content-offset'],['contentHash','--content-hash']]) {
      if (q[key] !== undefined) args.push(`${flag}=${q[key]}`);
    }
    return args;
  }
  if (q.view === 'interactions') {
    if (typeof ownerId !== 'string' || !QQ_ID.test(ownerId) || q.peer === ownerId) throw new LogQueryError('invalid_query');
    args.push(`--interactions-for=${ownerId}`,'--limit',String(q.limit),'--offset',String(q.offset));
    for (const [key,flag] of [['peer','--peer'],['direction','--direction'],['eventRef','--event-ref'],['contentOffset','--content-offset'],['contentHash','--content-hash']]) if (q[key] !== undefined) args.push(`${flag}=${q[key]}`);
    if (q.expand) args.push('--expand');
    return args;
  }
  args.push('--snowluma-root',config.snowlumaRoot,'--full-content','--show-known');
  for (const source of q.sources) args.push('--source',source);
  for (const domain of q.domains ?? []) args.push('--domain',domain);
  for (const channel of q.channels ?? []) args.push('--channel',channel);
  for (const [key,flag] of [['runId','--run-id'],['messageId','--message-id'],['kind','--kind'],['eventRef','--event-ref'],['eventKey','--event-key'],['cronJobId','--cron-job-id'],['code','--code'],['nodeId','--node-id'],['executionId','--execution-id'],['detail','--detail']]) if (q[key] !== undefined) args.push(`${flag}=${q[key]}`);
  for (const [key,flag] of [['contains','--contains'],['search','--search'],['keywordMode','--keyword-mode'],['minSeverity','--min-severity'],['order','--order'],['minDurationMs','--min-duration'],['bucket','--bucket'],['contextBefore','--context-before'],['contextAfter','--context-after'],['contentOffset','--content-offset'],['contentHash','--content-hash']]) if(q[key] !== undefined)args.push(`${flag}=${q[key]}`);
  for (const keyword of q.keywords ?? []) args.push(`--keyword=${keyword}`);
  for (const excluded of q.excludeKeywords ?? []) args.push(`--exclude-keyword=${excluded}`);
  for (const level of q.levels ?? []) args.push(`--level=${level}`);
  for (const severity of q.severities ?? []) args.push(`--severity=${severity}`);
  for (const tool of q.tools ?? []) args.push(`--tool=${tool}`);
  for (const [key,flag] of [['noText','--no-text'],['expand','--expand'],['raw','--raw']]) if(q[key])args.push(flag);
  if (q.view === 'stats') args.push('--stats');
  else if(q.view==='tree')args.push('--tree','--limit',String(q.limit),'--offset',String(q.offset));
  else { args.push('--limit',String(q.limit),'--offset',String(q.offset)); if (q.view === 'errors') args.push('--errors');if(q.view==='overview')args.push('--overview'); }
  return args;
}
export function readQuery(config, q, {signal, ownerId, timeoutMs = 10000, maxBytes = 512 * 1024} = {}) {
  signal?.throwIfAborted();
  const args = cliArguments(config,q,{ownerId});
  return new Promise((resolve,reject) => {
    let child, timer, forceTimer, failure, bytes=0; const chunks=[], errors=[];
    const stop = code => {
      failure ??= new LogQueryError(code);
      child?.kill('SIGTERM');
      forceTimer ??= setTimeout(() => child?.kill('SIGKILL'),500);
      forceTimer.unref();
    };
    const abort = () => stop('cancelled');
    const finish = (error,result) => {
      clearTimeout(timer); clearTimeout(forceTimer); signal?.removeEventListener('abort',abort);
      error ? reject(error) : resolve(result);
    };
    try {
      child = spawn(process.execPath,args,{cwd:config.backendRoot,shell:false,stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH ?? '',TZ:'Asia/Shanghai',NODE_NO_WARNINGS:'1'}});
    } catch { finish(new LogQueryError('query_failed')); return; }
    signal?.addEventListener('abort',abort,{once:true}); if (signal?.aborted) abort();
    timer = setTimeout(() => stop('timeout'),timeoutMs); timer.unref();
    const consume = (chunk,keep) => {
      bytes += chunk.length;
      if (bytes > maxBytes) stop('output_limit');
      else if (!failure) (keep ? chunks : errors).push(chunk);
    };
    child.stdout.on('data',b => consume(b,true)); child.stderr.on('data',b => consume(b,false));
    child.once('error',error => {failure ??= new LogQueryError('query_failed',{phase:'spawn',code:error.code,message:error.message});});
    child.once('close',code => {
      if (failure) return finish(failure);
      if (code !== 0) return finish(new LogQueryError('query_failed',{phase:'query',exitCode:code,stderr:Buffer.concat(errors).toString('utf8')}));
      try { finish(null,JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { finish(new LogQueryError('invalid_response')); }
    });
  });
}
