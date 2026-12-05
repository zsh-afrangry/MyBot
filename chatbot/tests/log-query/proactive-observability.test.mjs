// Real WakeStore, synthetic metadata and offline CLI only; no production state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {WakeStore} from '../../packages/proactive-core/store.js';
import {readProactiveStats,readProactiveRunAudit,collectEvents,renderQuery,runCli} from '../../packages/log-query/index.js';
import {eventError} from '../../packages/log-query/log-query-views.mjs';

const hour = 3600000, day1 = Date.parse('2026-12-04T16:00:00Z'), day2 = day1+24*hour, now = day2+12*hour;
const privateText = 'PRIVATE_CHAT_SUBTITLE_DO_NOT_EXPORT', credential = 'sk-syntheticsecret123456789012345';
const scope = 'qq:user:900001';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'proactive-observability-'));
  const file = path.join(root,'state/proactive/proactive.sqlite'), store = new WakeStore(file);
  let closed = false;
  const close = () => { if (!closed) { store.close(); closed = true; } };
  t.after(() => { close(); fs.rmSync(root,{recursive:true,force:true}); });
  return {root,file,store,close};
}
function addRun(f, {id,at,status='completed',trigger='idle',tokens=0,message,reads=0}) {
  const binding = {subjectKey:scope,restraint:{ignoredWindowMs:2*hour},chat:privateText,apiKey:credential};
  f.store.claim({runId:id,eventKey:'event:'+id,binding,now:at,expires:at+60000,triggerKind:trigger});
  f.store.recordUsage(id,tokens);
  if (message) {
    const row = f.store.beginMessage(id,'notify',privateText,at+1000);
    f.store.recordMessageMetadata(row.message_key,{reason:message.reason,
      ...(message.card ? {sourceCard:{text:privateText,credential}} : {}),dayKey:new Date(at+8*hour).toISOString().slice(0,10)});
    f.store.messageReceipt(row.message_key,message.status === 'unknown' ? {status:'unknown'} : {status:'sent',messageId:'receipt:'+id});
    if (message.writeback) f.store.recordWritebackStatus(row.message_key,message.writeback);
    if (message.replied) f.store.db.prepare('UPDATE wake_message SET replied_at=? WHERE message_key=?').run(at+hour,row.message_key);
    // Private receipt/source-card contents must never be selected by readers.
    f.store.db.prepare('UPDATE wake_message SET receipt=? WHERE message_key=?').run(JSON.stringify({text:privateText,password:credential}),row.message_key);
  }
  for (let i=0;i<reads;i++) f.store.recordBilibiliSeen(scope,{videoId:'BV'+String(f.videoCounter=(f.videoCounter??0)+1).padStart(10,'0'),
    runId:id,dayKey:new Date(at+8*hour).toISOString().slice(0,10),seenAt:at+2000+i});
  if (status === 'delivered') { f.store.beginSend(id,at+3000,privateText); f.store.receipt(id,{status:'sent',messageId:'legacy:'+id}); }
  else if (status === 'unknown' || status === 'interrupted') f.store.db.prepare('UPDATE wake_run SET status=? WHERE run_id=?').run(status,id);
  else if (status !== 'running') f.store.finish(id,status);
  f.store.db.prepare('UPDATE wake_run SET receipt=? WHERE run_id=?').run(JSON.stringify({text:privateText,authorization:credential}),id);
}
function populated(t) {
  const f = fixture(t);
  f.store.invalidate(scope,{activityAt:day1-48*hour,paused:true,pausedUntil:day1-24*hour});
  addRun(f,{id:'old',at:day1-12*hour,status:'silent',tokens:5000000,reads:1});
  addRun(f,{id:'clean',at:day1+hour,tokens:4000000,message:{reason:'topic_impression_match',writeback:'injected',replied:true,card:true},reads:2});
  addRun(f,{id:'quiet',at:day1+5*hour,status:'silent',trigger:'fallback',tokens:2500000});
  addRun(f,{id:'legacy',at:day1+10*hour,status:'delivered',trigger:'manual',tokens:1500000,message:{reason:'todo_due_soon',writeback:'fallback'},reads:1});
  addRun(f,{id:'warn',at:day2+2*hour,tokens:9,message:{reason:'unfinished_topic',writeback:'injected'},reads:1});
  addRun(f,{id:'writeback-failed',at:day2+3*hour,tokens:15,message:{reason:'log_anomaly',writeback:'failed'}});
  addRun(f,{id:'failed',at:day2+5*hour,status:'failed',trigger:'manual',tokens:11,message:{reason:'log_anomaly',status:'unknown'}});
  addRun(f,{id:'cancel',at:day2+6*hour,status:'cancelled'});
  addRun(f,{id:'interrupt',at:day2+7*hour,status:'interrupted',trigger:'fallback',tokens:31});
  addRun(f,{id:'unknown',at:day2+8*hour,status:'unknown',trigger:'manual',tokens:100,message:{reason:'topic_impression_match',status:'unknown'},reads:1});
  addRun(f,{id:'future-trigger',at:day2+9*hour,trigger:'scheduled',tokens:2});
  addRun(f,{id:'future',at:now+12*hour,status:'silent',tokens:7000000,reads:1});
  addRun(f,{id:'active',at:day2+10*hour,status:'running',tokens:5});
  // Pause state is a raw observation, even after its expiry; the reader cannot
  // invoke WakeStore.isPaused() and silently update it.
  f.store.db.prepare('UPDATE wake_control SET paused=1,paused_until=? WHERE scope=?').run(now-hour,scope);
  const event = (runId,kind,data,offset=0) => ({at:new Date((runId==='clean'?day1+hour:day2+2*hour)+offset).toISOString(),
    source:'proactive',eventId:runId+':'+kind+':'+offset,kind,correlation:{runId,text:privateText,apiKey:credential},
    data:{...data,text:privateText,subtitles:privateText,password:credential,arguments:{text:privateText}},
    original:privateText,sourceRef:{path:privateText}});
  const cleanEvents = [
    event('clean','proactive.query',{kind:'todo',sourceId:'query:fixture',hash:'a'.repeat(64)},1000),
    event('clean','proactive.exploration',{tool:'web_search',sourceId:'public:fixture',status:'completed'},1500),
    event('clean','proactive.bilibili',{mode:'read',videoId:'BV0000000002',status:'read',remainingToday:4,remainingThisWake:1},2000),
    event('clean','proactive.record',{action:'put',id:'record:fixture',version:1},2500),
    event('clean','proactive.model',{durationMs:5000,usage:{input:3000000,output:1000000,total:4000000,text:privateText,apiKey:credential}},5000),
    event('clean','proactive.delivery',{key:'proactive:clean:notify',status:'delivered',reason:'topic_impression_match',hasSourceCard:true},6000),
    event('clean','proactive.writeback',{key:'proactive:clean:notify',status:'injected',attempts:1},7000),
    event('clean','proactive.run',{status:'completed',messages:[{key:'proactive:clean:notify',status:'delivered',text:privateText}],reason:null},8000),
  ];
  fs.writeFileSync(path.join(path.dirname(f.file),'trace.jsonl.1'),JSON.stringify(cleanEvents[0])+'\n');
  fs.writeFileSync(path.join(path.dirname(f.file),'trace.jsonl'),[
    ...cleanEvents, // Duplicate rotated event IDs count once in run audit.
    event('warn','proactive.query',{kind:'logs',status:'failed',code:'wake_query_failed'},1000),
    event('warn','proactive.notify_blocked',{reason:'broadcast_buffer',notifyReason:'unfinished_topic'},2000),
    event('legacy','proactive.writeback',{key:'proactive:legacy:notify',status:'fallback',attempts:4}),
    event('writeback-failed','proactive.writeback',{key:'proactive:writeback-failed:notify',status:'failed',attempts:4}),
    event('other-run','proactive.query',{kind:'todo',status:'failed'}),
  ].map(JSON.stringify).join('\n')+'\n');
  return f;
}
function snapshotFiles(root) {
  return Object.fromEntries(fs.readdirSync(root,{recursive:true,withFileTypes:true}).filter(entry=>entry.isFile()).map(entry=>{
    const file = path.join(entry.parentPath,entry.name);
    return [path.relative(root,file),{content:fs.readFileSync(file).toString('hex'),mtime:fs.statSync(file).mtimeMs}];
  }));
}
function cli(t, root, args) {
  const printed = [], mock = t.mock.method(console,'log',value=>printed.push(value));
  try { assert.equal(runCli(['--runtime-root',root,...args],now),0); } finally { mock.mock.restore(); }
  return printed.join('\n');
}
function privateFree(value) {
  const text = JSON.stringify(value);
  for (const secret of [privateText,credential,'subtitles','password','authorization']) assert(!text.includes(secret),secret);
}

test('missing proactive DB stays missing and returns complete zero/null stats without creating paths',t=>{
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'proactive-missing-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const missing = path.join(root,'missing-runtime');
  const result = readProactiveStats(missing,{nowMs:now});
  assert.equal(result.available,false); assert.deepEqual(result.runs,[]); assert.equal(result.stats.totalWakes,0);
  assert.equal(result.summary.replyRate,null); assert.deepEqual(result.daily,[]); assert.deepEqual(result.recentRuns,[]);
  const audit = readProactiveRunAudit(missing,'absent');
  assert.equal(audit.available,false); assert.equal(audit.run,null); assert.equal(audit.verdict.status,'warn');
  assert.deepEqual(fs.readdirSync(root),[]);
  assert.equal(JSON.parse(cli(t,missing,['--since','all','--proactive-stats','--json'])).available,false);
  assert(!fs.existsSync(missing));
});

test('stats are exact across statuses, triggers, 8M token usage, messages, Bilibili and Shanghai days',t=>{
  const f = populated(t); f.close(); const before = snapshotFiles(f.root);
  const result = readProactiveStats(f.root,{fromMs:day1,toMs:now,nowMs:now});
  assert.equal(result.available,true);
  assert.deepEqual(result.control,{paused:true,pausedUntil:now-hour,lastActivityAt:day1-48*hour});
  assert.deepEqual(result.summary,{
    totalWakes:11,wakesByStatus:{silent:1,completed:4,delivered:1,failed:1,cancelled:1,interrupted:1,unknown:2},
    wakesByTrigger:{idle:5,fallback:2,manual:3,scheduled:1},totalNotifies:6,deliveredNotifies:4,repliedNotifies:1,replyRate:0.25,
    ignoredStreak:3,totalTokens:8000173,bilibiliReads:5,writebackByStatus:{injected:2,fallback:1,failed:1,pending:2},
    notifyByReason:{topic_impression_match:2,todo_due_soon:1,unfinished_topic:1,log_anomaly:2},
  });
  assert.deepEqual(result.daily,[
    {dayKey:'2026-12-05',wakes:3,notifies:2,delivered:2,replied:1,tokens:8000000,bilibiliReads:3},
    {dayKey:'2026-12-06',wakes:8,notifies:4,delivered:2,replied:0,tokens:173,bilibiliReads:2},
  ]);
  assert.deepEqual(result.recentRuns[0],{runId:'active',eventKey:'event:active',triggerKind:'idle',status:'running',reason:null,
    created:day2+10*hour,usageTokens:5,dayKey:'2026-12-06',messages:[],bilibiliReads:0});
  const clean = result.recentRuns.find(run=>run.runId==='clean');
  assert.equal(clean.bilibiliReads,2); assert.deepEqual(clean.messages,[{messageKey:'proactive:clean:notify',status:'delivered',reason:'topic_impression_match',
    repliedAt:day1+2*hour,writebackStatus:'injected',hasSourceCard:true}]);
  privateFree(result); assert.deepEqual(snapshotFiles(f.root),before);
});

test('time bounds are inclusive and each event uses its own timestamp; timezone is configurable',t=>{
  const f = fixture(t), at = day1-1000;
  addRun(f,{id:'boundary',at,message:{reason:'log_anomaly',writeback:'injected'},reads:1}); f.close();
  const result = readProactiveStats(f.root,{fromMs:day1,toMs:day1+1000,nowMs:now,timeZone:'UTC'});
  assert.equal(result.summary.totalWakes,0); assert.equal(result.summary.totalNotifies,1); assert.equal(result.summary.bilibiliReads,1);
  assert.deepEqual(result.daily,[{dayKey:'2026-12-04',wakes:0,notifies:1,delivered:1,replied:0,tokens:0,bilibiliReads:1}]);
  assert.equal(readProactiveStats(f.root,{fromMs:day1,toMs:day1,nowMs:now}).summary.totalNotifies,1);
  assert.throws(()=>readProactiveStats(f.root,{fromMs:now,toMs:day1}),/time range/);
  assert.throws(()=>readProactiveStats(f.root,{timeZone:'invalid/timezone'}),RangeError);
});

test('ignored streak uses history outside reporting window, skips unexpired responses and resets on owner activity',t=>{
  const f = populated(t);
  // The active lease is completed before adding another message.
  f.store.finish('active','silent');
  addRun(f,{id:'pending-reply',at:now-hour,message:{reason:'log_anomaly',writeback:'injected'}});
  f.close();
  const result = readProactiveStats(f.root,{fromMs:now,toMs:now,nowMs:now});
  assert.equal(result.summary.totalNotifies,0); assert.equal(result.summary.replyRate,null); assert.equal(result.summary.ignoredStreak,3);
  const reset = new WakeStore(f.file);
  try { reset.invalidate(scope,{activityAt:now}); } finally { reset.close(); }
  assert.equal(readProactiveStats(f.root,{nowMs:now}).summary.ignoredStreak,0);
});

test('recent runs are limited to 20, sorted newest first, and total counts retain older runs',t=>{
  const f = fixture(t);
  for(let i=0;i<25;i++) addRun(f,{id:'run-'+i,at:day1+i*60000,status:'silent'});
  f.close(); const result = readProactiveStats(f.root,{nowMs:now});
  assert.equal(result.summary.totalWakes,25); assert.equal(result.recentRuns.length,20);
  assert.equal(result.recentRuns[0].runId,'run-24'); assert.equal(result.recentRuns.at(-1).runId,'run-5');
});

test('run audit merges metadata-only SQLite and rotated trace evidence with clean/warn/failed verdicts',t=>{
  const f = populated(t); f.close(); const before = snapshotFiles(f.root);
  const clean = readProactiveRunAudit(f.root,'clean');
  assert.equal(clean.available,true); assert.deepEqual(clean.verdict,{status:'clean',reasons:[]});
  assert.equal(clean.events.length,8); assert.equal(clean.events[0].kind,'proactive.query');
  assert.equal(clean.run.durationMs,8000); assert.equal(clean.run.modelDurationMs,5000); assert.equal(clean.run.usageTokens,4000000);
  assert.deepEqual(clean.events.find(event=>event.kind==='proactive.model').data,{durationMs:5000,usage:{input:3000000,output:1000000,total:4000000}});
  assert.equal(clean.bilibiliReads.length,2); assert.equal(clean.messages[0].hasSourceCard,true);
  assert.deepEqual(readProactiveRunAudit(f.root,'legacy').verdict,{status:'warn',reasons:['writeback_fallback']});
  assert.deepEqual(readProactiveRunAudit(f.root,'warn').verdict,{status:'warn',reasons:['query_failed','notify_blocked']});
  for(const [id,reason] of [['failed','run_failed'],['interrupt','run_interrupted'],['unknown','delivery_unknown'],['writeback-failed','writeback_failed']]) {
    const audit = readProactiveRunAudit(f.root,id);
    assert.equal(audit.verdict.status,'failed',id); assert(audit.verdict.reasons.includes(reason)); privateFree(audit);
  }
  assert.equal(readProactiveRunAudit(f.root,'quiet').verdict.status,'clean');
  assert.deepEqual(readProactiveRunAudit(f.root,'absent').verdict,{status:'warn',reasons:['run_not_found']});
  privateFree(clean); assert.deepEqual(snapshotFiles(f.root),before);
});

test('CLI exposes stats, audit, concise text and proactive execution tree without private content',t=>{
  const f = populated(t); f.close(); const before = snapshotFiles(f.root);
  const stats = JSON.parse(cli(t,f.root,['--since','all','--proactive-stats','--json']));
  assert.equal(stats.summary.totalWakes,12); assert.equal(stats.summary.totalTokens,13000173);
  const audit = JSON.parse(cli(t,f.root,['--proactive-run','clean','--json','--full-content','--expand']));
  assert.equal(audit.verdict.status,'clean'); assert.equal(audit.run.triggerKind,'idle');
  assert.match(cli(t,f.root,['--since','all','--proactive-stats']),/13000173/);
  assert.match(cli(t,f.root,['--proactive-run','clean']),/clean/);
  const tree = JSON.parse(cli(t,f.root,['--since','all','--source','proactive','--tree','--json','--full-content']));
  assert.equal(tree.nodes[0].id,'business:proactive'); assert.equal(tree.nodes[0].executions,5); assert.equal(tree.unassignedEvents,0);
  const runs = JSON.parse(cli(t,f.root,['--since','all','--source','proactive','--tree','--node-id','business:proactive','--json']));
  const root = runs.nodes.find(node=>node.runId==='clean');
  assert.equal(root.status,'completed'); assert.equal(root.metadata.usageTokens,4000000); assert.equal(root.durationMs,8000);
  assert.equal(root.metadata.queries,1);
  const children = JSON.parse(cli(t,f.root,['--since','all','--source','proactive','--tree','--execution-id','proactive:clean','--node-id',root.id,'--json']));
  assert(children.nodes.some(node=>node.name==='proactive.query')); assert(children.nodes.every(node=>node.parentId===root.id));
  assert.equal(new Set(runs.nodes.map(node=>node.runId)).size,5);
  const events = collectEvents({runtimeRoot:f.root,from:0,to:now,sources:['proactive'],fullContent:true,expand:true});
  privateFree(events); privateFree([stats,audit,tree,runs,children]);
  const errors = renderQuery(events,{errors:true,from:0,to:now}).json;
  assert.equal(errors.counts.wake_writeback_failed,1); assert.equal(errors.counts.wake_writeback_fallback,1);
  assert.deepEqual(eventError({source:'proactive',kind:'proactive.writeback',data:{status:'failed'}}),{type:'business_error',code:'wake_writeback_failed'});
  assert.throws(()=>cli(t,f.root,['--proactive-stats','--tree']),/只能选择/);
  assert.throws(()=>cli(t,f.root,['--proactive-stats','--proactive-run','clean']),/只能选择/);
  assert.throws(()=>cli(t,f.root,['--proactive-stats','--contains','ignored']),/Invalid proactive query/);
  assert.deepEqual(snapshotFiles(f.root),before);
});

test('live WAL reads preserve database, WAL and SHM bytes and timestamps, including an in-process WakeStore writer',t=>{
  const f = fixture(t);
  addRun(f,{id:'live',at:day1,tokens:8000000,status:'silent'});
  const before = snapshotFiles(f.root);
  const stats = readProactiveStats(f.root,{nowMs:now});
  assert.equal(stats.summary.totalTokens,8000000); assert.equal(stats.summary.totalWakes,1);
  assert.equal(readProactiveRunAudit(f.root,'live').verdict.status,'clean');
  assert.deepEqual(snapshotFiles(f.root),before);
});

test('unreadable/corrupt trace evidence warns and cannot turn an incomplete audit into clean',t=>{
  const f = fixture(t); addRun(f,{id:'quiet',at:day1,status:'silent'}); f.close();
  fs.writeFileSync(path.join(path.dirname(f.file),'trace.jsonl'),'{broken\n');
  assert.deepEqual(readProactiveRunAudit(f.root,'quiet').verdict,{status:'warn',reasons:['trace_record_invalid']});
});

test('each SQLite connection enforces query_only, a 2000ms busy timeout and rejects writes',t=>{
  const f = fixture(t); addRun(f,{id:'readonly',at:day1,status:'silent'}); f.close();
  const prepare = DatabaseSync.prototype.prepare;
  let connections = 0;
  const checked = new WeakSet(), mock = t.mock.method(DatabaseSync.prototype,'prepare',function(sql) {
    if (!checked.has(this)) {
      checked.add(this); connections++;
      assert.equal(prepare.call(this,'PRAGMA query_only').get().query_only,1);
      assert.equal(prepare.call(this,'PRAGMA busy_timeout').get().timeout,2000);
      assert.throws(()=>this.exec('UPDATE wake_control SET paused=0'),/readonly/u);
    }
    return prepare.call(this,sql);
  });
  try {
    readProactiveStats(f.root,{nowMs:now}); readProactiveRunAudit(f.root,'readonly');
    assert.equal(connections,2);
  } finally { mock.mock.restore(); }
});
