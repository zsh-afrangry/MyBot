// Composition-only imports. Shared proactive-core never depends on plugins.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {zstdDecompressSync} from 'node:zlib';
import {activeSubject} from '../../../packages/access-control/index.js';
import {KnowledgeMapClient} from '../../../packages/knowledgemap-client/client.js';
import {readPlanning, readActiveReminders, readWeatherBrief} from '../../../packages/personal-domains/read-model.js';
import {readContinuityContext} from '../../../packages/memory-continuity/read-model.js';
import {factDigest} from '../../../packages/memory-continuity/model.js';
import {normalize} from '../../../packages/memory-continuity/facts.js';
import {messageText} from '../../../packages/session-records/index.js';
import {RecordApplication} from '../../kurumi-memory/system/application.js';
import {eventError} from '../../../packages/log-query/log-query-views.mjs';
import {redactText} from '../../../packages/observability/index.js';
import {sendSegments,recordHostBroadcast} from '../../../packages/qq-delivery/index.js';
import {error,validateBilibiliParams,validateSourceCard} from '../../../packages/proactive-core/policy.js';
import {createBilibiliConnector} from '../../kurumi-media/bilibili.js';
import {createMediaService} from '../../kurumi-media/service.js';

const reads={weather:'weather.read',planning:'planning.read',reminders:'reminders.read',reminder_list:'reminder-list.read',logs:'logs.read',bilibili:'media.read'};
export const capabilityCatalog=Object.freeze([
  {kind:'weather',description:'查询当前有效地点的真实天气和预警；不改地点或播报'},
  {kind:'planning',description:'查询已保存地点与行程；不新建或修改安排'},
  {kind:'reminders',description:'查询当前一次性提醒；不创建、变更或投递提醒'},
  {kind:'reminder_list',description:'查询网站共享待做事项；不修改事项或播报'},
  {kind:'logs',description:'只读最近24小时错误/警告计数及至多20条脱敏种类；不含私聊正文'},
  {kind:'bilibili',description:'只读逛 B 站：discover 按首页/热门/关键词挑片，read 读单个视频标题、简介与字幕（不含互动、音频或识图，不写入长期记忆）'},
]);
const cleanText=(value,max)=>typeof value==='string'?value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu,'').slice(0,max):'';
export function formatProactiveInjectMessage(text,sourceCard) {
  if(typeof text!=='string')throw error('invalid_wake_decision');
  const card=validateSourceCard(sourceCard);
  if(card===undefined)return text;
  const fields=Object.entries(card).map(([key,value])=>`${cleanText(key,80).replace(/\s+/gu,' ')}: ${cleanText(String(value),800).replace(/\s+/gu,' ')}`);
  return text+(fields.length?'\n\n[来源：'+fields.join('；').slice(0,800)+']':'');
}
function bilibiliResult(result,videoId) {
  if(!['read','metadata_only','unavailable'].includes(result?.status))throw error('wake_bilibili_invalid_response');
  const raw=result.video??{};
  if(raw.id!==undefined&&raw.id!==videoId)throw error('wake_bilibili_invalid_response');
  const video={id:videoId,title:cleanText(raw.title,200),author:cleanText(raw.author,100),
    description:cleanText(raw.description,1000),url:'https://www.bilibili.com/video/'+videoId+'/'};
  let budget=4000-video.title.length-video.author.length-video.description.length;
  const evidence=[];
  for(const item of (result.evidence??[]).slice(0,16)) {
    if(item.kind!=='subtitle'||budget<=0)continue;
    const text=cleanText(item.text,budget);if(!text.trim())continue;budget-=text.length;
    evidence.push({kind:'subtitle',text,...(Number.isFinite(item.fromSeconds)?{fromSeconds:item.fromSeconds}:{}),
      ...(Number.isFinite(item.toSeconds)?{toSeconds:item.toSeconds}:{})});
  }
  return {status:result.status==='read'&&!evidence.length?'metadata_only':result.status,video,evidence};
}
function readOnlyDatabase(file,read) {
  if(!fs.existsSync(file))return undefined;
  if(fs.realpathSync(file)!==path.resolve(file))throw error('wake_unsafe_read_path');
  const db=new DatabaseSync(file,{readOnly:true});
  try {db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN');return read(db);}
  finally {db.close();}
}
function readV3Memory(workspace,ownerId,pcfg,now) {
  const file=path.join(workspace,'.kurumi-memory/state.sqlite');
  if(!fs.existsSync(file)||fs.realpathSync(file)!==path.resolve(file))throw error('wake_memory_adapter_not_supported');
  const store=new RecordApplication({workspace,ownerId,readonly:true});
  try {
    store.db.exec('PRAGMA query_only=ON; BEGIN');
    const aux=store.aux(),result={revision:aux.revision,generation:aux.generation,facts:[],recentSummaries:[],topicImpressions:[]};
    const maximum=Math.min(12000,pcfg.continuity?.maxContextChars??6000);let used=JSON.stringify(result).length;
    const add=(target,value)=>{const size=JSON.stringify(value).length+2;if(used+size<=maximum){result[target].push(value);used+=size;}};
    const records=store.records().filter(r=>r.state==='active' && store.visible(r));
    const priority=r=>r.kind==='portrait'?0:r.kind==='topic_impression'?1:r.kind==='thread'?2:3;
    records.sort((a,b)=>priority(a)-priority(b)||b.recorded_at.localeCompare(a.recorded_at)||a.id.localeCompare(b.id));
    for(const r of records) {
      if(!['portrait','fact','inference','episode','thread','rhythm','note','topic_impression'].includes(r.kind))continue;
      const attrs=r.attrs??{};
      add(r.kind==='topic_impression'?'topicImpressions':'facts',{id:r.id,version:r.version,kind:r.kind,about:r.about,basis:r.basis,
        text:r.text,external:store.external(r),updatedAt:r.recorded_at,valid_from:r.valid_from,
        ...(r.kind==='topic_impression'?{attrs}:{}),...(typeof attrs.due==='string'?{due:attrs.due}:{})});
    }
    const masks=store.db.prepare('SELECT * FROM memory_masks').all();
    for(const s of [...(aux.summaries??[])].reverse()) {
      if(Date.parse(s.expiresAt)<=now || !Number.isFinite(Date.parse(s.expiresAt)))continue;
      const text=normalize(s.text),hash=factDigest(s.text);
      if(masks.some(m=>m.text_hash===hash || m.needle&&text.includes(m.needle)
        || m.raw_id?.startsWith('legacy-before:')&&s.createdAt<=m.raw_id.slice(14)) || (aux.barriers??[]).some(b=>b.hash===hash))continue;
      add('recentSummaries',{id:s.id,kind:s.kind,text:s.text,updatedAt:s.updatedAt,expiresAt:s.expiresAt});
    }
    return result;
  } finally {store.close();}
}
function readMainTurns(stateRoot,ownerId,limit) {
  const count=Math.min(10,Math.max(0,Number.isSafeInteger(limit)?limit:10));if(!count)return [];
  return readOnlyDatabase(path.join(stateRoot,'agents/main/agent/openclaw-agent.sqlite'),db=>{
    const entry=db.prepare('SELECT current_session_id FROM session_nodes WHERE session_key=?').get('agent:main:kurumi-qq:direct:'+ownerId);
    if(!entry?.current_session_id)return [];
    const fields=new Set(db.prepare('PRAGMA table_info(transcript_events)').all().map(row=>row.name));
    const projection=['event_json','event_zstd','message_role','created_at'].filter(name=>fields.has(name));
    const output=[];
    const rows=db.prepare(`SELECT ${projection.join(',')} FROM transcript_events WHERE session_id=?
      ${fields.has('message_role')?"AND (message_role IN ('user','assistant') OR message_role IS NULL)":''} ORDER BY seq DESC`);
    for(const row of rows.iterate(entry.current_session_id)) {
      let record;
      try {
        const raw=row.event_json || (row.event_zstd?zstdDecompressSync(row.event_zstd,{maxOutputLength:4*1024*1024}).toString('utf8'):null);
        if(!raw)continue;record=JSON.parse(raw);
      }catch{continue;}
      const message=record.message??record,role=row.message_role??message.role;
      if(!['user','assistant'].includes(role))continue;
      const text=redactText(messageText(message.content)).replace(/(?:Bearer\s+|(?:api[_-]?key|token|password|密码)\s*[:：=]\s*)\S+/gi,'[credential omitted]').slice(0,400);
      if(!text.trim())continue;
      const rawAt=row.created_at??record.timestamp??message.timestamp,at=typeof rawAt==='number'?rawAt:Date.parse(rawAt);
      output.push({role,text,at:Number.isFinite(at)?at:null});if(output.length>=count)break;
    }
    return output.reverse();
  })??[];
}
function readLogSummary(stateRoot,now) {
  const from=now-86400000,entries=[];let errors=0,warnings=0;
  const add=(at,kind,level)=>{
    if(!Number.isFinite(at)||at<from||at>now)return;
    if(level==='error')errors++;else warnings++;
    const safeKind=typeof kind==='string' && /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){1,5}$/.test(kind) && kind.length<=80 ? kind:'log.anomaly';
    entries.push({at,kind:safeKind,level});entries.sort((a,b)=>b.at-a.at);if(entries.length>20)entries.length=20;
  };
  // Tail bytes bound I/O and memory; partial first/last JSONL records are ignored.
  const file=path.join(stateRoot,'channel/trace-events.jsonl');let truncated=false;
  if(fs.existsSync(file)) {
    if(fs.realpathSync(file)!==path.resolve(file))throw error('wake_unsafe_read_path');
    const fd=fs.openSync(file,'r');
    try {
      const size=fs.fstatSync(fd).size,start=Math.max(0,size-4*1024*1024),buffer=Buffer.alloc(size-start);
      truncated=start>0;const bytes=fs.readSync(fd,buffer,0,buffer.length,start),lines=buffer.subarray(0,bytes).toString('utf8').split('\n');if(start)lines.shift();
      for(const line of lines) {
        let event;try{event=JSON.parse(line);}catch{continue;}
        if(!event || typeof event!=='object' || Array.isArray(event))continue;
        const data=event.data??{},level=String(event.level??data.level??data.severity??'').toLowerCase();
        const classification=eventError(event),kind=event.kind??'log.anomaly';
        if(['error','fatal'].includes(level) || classification && classification.type!=='host_warning')add(event.epochMs??Date.parse(event.at),kind,'error');
        else if(['warn','warning'].includes(level) || ['warn','warning'].includes(data.status) || classification)add(event.epochMs??Date.parse(event.at),kind,'warning');
      }
    } finally {fs.closeSync(fd);}
  }
  readOnlyDatabase(path.join(stateRoot,'channel/channel.sqlite'),db=>{
    const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name));
    for(const table of ['inbound','outbound'])if(tables.has(table)) {
      for(const row of db.prepare(`SELECT status,at FROM ${table} WHERE at BETWEEN ? AND ? AND status IN ('failed','error','unknown')`).iterate(from,now)) {
        add(row.at,`qq.${table}_${row.status}`,row.status==='unknown'?'warning':'error');
      }
    }
  });
  return {from,to:now,errors,warnings,entries,truncated};
}
export function createDomainAdapters({getConfig,ownerId,stateRoot,now=Date.now,mediaService,connectorFactory=createBilibiliConnector,
  callGateway,recordBroadcast=recordHostBroadcast,env=process.env}) {
  const authorize=permission=>activeSubject(getConfig(),ownerId,permission);
  return {
    memory() {
      authorize('memory.read');
      const cfg=getConfig(),pcfg=cfg.plugins.entries['kurumi-memory']?.config??{};
      if(pcfg.system?.enabled===true)return readV3Memory(cfg.agents.entries.main.workspace,ownerId,pcfg,now());
      if(pcfg.continuityStoreAdapter&&pcfg.continuityStoreAdapter!=='sqlite')throw error('wake_memory_adapter_not_supported');
      return readContinuityContext({workspace:cfg.agents.entries.main.workspace,ownerId,config:pcfg.continuity});
    },
    recentMainTurns(limit=10) {
      authorize('memory.read');
      try{return readMainTurns(stateRoot,ownerId,limit);}catch{return [];}
    },
    async query(kind,{signal,runId,verify,params}) {
      if(!reads[kind])throw error('wake_query_not_allowed');authorize(reads[kind]);verify();
      if(kind==='bilibili') {
        const input=validateBilibiliParams(params),cfg=getConfig().plugins.entries['kurumi-media']?.config;
        if(!mediaService&&(!cfg||cfg.enabled===false||!cfg.bilibili))throw error('wake_bilibili_unavailable');
        const options=cfg?.bilibili??{};
        const service=mediaService??createMediaService(connectorFactory({pythonPath:options.pythonPath,sessionPath:options.sessionPath,
          ...(options.workerPath?{workerPath:options.workerPath}:{}),account:options.account,allowWrites:false}));
        signal?.throwIfAborted();verify();authorize('media.read');
        const result=input.mode==='read'
          ?await service.read('https://www.bilibili.com/video/'+input.videoId+'/',{signal,fallbacks:false})
          :await service.discover({signal,source:input.source==='feed'?'recommendations':input.source,
            ...(input.source==='search'?{keyword:input.keyword}:{})});
        signal?.throwIfAborted();verify();authorize('media.read');
        if(input.mode==='read')return bilibiliResult(result,input.videoId);
        return {status:result.status==='listed'?'listed':'unavailable',source:input.source,items:(result.items??[]).slice(0,8)
          .filter(item=>typeof item.id==='string'&&/^BV[0-9A-Za-z]{10}$/u.test(item.id))
          .map(item=>({id:item.id,title:cleanText(item.title,200),author:cleanText(item.author,100),url:'https://www.bilibili.com/video/'+item.id+'/'}))};
      }
      if(kind==='logs'){const result=readLogSummary(stateRoot,now());verify();return result;}
      if(kind==='planning')return readPlanning(stateRoot);
      if(kind==='reminders')return readActiveReminders(stateRoot);
      if(kind==='reminder_list') {
        const cfg=getConfig().plugins.entries['personal-reminder-list']?.config;
        if(cfg?.dataSource!=='knowledgemap')throw error('wake_list_adapter_not_supported');
        const client=new KnowledgeMapClient({baseUrl:cfg.bridgeBaseUrl,tokenFile:cfg.bridgeTokenFile});
        const items=await client.allTasks({signal,runId});verify();
        return {items:items.slice(0,60),total:items.length,truncated:items.length>60};
      }
      const cfg=getConfig().plugins.entries['personal-weather']?.config;
      if(!cfg)throw error('wake_weather_unavailable');
      const result=await readWeatherBrief({stateRoot,config:cfg,runId,signal});
      verify();
      return result;
    },
    async injectMainSession({sessionKey,text,sourceCard,messageId,key,signal}) {
      if(sessionKey!=='agent:main:kurumi-qq:direct:'+ownerId)throw error('invalid_wake_route');
      signal?.throwIfAborted();authorize('proactive.notify');
      const cfg=getConfig(),file=path.join(stateRoot,'runtime-env.json');
      let token=env.OPENCLAW_GATEWAY_TOKEN;
      if(!token)try{token=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')).OPENCLAW_GATEWAY_TOKEN:undefined;}
      catch{throw error('wake_writeback_gateway_unavailable');}
      const port=Number(cfg.gateway?.port);
      if(typeof token!=='string'||!token||!Number.isInteger(port)||port<1024||port>65535)throw error('wake_writeback_gateway_unavailable');
      const call=callGateway??(await import('openclaw/plugin-sdk/gateway-runtime')).callGatewayFromCli;
      const formatted=formatProactiveInjectMessage(text,sourceCard);
      signal?.throwIfAborted();authorize('proactive.notify');
      const result=await call('chat.inject',{config:cfg,url:'ws://127.0.0.1:'+port,token,timeout:'15000',json:true},
        {sessionKey,message:formatted,label:'kurumi-proactive'},
        {signal,deviceIdentity:null,sharedStateMode:'read-only'});
      // OpenClaw treats gateway-injected entries as transcript-only (excluded from
      // model prompt context). Also bridge into recent_broadcasts so the owner's
      // next unquoted turn always sees what kurumi proactively sent.
      if(result!==false&&result?.ok!==false&&typeof key==='string'&&key) {
        try{recordBroadcast(cfg,{peer:ownerId,id:key,kind:'proactive_message',messageId:messageId??null,text:formatted,sentAt:now()});}catch{}
      }
      return result;
    },
    fallbackRecordBroadcast({peer,id,messageId,text,sourceCard,sentAt}) {
      if(peer!==ownerId)return false;
      return recordBroadcast(getConfig(),{peer,id,kind:'proactive_fallback',messageId,text:formatProactiveInjectMessage(text,sourceCard),sentAt});
    },
    async send({route,key,text,signal,assertCurrent}) {
      authorize('proactive.notify');
      const cfg=getConfig();
      if(route.channel!=='kurumi-qq'||route.accountId!=='default'||route.to!=='user:'+ownerId)throw error('invalid_wake_route');
      // One tool invocation = one text-only platform request, with the final
      // guard inside the real QQ transport immediately before HTTP dispatch.
      const result=await sendSegments(cfg,route.to,[{type:'text',data:{text}}],key,{signal,assertDirectAdapterHandoff:assertCurrent});
      return {status:'sent',messageId:result.messageId};
    },
  };
}
