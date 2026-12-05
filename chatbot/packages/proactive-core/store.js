// Private execution control, not conversation/memory storage. No production path default.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {error,time,shanghaiDateKey,restraintPolicy,validateNotifyReason,validateSourceCard,DEFAULT_RESTRAINT_POLICY} from './policy.js';

// Running leases reserve a wake; model-start evidence keeps failed/cancelled
// model work in the cost cap without charging failures before model admission.
const countedRun="(status IN ('running','sending','silent','completed','delivered','unknown') OR model_started_at IS NOT NULL OR usage_tokens>0)";

export class WakeStore {
  constructor(file) {
    if (!path.isAbsolute(file)) throw error('invalid_wake_store');
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    if (fs.lstatSync(file,{throwIfNoEntry:false})?.isSymbolicLink()) throw error('invalid_wake_store');
    this.db = new DatabaseSync(file);fs.chmodSync(file,0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS wake_control (
        scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0, last_activity INTEGER);
      CREATE TABLE IF NOT EXISTS wake_run (
        run_id TEXT PRIMARY KEY, scope TEXT NOT NULL, event_key TEXT NOT NULL,
        epoch INTEGER NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
        status TEXT NOT NULL, binding TEXT NOT NULL, text_hash TEXT, receipt TEXT, reason TEXT,
        UNIQUE(scope,event_key));
      CREATE INDEX IF NOT EXISTS wake_active ON wake_run(scope,status,expires);
      CREATE TABLE IF NOT EXISTS wake_message (
        message_key TEXT PRIMARY KEY, run_id TEXT NOT NULL, call_id TEXT NOT NULL,
        text_hash TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL, receipt TEXT,
        UNIQUE(run_id,call_id));
      CREATE TABLE IF NOT EXISTS wake_bilibili_seen (
        scope TEXT NOT NULL, video_id TEXT NOT NULL, day_key TEXT NOT NULL,
        run_id TEXT NOT NULL, seen_at INTEGER NOT NULL, PRIMARY KEY (scope,video_id));
      CREATE INDEX IF NOT EXISTS wake_bilibili_day ON wake_bilibili_seen(scope,day_key);`);
    this.transaction(()=>{
      for (const [table,columns] of Object.entries({
        wake_control:{paused_until:'INTEGER'},
        wake_run:{usage_tokens:'INTEGER NOT NULL DEFAULT 0',trigger_kind:'TEXT',day_key:'TEXT',model_started_at:'INTEGER'},
        wake_message:{reason:'TEXT',source_card:'TEXT',replied_at:'INTEGER',day_key:'TEXT',writeback_status:'TEXT'},
      })) {
        const present=new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(row=>row.name));
        for(const [column,type] of Object.entries(columns))if(!present.has(column))this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
      for(const table of ['wake_run','wake_message'])this.db.exec(`UPDATE ${table} SET day_key=strftime('%Y-%m-%d',created/1000,'unixepoch','+8 hours') WHERE day_key IS NULL`);
      this.db.exec('CREATE INDEX IF NOT EXISTS wake_day ON wake_run(scope,day_key); CREATE INDEX IF NOT EXISTS wake_message_day ON wake_message(day_key,status);');
    });
  }
  close() {this.db.close();}
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {const value=fn();this.db.exec('COMMIT');return value;}
    catch (e) {this.db.exec('ROLLBACK');throw e;}
  }
  control(scope) {
    this.db.prepare('INSERT OR IGNORE INTO wake_control(scope) VALUES(?)').run(scope);
    return this.db.prepare('SELECT * FROM wake_control WHERE scope=?').get(scope);
  }
  isPaused(scope,now=Date.now()) {
    time(now);const control=this.control(scope);
    if (!control.paused) return false;
    if (control.paused_until==null || now<control.paused_until) return true;
    this.db.prepare('UPDATE wake_control SET paused=0,paused_until=NULL WHERE scope=? AND paused=1 AND paused_until<=?').run(scope,now);
    return false;
  }
  get(id) {
    const row=this.db.prepare('SELECT * FROM wake_run WHERE run_id=?').get(id);
    return row && {...row,binding:JSON.parse(row.binding),receipt:row.receipt?JSON.parse(row.receipt):null};
  }
  recover(now) {
    time(now);
    this.db.prepare(`UPDATE wake_message SET status='unknown' WHERE status='sending'
      AND run_id IN (SELECT run_id FROM wake_run WHERE expires<=?)`).run(now);
    // Only expired leases: a second connection cannot cancel a live process.
    return this.db.prepare(`UPDATE wake_run SET status=CASE WHEN status='sending' THEN 'unknown' ELSE 'interrupted' END,
      reason='lease_expired' WHERE status IN ('running','sending') AND expires<=?`).run(now).changes;
  }
  claim({runId,eventKey,binding,now,expires,triggerKind}) {
    time(now);time(expires);
    if (expires<=now || typeof eventKey!=='string' || !eventKey || eventKey.length>180) throw error('invalid_wake_event');
    return this.transaction(() => {
      const scope=binding.subjectKey;this.recover(now);
      if (this.isPaused(scope,now)) return {skip:'paused'};
      const control=this.control(scope);
      if (this.db.prepare('SELECT 1 FROM wake_run WHERE scope=? AND event_key=?').get(scope,eventKey)) return {skip:'duplicate'};
      if (this.db.prepare("SELECT 1 FROM wake_run WHERE scope=? AND status IN ('running','sending')").get(scope)) return {skip:'busy'};
      this.db.prepare('INSERT INTO wake_run(run_id,scope,event_key,epoch,created,expires,status,binding,trigger_kind,day_key) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(runId,scope,eventKey,control.epoch,now,expires,'running',JSON.stringify(binding),triggerKind??null,shanghaiDateKey(now));
      return {run:this.get(runId)};
    });
  }
  assertLive(id,now,statuses=['running']) {
    time(now);
    const run=this.get(id);
    if (!run || !statuses.includes(run.status) || now<run.created || now>=run.expires) throw error('wake_not_current');
    const control=this.control(run.scope);
    if (this.isPaused(run.scope,now) || control.epoch!==run.epoch) throw error('wake_not_current');
    return run;
  }
  invalidate(scope,{paused,pausedUntil,activityAt,ignoredWindowMs=DEFAULT_RESTRAINT_POLICY.ignoredWindowMs}={}) {
    if (paused!==undefined && typeof paused!=='boolean') throw error('invalid_pause');
    if (pausedUntil!=null) {time(pausedUntil);if(paused!==true)throw error('invalid_pause');}
    if (!Number.isSafeInteger(ignoredWindowMs)||ignoredWindowMs<1)throw error('invalid_restraint_policy');
    if (activityAt!==undefined) time(activityAt);
    return this.transaction(() => {
      const current=this.control(scope);
      if (activityAt!==undefined && current.last_activity!==null && activityAt<current.last_activity) throw error('activity_clock_reversed');
      this.db.prepare('UPDATE wake_control SET epoch=epoch+1,paused=?,paused_until=?,last_activity=? WHERE scope=?')
        .run(paused===undefined?current.paused:Number(paused),paused===undefined?current.paused_until:paused?pausedUntil??null:null,activityAt??current.last_activity,scope);
      if(activityAt!==undefined)this.db.prepare(`UPDATE wake_message SET replied_at=? WHERE status='delivered' AND replied_at IS NULL
        AND created BETWEEN ? AND ? AND run_id IN (SELECT run_id FROM wake_run WHERE scope=?)`)
        .run(activityAt,activityAt-ignoredWindowMs,activityAt,scope);
      this.db.prepare("UPDATE wake_run SET status='cancelled',reason='scope_invalidated' WHERE scope=? AND status='running'").run(scope);
      return this.control(scope);
    });
  }
  beginSend(id,now,textHash) {
    return this.transaction(() => {
      this.assertLive(id,now);
      this.db.prepare("UPDATE wake_run SET status='sending',text_hash=? WHERE run_id=?").run(textHash,id);
    });
  }
  finish(id,status,reason=null) {
    if (!['silent','completed','failed','cancelled'].includes(status)) throw error('invalid_wake_result');
    this.db.prepare("UPDATE wake_run SET status=?,reason=? WHERE run_id=? AND status='running'").run(status,reason,id);
    return this.get(id);
  }
  receipt(id,value) {
    const confirmed=value?.status==='sent' && typeof value.messageId==='string' && value.messageId.length>0 && value.messageId.length<=160;
    const receipt=confirmed?{status:'sent',messageId:value.messageId}:{status:'unknown'};
    // Actual receipts are facts even if the user paused while HTTP was in flight.
    this.db.prepare("UPDATE wake_run SET status=?,receipt=? WHERE run_id=? AND status IN ('sending','unknown')")
      .run(confirmed?'delivered':'unknown',JSON.stringify(receipt),id);
    return this.get(id);
  }
  beginMessage(id,callId,textHash,now) {
    if (typeof callId!=='string'||!callId||callId.length>180) throw error('invalid_wake_call');
    return this.transaction(()=>{
      this.assertLive(id,now);
      const prior=this.db.prepare('SELECT * FROM wake_message WHERE run_id=? AND call_id=?').get(id,callId);
      if (prior) {
        if (prior.text_hash!==textHash) throw error('wake_call_reused');
        return {...prior,duplicate:true};
      }
      const key='proactive:'+id+':'+callId;
      this.db.prepare('INSERT INTO wake_message(message_key,run_id,call_id,text_hash,created,status,day_key) VALUES(?,?,?,?,?,?,?)')
        .run(key,id,callId,textHash,now,'sending',shanghaiDateKey(now));
      return this.db.prepare('SELECT * FROM wake_message WHERE message_key=?').get(key);
    });
  }
  messageReceipt(key,value) {
    const sent=value?.status==='sent'&&typeof value.messageId==='string'&&value.messageId.length>0&&value.messageId.length<=160;
    this.db.prepare("UPDATE wake_message SET status=?,receipt=? WHERE message_key=? AND status IN ('sending','unknown')")
      .run(sent?'delivered':'unknown',JSON.stringify(sent?{status:'sent',messageId:value.messageId}:{status:'unknown'}),key);
    const row=this.db.prepare('SELECT * FROM wake_message WHERE message_key=?').get(key);
    if (row?.status==='delivered' && row.replied_at==null) {
      const run=this.get(row.run_id),at=this.control(run.scope).last_activity,window=run.binding.restraint?.ignoredWindowMs??DEFAULT_RESTRAINT_POLICY.ignoredWindowMs;
      if(at!=null && at>=row.created && at-row.created<=window)this.db.prepare('UPDATE wake_message SET replied_at=? WHERE message_key=? AND replied_at IS NULL').run(at,key);
    }
    return this.db.prepare('SELECT * FROM wake_message WHERE message_key=?').get(key);
  }
  recordModelStarted(runId,now) {
    this.db.prepare('UPDATE wake_run SET model_started_at=COALESCE(model_started_at,?) WHERE run_id=?').run(time(now),runId);
  }
  recordUsage(runId,totalTokens) {
    time(totalTokens);
    this.db.prepare('UPDATE wake_run SET usage_tokens=MAX(usage_tokens,?) WHERE run_id=?').run(totalTokens,runId);
  }
  dailyStats(scope,dayKey) {
    const runs=this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN ${countedRun} THEN 1 ELSE 0 END),0) AS wakes,
      COALESCE(SUM(usage_tokens),0) AS tokens FROM wake_run WHERE scope=? AND day_key=?`).get(scope,dayKey);
    const {notifies}=this.db.prepare(`SELECT COUNT(*) AS notifies FROM wake_message m JOIN wake_run r ON r.run_id=m.run_id
      WHERE r.scope=? AND m.day_key=? AND m.status IN ('sending','delivered','unknown')`).get(scope,dayKey);
    return {...runs,notifies};
  }
  lastWakeForActivity(scope,lastActivityAt) {
    return this.db.prepare(`SELECT MAX(created) AS at FROM wake_run WHERE scope=? AND created>? AND trigger_kind='idle' AND ${countedRun}`)
      .get(scope,time(lastActivityAt)).at??null;
  }
  lastRunAt(scope) {
    return this.db.prepare("SELECT MAX(created) AS at FROM wake_run WHERE scope=? AND status IN ('completed','silent','delivered')").get(scope).at??null;
  }
  lastDeliveredMessageAt(scope) {
    return this.db.prepare("SELECT MAX(m.created) AS at FROM wake_message m JOIN wake_run r ON r.run_id=m.run_id WHERE r.scope=? AND m.status='delivered'").get(scope).at??null;
  }
  recentDeliveredMessages(scope,sinceMs) {
    return this.db.prepare(`SELECT m.message_key,m.created,m.replied_at,m.reason,m.source_card,m.writeback_status FROM wake_message m
      JOIN wake_run r ON r.run_id=m.run_id WHERE r.scope=? AND m.status='delivered' AND m.created>=? ORDER BY m.created DESC,m.rowid DESC`)
      .all(scope,time(sinceMs));
  }
  recordMessageMetadata(key,{reason,sourceCard,dayKey}) {
    reason=validateNotifyReason(reason);sourceCard=validateSourceCard(sourceCard);
    if(typeof dayKey!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(dayKey))throw error('invalid_time');
    this.db.prepare('UPDATE wake_message SET reason=?,source_card=?,day_key=? WHERE message_key=?')
      .run(reason,sourceCard===undefined?null:JSON.stringify(sourceCard),dayKey,key);
  }
  recordWritebackStatus(key,status) {
    if(!['injected','fallback','failed'].includes(status))throw error('invalid_writeback_status');
    this.db.prepare('UPDATE wake_message SET writeback_status=? WHERE message_key=?').run(status,key);
  }
  isBilibiliSeen(scope,videoId) {
    return !!this.db.prepare('SELECT 1 FROM wake_bilibili_seen WHERE scope=? AND video_id=?').get(scope,videoId);
  }
  bilibiliReadCountToday(scope,dayKey) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM wake_bilibili_seen WHERE scope=? AND day_key=?').get(scope,dayKey).n;
  }
  bilibiliReadCountForRun(scope,runId) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM wake_bilibili_seen WHERE scope=? AND run_id=?').get(scope,runId).n;
  }
  recordBilibiliSeen(scope,{videoId,dayKey,runId,seenAt}) {
    if(typeof videoId!=='string'||!/^BV[0-9A-Za-z]{10}$/u.test(videoId)
      ||typeof dayKey!=='string'||!/^\d{4}-\d{2}-\d{2}$/u.test(dayKey)
      ||typeof runId!=='string'||!runId)throw error('invalid_wake_bilibili_params');
    return this.db.prepare('INSERT OR IGNORE INTO wake_bilibili_seen(scope,video_id,day_key,run_id,seen_at) VALUES(?,?,?,?,?)')
      .run(scope,videoId,dayKey,runId,time(seenAt)).changes===1;
  }
  recentBilibiliSeen(scope,limit=50) {
    if(!Number.isSafeInteger(limit)||limit<0||limit>1000)throw error('invalid_wake_bilibili_params');
    return this.db.prepare('SELECT video_id FROM wake_bilibili_seen WHERE scope=? ORDER BY seen_at DESC,rowid DESC LIMIT ?')
      .all(scope,limit).map(row=>row.video_id);
  }
  restraintSnapshot(scope,now,policy) {
    time(now);const p=restraintPolicy(policy),paused=this.isPaused(scope,now),control=this.control(scope);
    const stats=this.dailyStats(scope,shanghaiDateKey(now));
    const messages=this.recentDeliveredMessages(scope,Math.max(0,Math.min(now-p.lowReplyRateWindowMs,control.last_activity??0))).filter(m=>m.created<=now);
    const samples=messages.filter(m=>m.created>=now-p.lowReplyRateWindowMs);
    const replied=samples.filter(m=>m.replied_at!=null && m.replied_at>=m.created && m.replied_at-m.created<=p.ignoredWindowMs).length;
    const rate=samples.length?replied/samples.length:null;
    let ignoredStreak=0;
    // A pending two-hour response window is not yet an ignored message.
    for(const m of messages) {
      if(control.last_activity!=null && m.created<=control.last_activity || m.replied_at!=null)break;
      if(now-m.created>=p.ignoredWindowMs)ignoredStreak++;
    }
    return {paused,pausedUntil:control.paused_until,wakesToday:stats.wakes,notifiesToday:stats.notifies,tokensToday:stats.tokens,
      effectiveMaxNotifiesToday:samples.length>=p.lowReplyRateMinSamples && rate<p.lowReplyRateThreshold?Math.floor(p.maxNotifiesPerDay/2):p.maxNotifiesPerDay,
      ignoredStreak,replyRate3d:rate,replySamples3d:samples.length,lastDeliveredAt:this.lastDeliveredMessageAt(scope),lastActivityAt:control.last_activity,
      lastWakeAt:this.lastRunAt(scope),wokenForCurrentIdle:control.last_activity!=null && this.lastWakeForActivity(scope,control.last_activity)!=null};
  }
  messages(id) {
    return this.db.prepare('SELECT message_key,status,receipt,writeback_status FROM wake_message WHERE run_id=? ORDER BY created,rowid').all(id)
      .map(row=>({...row,receipt:row.receipt?JSON.parse(row.receipt):null}));
  }
}
