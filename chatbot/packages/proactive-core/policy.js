// N3 purpose authority. The composition root supplies trusted policy,
// actual host session identity and domain adapters; no production tools are granted.
import {createHash} from 'node:crypto';

export const error = code => Object.assign(new Error(code), {code});
// Reserve the whole namespace so malformed or per-turn keys cannot escape wake policy.
export const isWakeSession=ctx=>/^agent:main:kurumi-proactive:/.test(ctx?.sessionKey??'');
export const digest = value => createHash('sha256').update(value).digest('hex');
export const time = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw error('invalid_time');
  return value;
};
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const plainObject = value => object(value) && [Object.prototype,null].includes(Object.getPrototypeOf(value));
export const NOTIFY_REASONS = Object.freeze(['topic_impression_match','todo_due_soon','unfinished_topic','log_anomaly']);
export const DEFAULT_RESTRAINT_POLICY = Object.freeze({
  idleMinMs:120*60*1000, fallbackSilenceMs:8*60*60*1000, maxWakesPerDay:4, maxNotifiesPerDay:2,
  minNotifyIntervalMs:4*60*60*1000, broadcastBufferMinutes:60, broadcastSlots:Object.freeze(['12:00','18:00','00:00']),
  ignoredWindowMs:2*60*60*1000, maxIgnoredStreak:2, lowReplyRateWindowMs:3*24*60*60*1000,
  lowReplyRateThreshold:0.3, lowReplyRateMinSamples:2, dailyTokenBudget:8_000_000,
  maxBilibiliPerWake:3, maxBilibiliPerDay:6,
});
export function restraintPolicy(value={}) {
  if (!plainObject(value) || Object.keys(value).some(k=>!Object.hasOwn(DEFAULT_RESTRAINT_POLICY,k))) throw error('invalid_restraint_policy');
  const result={...DEFAULT_RESTRAINT_POLICY,...value};
  const nonnegative=['maxWakesPerDay','maxNotifiesPerDay','minNotifyIntervalMs','broadcastBufferMinutes','maxBilibiliPerWake','maxBilibiliPerDay'];
  for (const key of Object.keys(DEFAULT_RESTRAINT_POLICY).filter(k=>!['broadcastSlots','lowReplyRateThreshold'].includes(k))) {
    if (!Number.isSafeInteger(result[key]) || result[key]<(nonnegative.includes(key)?0:1)) throw error('invalid_restraint_policy');
  }
  if (result.fallbackSilenceMs<result.idleMinMs || result.broadcastBufferMinutes>720
    || !Number.isFinite(result.lowReplyRateThreshold) || result.lowReplyRateThreshold<0 || result.lowReplyRateThreshold>1
    || !Array.isArray(result.broadcastSlots) || result.broadcastSlots.length>24
    || new Set(result.broadcastSlots).size!==result.broadcastSlots.length
    || !Array.from(result.broadcastSlots).every(s=>typeof s==='string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s))) throw error('invalid_restraint_policy');
  return {...result,broadcastSlots:[...result.broadcastSlots]};
}
export function validateBilibiliParams(params) {
  if (!plainObject(params) || !['discover','read'].includes(params.mode)) throw error('invalid_wake_bilibili_params');
  const allowed=params.mode==='read'?['mode','videoId']:['mode','source','keyword'];
  if (Reflect.ownKeys(params).some(key=>!allowed.includes(key))) throw error('invalid_wake_bilibili_params');
  if (params.mode==='read') {
    if (typeof params.videoId!=='string' || !/^BV[0-9A-Za-z]{10}$/u.test(params.videoId)) throw error('invalid_wake_bilibili_params');
    return {mode:'read',videoId:params.videoId};
  }
  const source=params.source===undefined?'feed':params.source;
  if (!['feed','popular','search'].includes(source)
    || params.keyword!==undefined && (typeof params.keyword!=='string' || Array.from(params.keyword).length>80)
    || source==='search' && !params.keyword?.trim()) throw error('invalid_wake_bilibili_params');
  return {mode:'discover',source,...(params.keyword===undefined?{}:{keyword:params.keyword.trim()})};
}
function localParts(nowMs,timeZone) {
  time(nowMs);
  return Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(nowMs).map(p=>[p.type,p.value]));
}
export function shanghaiDateKey(nowMs,timeZone='Asia/Shanghai') {
  const p=localParts(nowMs,timeZone);return `${p.year}-${p.month}-${p.day}`;
}
export function nextShanghaiMorningMs(nowMs,hour=9,timeZone='Asia/Shanghai') {
  if (!Number.isInteger(hour)||hour<0||hour>23) throw error('invalid_time');
  const p=localParts(nowMs,timeZone),day=Date.UTC(+p.year,+p.month-1,+p.day);
  // Convert a civil time using the zone's offset at the target, independent of
  // the host timezone (and of a possible DST change between now and tomorrow).
  const instant=civil=>{
    let at=civil;
    for(let i=0;i<4;i++) {
      const q=localParts(at,timeZone),represented=Date.UTC(+q.year,+q.month-1,+q.day,+q.hour,+q.minute,+q.second);
      const next=civil-(represented-at);if(next===at)break;at=next;
    }
    return at;
  };
  const today=instant(day+hour*3600000);
  return today>nowMs?today:instant(day+86400000+hour*3600000);
}
export function isWithinBroadcastBuffer(nowMs,{broadcastSlots=DEFAULT_RESTRAINT_POLICY.broadcastSlots,
  broadcastBufferMinutes=DEFAULT_RESTRAINT_POLICY.broadcastBufferMinutes,timeZone='Asia/Shanghai'}={}) {
  const p=localParts(nowMs,timeZone),ms=(+p.hour*60 + +p.minute)*60000 + +p.second*1000 + nowMs%1000;
  return broadcastSlots.some(slot=>{
    const [h,m]=slot.split(':').map(Number),distance=Math.abs(ms-(h*60+m)*60000);
    return Math.min(distance,86400000-distance)<=broadcastBufferMinutes*60000;
  });
}
export function validateNotifyReason(reason) {
  if (!NOTIFY_REASONS.includes(reason)) throw error('invalid_wake_reason');return reason;
}
export function validateSourceCard(card) {
  if (card===undefined) return undefined;
  if (!plainObject(card) || Reflect.ownKeys(card).length>8) throw error('invalid_wake_source_card');
  for (const key of Reflect.ownKeys(card)) {
    const d=Object.getOwnPropertyDescriptor(card,key);
    if (typeof key!=='string' || !d.enumerable || !Object.hasOwn(d,'value')
      || !(typeof d.value==='string' || typeof d.value==='number' && Number.isFinite(d.value))) throw error('invalid_wake_source_card');
  }
  const json=JSON.stringify(card);
  if (Buffer.byteLength(json,'utf8')>800) throw error('invalid_wake_source_card');
  return JSON.parse(json);
}
const forbidden = new Set(['read','write','edit','apply_patch','exec','process','message','sessions_spawn','sessions_history','tool_call','dispatch_action']);
export function binding(value) {
  if (!object(value) || value.enabled !== true || value.role !== 'owner'
    || !/^qq:user:[0-9]{5,12}$/.test(value.subjectKey ?? '')
    || !Number.isSafeInteger(value.policyRevision) || value.policyRevision < 1
    || !/^[a-z][a-z0-9-]{0,63}$/.test(value.agentId ?? '')
    || typeof value.sessionKey !== 'string' || !value.sessionKey.startsWith('agent:'+value.agentId+':')
    || typeof value.sessionId !== 'string' || !value.sessionId || value.sessionId.length > 160
    || !Number.isSafeInteger(value.generation) || value.generation < 0
    || typeof value.notifyEnabled !== 'boolean'
    || !Array.isArray(value.tools) || value.tools.length > 32
    || value.tools.some(n => typeof n !== 'string' || !/^[a-z][a-z0-9_]{0,79}$/.test(n) || forbidden.has(n))
    || new Set(value.tools).size !== value.tools.length) throw error('invalid_wake_binding');
  const route = value.route;
  if (!object(route) || route.channel !== 'kurumi-qq' || route.accountId !== 'default'
    || route.to !== 'user:'+value.subjectKey.slice('qq:user:'.length)) throw error('invalid_wake_route');
  const night = value.night;
  if (!object(night) || ![night.startMinute,night.endMinute].every(n => Number.isInteger(n) && n >= 0 && n < 1440)
    || night.startMinute === night.endMinute || typeof night.timeZone !== 'string'
    || !Number.isSafeInteger(night.activityMaxAgeMs) || night.activityMaxAgeMs < 1) throw error('invalid_night_policy');
  try {new Intl.DateTimeFormat('en-GB',{timeZone:night.timeZone}).format(0);} catch {throw error('invalid_night_policy');}
  // Pick fields explicitly. Unrecognized caller/model fields never become authority.
  return {enabled:true,role:'owner',subjectKey:value.subjectKey,policyRevision:value.policyRevision,
    agentId:value.agentId,sessionKey:value.sessionKey,sessionId:value.sessionId,generation:value.generation,
    notifyEnabled:value.notifyEnabled,tools:[...value.tools].sort(),
    route:{channel:route.channel,accountId:route.accountId,to:route.to},
    night:{startMinute:night.startMinute,endMinute:night.endMinute,timeZone:night.timeZone,activityMaxAgeMs:night.activityMaxAgeMs},
    restraint:restraintPolicy(value.restraint)};
}
export const fingerprint = value => digest(JSON.stringify(binding(value)));
export function assertContactTime(policy, now, lastActivityAt) {
  time(now);
  const parts = new Intl.DateTimeFormat('en-GB',{timeZone:policy.timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(now);
  const minutes = Number(parts.find(p => p.type === 'hour').value)*60 + Number(parts.find(p => p.type === 'minute').value);
  const night = policy.startMinute < policy.endMinute
    ? minutes >= policy.startMinute && minutes < policy.endMinute
    : minutes >= policy.startMinute || minutes < policy.endMinute;
  if (night && (!Number.isSafeInteger(lastActivityAt) || now < lastActivityAt || now-lastActivityAt > policy.activityMaxAgeMs)) throw error('night_activity_required');
}
export function evaluateWakeEligibility({snapshot,now,night,restraint}) {
  time(now);const p=restraintPolicy(restraint);
  if (snapshot.paused) return {allow:false,reason:'paused'};
  try {assertContactTime(night,now,snapshot.lastActivityAt);} catch(e) {
    if(e.code!=='night_activity_required')throw e;return {allow:false,reason:'quiet_hours'};
  }
  if (snapshot.tokensToday>=p.dailyTokenBudget) return {allow:false,reason:'daily_token_budget_exhausted'};
  if (snapshot.wakesToday>=p.maxWakesPerDay) return {allow:false,reason:'daily_wake_limit'};
  if (snapshot.lastActivityAt!=null) {
    const idleMs=now-snapshot.lastActivityAt;
    if (idleMs>=p.idleMinMs && !snapshot.wokenForCurrentIdle) return {allow:true,triggerKind:'idle'};
    if (idleMs>=p.fallbackSilenceMs && (snapshot.lastWakeAt==null || now-snapshot.lastWakeAt>=p.fallbackSilenceMs)) return {allow:true,triggerKind:'fallback'};
    return {allow:false,reason:snapshot.wokenForCurrentIdle?'idle_already_woken':'not_idle_enough'};
  }
  return snapshot.lastWakeAt==null || now-snapshot.lastWakeAt>=p.fallbackSilenceMs
    ? {allow:true,triggerKind:'fallback'} : {allow:false,reason:'not_idle_enough'};
}
export function evaluateNotifyEligibility({snapshot,now,night,restraint}) {
  time(now);const p=restraintPolicy(restraint);
  try {assertContactTime(night,now,snapshot.lastActivityAt);} catch(e) {
    if(e.code!=='night_activity_required')throw e;return {allow:false,reason:'night_activity_required'};
  }
  if (isWithinBroadcastBuffer(now,{...p,timeZone:night.timeZone})) return {allow:false,reason:'broadcast_buffer'};
  if (snapshot.ignoredStreak>=p.maxIgnoredStreak) return {allow:false,reason:'ignored_backoff'};
  if (snapshot.notifiesToday>=snapshot.effectiveMaxNotifiesToday) return {allow:false,reason:'daily_notify_limit'};
  if (snapshot.lastDeliveredAt!=null && now-snapshot.lastDeliveredAt<p.minNotifyIntervalMs) return {allow:false,reason:'notify_cooldown'};
  return {allow:true};
}
export function decision(value) {
  if (!object(value) || !['silent','notify','done'].includes(value.kind)
    || Object.keys(value).some(k => !['kind','text'].includes(k))
    || (value.kind !== 'notify' && value.text !== undefined)) throw error('invalid_wake_decision');
  if (value.kind !== 'notify') return {kind:value.kind};
  if (typeof value.text !== 'string' || !value.text.trim() || value.text.trim().length > 2000
    || ['NO_REPLY','HEARTBEAT_OK'].includes(value.text.trim())) throw error('invalid_wake_decision');
  return {kind:'notify',text:value.text.trim()};
}
