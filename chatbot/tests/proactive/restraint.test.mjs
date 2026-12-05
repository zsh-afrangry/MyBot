// Deterministic Shanghai clocks and disposable SQLite; no model, network or production I/O.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {WakeStore} from '../../packages/proactive-core/store.js';
import {createWakeAuthority} from '../../packages/proactive-core/authority.js';
import {binding,DEFAULT_RESTRAINT_POLICY as policy,NOTIFY_REASONS,restraintPolicy,shanghaiDateKey,nextShanghaiMorningMs,
  isWithinBroadcastBuffer,evaluateWakeEligibility,evaluateNotifyEligibility,validateNotifyReason,validateSourceCard} from '../../packages/proactive-core/policy.js';

const hour=3600000,day=24*hour,scope='qq:user:100001';
const at=(clock,date='2026-12-06')=>Date.parse(`${date}T${clock}:00+08:00`);
const night={startMinute:60,endMinute:540,timeZone:'Asia/Shanghai',activityMaxAgeMs:900000};
const selected=()=>binding({enabled:true,role:'owner',subjectKey:scope,policyRevision:1,agentId:'main',sessionKey:'agent:main:kurumi-proactive:100001',
  sessionId:'fixture',generation:0,notifyEnabled:true,tools:['kurumi_proactive'],route:{channel:'kurumi-qq',accountId:'default',to:'user:100001'},night});
const snapshot=(patch={})=>({paused:false,tokensToday:0,wakesToday:0,notifiesToday:0,effectiveMaxNotifiesToday:2,ignoredStreak:0,
  lastActivityAt:at('08:00'),lastWakeAt:null,lastDeliveredAt:null,wokenForCurrentIdle:false,...patch});
const wake=(patch={},now=at('10:00'),restraint=policy)=>evaluateWakeEligibility({snapshot:snapshot(patch),now,night,restraint});
const notify=(patch={},now=at('10:00'),restraint=policy)=>evaluateNotifyEligibility({snapshot:snapshot(patch),now,night,restraint});
function fixture(t) {
  const root=fs.mkdtempSync(os.tmpdir()+'/kurumi-restraint-'),store=new WakeStore(root+'/wake.sqlite');let seq=0;
  t.after(()=>{store.close();fs.rmSync(root,{recursive:true,force:true});});
  const run=(created,{status='silent',triggerKind='idle',tokens=0,model=false}={})=>{
    const id='run-'+ ++seq;store.claim({runId:id,eventKey:id,binding:selected(),now:created,expires:created+300000,triggerKind});
    if(model)store.recordModelStarted(id,created);store.recordUsage(id,tokens);
    store.db.prepare('UPDATE wake_run SET status=? WHERE run_id=?').run(status,id);return id;
  };
  const message=(created,{replyAt,status='delivered',reason='unfinished_topic'}={})=>{
    const id=run(created,{status:'running'}),row=store.beginMessage(id,'call','hash',created);
    store.recordMessageMetadata(row.message_key,{reason,sourceCard:{topic:'synthetic'},dayKey:shanghaiDateKey(created)});
    if(status!=='sending')store.messageReceipt(row.message_key,status==='delivered'?{status:'sent',messageId:id}:{status:'unknown'});
    if(replyAt!==undefined)store.db.prepare('UPDATE wake_message SET replied_at=? WHERE message_key=?').run(replyAt,row.message_key);
    store.finish(id,'completed');return row.message_key;
  };
  return {root,store,run,message};
}

test('safe policy defaults are immutable, independently normalized and part of the binding',()=>{
  assert(Object.isFrozen(policy));assert(Object.isFrozen(policy.broadcastSlots));assert(Object.isFrozen(NOTIFY_REASONS));
  assert.deepEqual(selected().restraint,policy);const copy=restraintPolicy();copy.broadcastSlots.pop();assert.equal(policy.broadcastSlots.length,3);
  assert.equal(policy.dailyTokenBudget,8_000_000);assert.equal(policy.idleMinMs,120*60000);
  for(const value of [null,[],{unknown:1},{dailyTokenBudget:0},{idleMinMs:1.2},{maxNotifiesPerDay:-1},
    {broadcastSlots:['24:00']},{broadcastSlots:['00:00','00:00']},{lowReplyRateThreshold:1.1},{broadcastBufferMinutes:721},
    {fallbackSilenceMs:1}])assert.throws(()=>restraintPolicy(value),/invalid_restraint_policy/);
  assert.throws(()=>binding({...selected(),restraint:{dailyTokenBudget:-1}}),/invalid_restraint_policy/);
});

test('Shanghai date/morning do not use host timezone; next morning is strictly later',()=>{
  assert.equal(shanghaiDateKey(Date.parse('2026-12-05T16:00:00Z')),'2026-12-06');
  assert.equal(shanghaiDateKey(Date.parse('2026-12-05T15:59:59Z')),'2026-12-05');
  assert.equal(nextShanghaiMorningMs(at('08:59')),at('09:00'));
  assert.equal(nextShanghaiMorningMs(at('09:00')),at('09:00','2026-12-07'));
  assert.equal(nextShanghaiMorningMs(at('23:30','2026-12-31')),at('09:00','2027-01-01'));
  assert.equal(nextShanghaiMorningMs(Date.parse('2026-12-06T09:00:00Z'),9,'UTC'),Date.parse('2026-12-07T09:00:00Z'));
});

test('wake hard gates have priority: pause, quiet hours, 8M tokens, 4 wakes',()=>{
  assert.deepEqual(wake({paused:true,tokensToday:8_000_000},at('03:00')),{allow:false,reason:'paused'});
  assert.equal(wake({tokensToday:8_000_000},at('03:00')).reason,'quiet_hours');
  assert.equal(wake({lastActivityAt:at('02:45')},at('03:00')).reason,'not_idle_enough');
  assert.equal(wake({lastActivityAt:at('02:45')-1},at('03:00')).reason,'quiet_hours');
  assert.equal(wake({lastActivityAt:at('03:00')+1},at('03:00')).reason,'quiet_hours');
  assert.equal(wake({tokensToday:8_000_000,wakesToday:4}).reason,'daily_token_budget_exhausted');
  assert.equal(wake({tokensToday:7_999_999,wakesToday:4}).reason,'daily_wake_limit');
  assert.deepEqual(wake({tokensToday:7_999_999,wakesToday:3}),{allow:true,triggerKind:'idle'});
  assert.equal(wake({lastActivityAt:null},at('09:00')).allow,true);
});

test('idle wakes once at 120m; silence fallback is 8h from both activity and prior wake',()=>{
  assert.equal(wake({lastActivityAt:at('08:00')+1}).reason,'not_idle_enough');
  assert.deepEqual(wake(),{allow:true,triggerKind:'idle'});
  assert.equal(wake({wokenForCurrentIdle:true}).reason,'idle_already_woken');
  const previous=at('10:00');
  assert.equal(wake({wokenForCurrentIdle:true,lastWakeAt:previous},previous+8*hour-1).allow,false);
  assert.deepEqual(wake({wokenForCurrentIdle:true,lastWakeAt:previous},previous+8*hour),{allow:true,triggerKind:'fallback'});
  assert.deepEqual(wake({lastActivityAt:null}),{allow:true,triggerKind:'fallback'});
  assert.equal(wake({lastActivityAt:null,lastWakeAt:at('09:00')}).reason,'not_idle_enough');
  assert.deepEqual(wake({lastActivityAt:null,lastWakeAt:previous},previous+8*hour),{allow:true,triggerKind:'fallback'});
});

test('broadcast buffers include both endpoints and midnight wrap-around',()=>{
  for(const clock of ['11:00','12:00','13:00','17:00','18:00','19:00','23:00','23:30','00:00','00:30','01:00'])
    assert.equal(isWithinBroadcastBuffer(at(clock),policy),true,clock);
  for(const clock of ['10:59','13:01','16:59','19:01','22:59','01:01'])assert.equal(isWithinBroadcastBuffer(at(clock),policy),false,clock);
  assert.equal(isWithinBroadcastBuffer(at('13:00')+1,policy),false);
  assert.equal(isWithinBroadcastBuffer(at('11:00')-1,policy),false);
});

test('notify gates: night activity, broadcast, ignored backoff, daily limit, 4h cooldown',()=>{
  assert.equal(notify({},at('03:00')).reason,'night_activity_required');
  assert.equal(notify({lastActivityAt:at('02:45')},at('03:00')).allow,true);
  assert.equal(notify({lastActivityAt:at('02:45')-1},at('03:00')).reason,'night_activity_required');
  assert.equal(notify({ignoredStreak:2,notifiesToday:2},at('12:00')).reason,'broadcast_buffer');
  assert.equal(notify({ignoredStreak:2,notifiesToday:2}).reason,'ignored_backoff');
  assert.equal(notify({notifiesToday:2,lastDeliveredAt:at('09:00')}).reason,'daily_notify_limit');
  assert.equal(notify({notifiesToday:1,lastDeliveredAt:at('06:00')+1}).reason,'notify_cooldown');
  assert.deepEqual(notify({notifiesToday:1,lastDeliveredAt:at('06:00')}),{allow:true});
  assert.equal(notify({notifiesToday:1,effectiveMaxNotifiesToday:1}).reason,'daily_notify_limit');
});

test('notify reason and bounded flat source card validation fail closed',()=>{
  for(const reason of NOTIFY_REASONS)assert.equal(validateNotifyReason(reason),reason);
  for(const reason of [undefined,null,'','bored',42])assert.throws(()=>validateNotifyReason(reason),/invalid_wake_reason/);
  assert.equal(validateSourceCard(undefined),undefined);assert.deepEqual(validateSourceCard({topic:'合成',version:1}),{topic:'合成',version:1});
  const boundary={text:'中'.repeat(263)};assert.equal(Buffer.byteLength(JSON.stringify(boundary)),800);
  assert.deepEqual(validateSourceCard(boundary),boundary);
  assert.throws(()=>validateSourceCard({text:boundary.text+'x'}),/invalid_wake_source_card/);
  for(const card of [null,[],new Date(),{nested:{}},{array:[]},{bool:true},{nil:null},{value:NaN},{value:Infinity},
    {get value(){throw Error('getter must not run');}},Object.fromEntries(Array.from({length:9},(_,i)=>['key'+i,'x'])),
    {text:'中'.repeat(270)},{text:'x'.repeat(800)},{[Symbol('hidden')]:'x'}])assert.throws(()=>validateSourceCard(card),/invalid_wake_source_card/);
});

test('authority leases default to 180s, allow 300s and reject longer timeouts before claiming',t=>{
  const {store}=fixture(t),now=at('10:00'),authority=createWakeAuthority({store,authorize:selected,now:()=>now});
  const first=authority.begin({eventKey:'default-timeout'});assert.equal(first.run.expires-now,180000);
  authority.complete(first.handle,'silent');authority.release(first.handle);
  assert.throws(()=>authority.begin({eventKey:'too-long',timeoutMs:300001}),/invalid_wake_timeout/);
  const maximum=authority.begin({eventKey:'maximum-timeout',timeoutMs:300000});assert.equal(maximum.run.expires-now,300000);
  authority.complete(maximum.handle,'silent');authority.release(maximum.handle);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM wake_run').get().n,2);
});

test('schema migration is additive/idempotent, retaining existing leases, controls and receipts',t=>{
  const root=fs.mkdtempSync(os.tmpdir()+'/kurumi-restraint-migration-'),file=root+'/old.sqlite',old=new DatabaseSync(file);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  old.exec(`CREATE TABLE wake_control(scope TEXT PRIMARY KEY,epoch INTEGER NOT NULL DEFAULT 0,paused INTEGER NOT NULL DEFAULT 0,last_activity INTEGER);
    CREATE TABLE wake_run(run_id TEXT PRIMARY KEY,scope TEXT NOT NULL,event_key TEXT NOT NULL,epoch INTEGER NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,
      status TEXT NOT NULL,binding TEXT NOT NULL,text_hash TEXT,receipt TEXT,reason TEXT,UNIQUE(scope,event_key));
    CREATE TABLE wake_message(message_key TEXT PRIMARY KEY,run_id TEXT NOT NULL,call_id TEXT NOT NULL,text_hash TEXT NOT NULL,created INTEGER NOT NULL,status TEXT NOT NULL,receipt TEXT,UNIQUE(run_id,call_id));`);
  old.prepare('INSERT INTO wake_control VALUES(?,3,1,?)').run(scope,at('09:00'));
  old.prepare('INSERT INTO wake_run VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('old',scope,'old',2,at('10:00'),at('10:05'),'completed',JSON.stringify(selected()),null,null,null);
  old.prepare('INSERT INTO wake_message VALUES(?,?,?,?,?,?,?)').run('prior','old','call','hash',at('10:00'),'delivered','{"status":"sent","messageId":"kept"}');old.close();
  for(let i=0;i<2;i++) {
    const store=new WakeStore(file);
    try {
      assert.equal(store.control(scope).epoch,3);assert.equal(store.isPaused(scope,at('11:00')),true);
      assert.equal(store.messages('old')[0].receipt.messageId,'kept');assert.equal(store.get('old').usage_tokens,0);
      assert.deepEqual(store.dailyStats(scope,'2026-12-06'),{wakes:1,tokens:0,notifies:1});
      for(const table of ['wake_control','wake_run','wake_message'])assert(store.db.prepare(`PRAGMA table_info(${table})`).all().length>4);
    } finally {store.close();}
  }
});

test('pause until morning auto-clears, manual pause persists and resume clears the timestamp',t=>{
  const {store}=fixture(t),until=nextShanghaiMorningMs(at('22:00'));
  store.invalidate(scope,{paused:true,pausedUntil:until});assert.equal(store.isPaused(scope,until-1),true);
  assert.equal(store.restraintSnapshot(scope,until,policy).paused,false);assert.equal(store.control(scope).paused_until,null);
  store.invalidate(scope,{paused:true});assert.equal(store.isPaused(scope,until+10*day),true);
  store.invalidate(scope,{paused:true,pausedUntil:until+day});store.invalidate(scope,{paused:false});
  assert.equal(store.control(scope).paused,0);assert.equal(store.control(scope).paused_until,null);
});

test('daily counts reserve sending/unknown, exclude pre-model cancellations and separate Shanghai days',t=>{
  const {store,run,message}=fixture(t),now=at('10:00');
  run(now,{status:'cancelled'});run(now,{status:'failed'});run(now,{status:'cancelled',model:true,tokens:10});
  run(now,{status:'failed',model:true,tokens:20});run(now,{status:'silent',tokens:30});
  message(now,{status:'sending'});message(now,{status:'unknown'});message(now);
  run(at('23:59','2026-12-05'),{tokens:50});
  assert.deepEqual(store.dailyStats(scope,'2026-12-06'),{wakes:6,tokens:60,notifies:3});
  assert.deepEqual(store.dailyStats(scope,'2026-12-05'),{wakes:1,tokens:50,notifies:0});
  assert.deepEqual(store.dailyStats('qq:user:100009','2026-12-06'),{wakes:0,tokens:0,notifies:0});
  assert.throws(()=>store.recordUsage('missing',-1),/invalid_time/);
});

test('an idle wake consumes only its activity window, including failed model work',t=>{
  const {store,run}=fixture(t),activity=at('08:00');store.invalidate(scope,{activityAt:activity});
  run(at('09:00'),{status:'cancelled'});assert.equal(store.restraintSnapshot(scope,at('10:00'),policy).wokenForCurrentIdle,false);
  run(at('09:30'),{status:'failed',model:true});assert.equal(store.restraintSnapshot(scope,at('10:00'),policy).wokenForCurrentIdle,true);
  run(at('10:00'));assert.equal(store.lastRunAt(scope),at('10:00'));
  store.invalidate(scope,{activityAt:at('10:01')});assert.equal(store.restraintSnapshot(scope,at('12:01'),policy).wokenForCurrentIdle,false);
});

test('2 expired unanswered deliveries back off across days until owner initiates, even after 2h',t=>{
  const {store,message}=fixture(t),first=message(at('10:00','2026-12-05')),second=message(at('15:00','2026-12-05'));
  let s=store.restraintSnapshot(scope,at('18:00','2026-12-05'),policy);assert.equal(s.ignoredStreak,2);
  assert.equal(store.restraintSnapshot(scope,at('10:00','2026-12-10'),policy).ignoredStreak,2);
  store.invalidate(scope);assert.equal(store.restraintSnapshot(scope,at('10:00'),policy).ignoredStreak,2);
  store.invalidate(scope,{activityAt:at('10:00')});s=store.restraintSnapshot(scope,at('10:00'),policy);
  assert.equal(s.ignoredStreak,0);assert.equal(s.replyRate3d,0);assert.equal(s.effectiveMaxNotifiesToday,1);
  const rows=store.recentDeliveredMessages(scope,0);assert(rows.every(m=>m.replied_at===null));assert.deepEqual(rows.map(m=>m.message_key),[second,first]);
});

test('owner replies within 2h mark delivered messages; pending response windows are not ignored',t=>{
  const {store,message}=fixture(t),now=at('10:00'),key=message(now);
  assert.equal(store.restraintSnapshot(scope,now+hour,policy).ignoredStreak,0);
  store.invalidate(scope,{activityAt:now+2*hour});
  assert.equal(store.recentDeliveredMessages(scope,0)[0].replied_at,now+2*hour);
  const s=store.restraintSnapshot(scope,now+2*hour,policy);assert.equal(s.replyRate3d,1);assert.equal(s.effectiveMaxNotifiesToday,2);
  store.recordWritebackStatus(key,'injected');assert.equal(store.recentDeliveredMessages(scope,0)[0].writeback_status,'injected');
  assert.equal(store.lastDeliveredMessageAt(scope),now);
});

test('3-day reply-rate throttle requires samples and is strictly below 30 percent',t=>{
  const {store,message}=fixture(t),now=at('10:00');
  message(now-4*day);message(now-4*hour);let s=store.restraintSnapshot(scope,now,policy);
  assert.equal(s.replySamples3d,1);assert.equal(s.effectiveMaxNotifiesToday,2);
  message(now-8*hour);s=store.restraintSnapshot(scope,now,policy);assert.equal(s.replySamples3d,2);assert.equal(s.effectiveMaxNotifiesToday,1);
  message(now-12*hour,{replyAt:now-11*hour});s=store.restraintSnapshot(scope,now,policy);
  assert.equal(s.replyRate3d,1/3);assert.equal(s.effectiveMaxNotifiesToday,2);
  const threshold={...policy,lowReplyRateThreshold:1/3};assert.equal(store.restraintSnapshot(scope,now,threshold).effectiveMaxNotifiesToday,2);
});
