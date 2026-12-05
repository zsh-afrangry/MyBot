import fs from 'node:fs';
import path from 'node:path';
import {createRuntimeConfigReader} from 'openclaw/plugin-sdk/runtime-config-snapshot';
import {activeSubject,primaryOwner,accessPolicy,authorizedOwner} from '../../../packages/access-control/index.js';
import {trustedText} from '../../../packages/trusted-inbound/index.js';
import {createTraceSink} from '../../../packages/observability/index.js';
import {WakeStore} from '../../../packages/proactive-core/store.js';
import {createProactiveEngine} from '../../../packages/proactive-core/engine.js';
import {createWakeLifecycle} from '../../../packages/proactive-core/lifecycle.js';
import {createRecentContext} from '../../../packages/proactive-core/context.js';
import {createWakeScheduler} from '../../../packages/proactive-core/scheduler.js';
import {digest,error,binding,isWakeSession,restraintPolicy,NOTIFY_REASONS,nextShanghaiMorningMs,evaluateWakeEligibility} from '../../../packages/proactive-core/policy.js';
import {createDomainAdapters,capabilityCatalog} from './adapters.js';
import {createHostAdapter,validateBackgroundModels} from './host.js';

const json=result=>({content:[{type:'text',text:JSON.stringify(result)}],details:result});
const properties={action:{type:'string',enum:['status','records','pause','resume','record_put','record_remove','query','remember','forget','notify','sources']},
  kind:{type:'string',enum:capabilityCatalog.map(c=>c.kind)},text:{type:'string',minLength:1,maxLength:2000},
  params:{type:'object',additionalProperties:false,required:['mode'],properties:{mode:{type:'string',enum:['discover','read']},
    source:{type:'string',enum:['feed','popular','search']},keyword:{type:'string',maxLength:80},videoId:{type:'string',pattern:'^BV[0-9A-Za-z]{10}$'}}},
  id:{type:'string'},expectedVersion:{type:'integer',minimum:1},
  offset:{type:'integer',minimum:0},
  reason:{type:'string',enum:NOTIFY_REASONS},sourceCard:{type:'object',maxProperties:8,additionalProperties:{type:['string','number']}},
  until:{type:'string',enum:['morning','manual']},untilMs:{type:'integer',minimum:0},mode:{type:'string',enum:['until_morning']},
  record:{type:'object',additionalProperties:false,required:['kind','text','ttlDays'],properties:{id:{type:'string'},expectedVersion:{type:'integer',minimum:1},
    kind:{type:'string',enum:['interest','experience','intention']},text:{type:'string',minLength:1,maxLength:1200},
    sources:{type:'array',minItems:1,maxItems:8,items:{type:'string'}},ttlDays:{type:'integer',minimum:1,maximum:90}}}};
export const toolDeclaration={name:'kurumi_proactive',label:'自主行动与自身记录',
  description:'本人账号私聊：status/records查看自主行动及独立自身记录（records每页50条，按nextOffset继续，含已过期或旧代记录）；pause可用until=morning暂停至下一个上海09:00，until=manual或省略则暂停至resume；也可用untilMs或mode=until_morning。resume恢复。record_put/record_remove按真实ID/version更正删除自身记录。后台凭据：query按kind查询只读领域，remember维护自己的记录（sources须用本回合实际sourceId），forget删除已读自身记录；notify必填reason，可附有限sourceCard，每次唤醒最多一条，默认静默。后台不接受聊天身份、目标、权限或调度参数，不改用户记忆或业务。未提供工具/用途时不可调用。',
  parameters:{type:'object',additionalProperties:false,required:['action'],properties}};
export function validateSettings(value) {
  if(!value||value.enabled!==true||!Number.isSafeInteger(value.revision)||value.revision<1
    ||!Number.isSafeInteger(value.intervalMs)||value.intervalMs<60000||value.intervalMs>86400000
    ||value.timeoutMs!==undefined&&(!Number.isSafeInteger(value.timeoutMs)||value.timeoutMs<1000||value.timeoutMs>300000)
    ||typeof value.notifyEnabled!=='boolean'||!Array.isArray(value.reads)||new Set(value.reads).size!==value.reads.length
    ||value.reads.some(s=>!capabilityCatalog.some(c=>c.kind===s))||typeof value.publicSearch!=='boolean')throw error('invalid_proactive_config');
  // Reuse the authority's exact validation for all night parameters.
  binding({enabled:true,role:'owner',subjectKey:'qq:user:100001',policyRevision:1,agentId:'main',sessionKey:'agent:main:validation',sessionId:'validation',generation:0,
    notifyEnabled:value.notifyEnabled,tools:[],route:{channel:'kurumi-qq',accountId:'default',to:'user:100001'},night:value.night,restraint:value.restraint});
  validateBackgroundModels(value);
  return value;
}
export function createProactiveComponent(dependencies={}) {
  return {id:'kurumi-proactive',name:'Kurumi autonomous opportunities',register(api) {
    const full=api.registrationMode===undefined||api.registrationMode==='full';
    // Disabled/discovery registration cannot create state, timers or grants.
    if(api.pluginConfig?.proactive?.enabled!==true)return;
    const normalize=value=>({...validateSettings(value),timeoutMs:value.timeoutMs??180000,model:value.model??'cortex/gpt-6.1-sol',
      fallbackModels:value.fallbackModels??['deepseek/deepseek-flash'],restraint:restraintPolicy(value.restraint)});
    const settings=normalize(api.pluginConfig.proactive),getConfig=dependencies.getConfig??createRuntimeConfigReader(api.config),now=dependencies.now??Date.now;
    const stateRoot=dependencies.stateRoot??process.env.OPENCLAW_STATE_DIR;
    if(!path.isAbsolute(stateRoot??''))throw error('invalid_proactive_state');
    const ownerId=primaryOwner(api.config).qq,scope='qq:user:'+ownerId,key='agent:main:kurumi-proactive:'+ownerId;
    const calls=new Map(),recent=createRecentContext({ownerId,now});
    let store,engine,lifecycle,scheduler,prepared,attempt,accepting=false,emitEvent=()=>{};
    const pending=new Set(),adapters=dependencies.adapters??createDomainAdapters({getConfig,ownerId,stateRoot,now});
    const currentSettings=()=>{
      const value=normalize(getConfig().plugins.entries['kurumi-host-control']?.config?.proactive);
      if(JSON.stringify(value)!==JSON.stringify(settings))throw error('wake_policy_changed');
      return value;
    };
    const policyStamp=cfg=>digest(JSON.stringify({settings:cfg.plugins.entries['kurumi-host-control']?.config?.proactive,access:accessPolicy(cfg),tools:cfg.agents.entries.main.tools}));
    const permittedTools=cfg=>{
      const tools=cfg.agents.entries.main.tools,allowed=new Set([...(tools?.allow??[]),...(tools?.alsoAllow??[])]);
      if(!allowed.has('kurumi_proactive')||tools?.deny?.includes('kurumi_proactive'))throw error('wake_tool_not_allowed');
      return ['kurumi_proactive',...(settings.publicSearch?['web_search','web_fetch'].filter(name=>allowed.has(name)&&!tools?.deny?.includes(name)):[])];
    };
    const authorize=()=>{
      const cfg=getConfig(),options=currentSettings(),tools=permittedTools(cfg);activeSubject(cfg,ownerId,'proactive.use');activeSubject(cfg,ownerId,'memory.read');
      if(primaryOwner(cfg).qq!==ownerId||!prepared||prepared.stamp!==policyStamp(cfg))throw error('wake_policy_changed');
      if(options.notifyEnabled)activeSubject(cfg,ownerId,'proactive.notify');
      const memory=adapters.memory();recent.read(memory.generation);
      return {enabled:true,role:'owner',subjectKey:scope,policyRevision:accessPolicy(cfg).revision,
        agentId:'main',sessionKey:prepared.sessionKey,sessionId:prepared.sessionId,generation:memory.generation,notifyEnabled:options.notifyEnabled,
        tools,
        route:{channel:'kurumi-qq',accountId:'default',to:'user:'+ownerId},night:options.night,restraint:options.restraint};
    };
    const host=dependencies.host??createHostAdapter({api,getConfig,timeoutMs:settings.timeoutMs,settings,prepare:value=>{prepared={...value,stamp:policyStamp(getConfig())};}});
    const callKey=(ctx,id)=>JSON.stringify([ctx.sessionKey,ctx.sessionId,id]);
    const shouldWake=({now:at=now(),force=false}={})=>{
      const options=currentSettings(),snapshot=store.restraintSnapshot(scope,at,options.restraint);
      const gate=evaluateWakeEligibility({snapshot,now:at,night:options.night,restraint:options.restraint});
      return force && ['not_idle_enough','idle_already_woken'].includes(gate.reason)?{allow:true,triggerKind:'manual'}:gate;
    };
    async function wake({eventKey,signal,force=false}={}) {
      if(!accepting||!engine)throw error('wake_service_unavailable');
      if(attempt)return {status:'skipped',reason:'busy'};
      const controller=new AbortController();attempt=controller;
      const combined=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
      try {
        const gate=shouldWake({force});if(!gate.allow)return {status:'skipped',reason:gate.reason};
        return await host.admitted(s=>{
        const fresh=shouldWake({force});
        return fresh.allow?engine.wake({eventKey,triggerKind:fresh.triggerKind,timeoutMs:settings.timeoutMs,signal:s,writebackSignal:combined}):{status:'skipped',reason:fresh.reason};
        },{signal:combined});
      }
      catch(e){return combined.aborted?{status:'cancelled',reason:'wake_aborted'}
        :{status:'failed',reason:/^(wake_|invalid_|night_)[a-z_]+$/.test(e.code??'')?e.code:'wake_admission_failed'};}
      finally {if(attempt===controller)attempt=undefined;prepared=undefined;calls.clear();}
    }
    const trackedWake=options=>{const work=wake(options);pending.add(work);work.then(()=>pending.delete(work),()=>pending.delete(work));return work;};
    const provider={toolDecision:(event,ctx)=>{
      if(!engine||!accepting)return {block:true,blockReason:'wake_composition_unavailable'};
      const cfg=getConfig();if(event.toolName==='web_search'||event.toolName==='web_fetch')try{activeSubject(cfg,ownerId,'search.use');}catch{return {block:true,blockReason:'wake_query_not_allowed'};}
      if(engine.authority.activeCount()===0)return {block:true,blockReason:'wake_no_active_capability'};
      return engine.authority.toolDecision(event,ctx);
    },acceptInbound(meta){if(!engine||!accepting||!lifecycle.acceptInbound(meta))return;recent.accepted(meta);attempt?.abort();}};
    if(full) {
      const target=event=>String(['tool_call','dispatch_action'].includes(event.toolName)?event.params?.id:event.toolName??'').split(':').at(-1);
      api.on('before_tool_call',(event,ctx)=>{
        if(target(event)!=='kurumi_proactive')return;
        ctx.hookInvocation?.assertActive();
        if(isWakeSession(ctx)&&engine?.authority.toolDecision(event,ctx)?.block)return;
        calls.set(callKey(ctx,ctx.toolCallId??event.toolCallId),ctx);
      },{matcher:['kurumi_proactive','tool_call','dispatch_action']});
      api.on('after_tool_call',(event,ctx)=>{if(target(event)==='kurumi_proactive')calls.delete(callKey(ctx,ctx.toolCallId??event.toolCallId));},{matcher:['kurumi_proactive','tool_call','dispatch_action']});
      api.on('after_tool_call',(event,ctx)=>{try{engine?.observeTool(event,ctx);}catch{}},{matcher:['web_search','web_fetch']});
      api.on('reply_dispatch',event=>{
        if(!engine)return;
        const raw=trustedText(event.ctx,ownerId,event);if(raw)recent.receive(event.ctx,raw);
      });
      const end=(event={},ctx={})=>{
        const target=ctx.sessionKey??event.sessionKey,agent=ctx.agentId??event.agentId;
        if((target!==key&&(!prepared||target!==prepared.sessionKey)&&target!=='agent:main:kurumi-qq:direct:'+ownerId)
          ||(agent!==undefined&&agent!=='main')
          ||(ctx.sessionKey&&event.sessionKey&&ctx.sessionKey!==event.sessionKey))return;
        attempt?.abort();engine?.authority.invalidate(scope);recent.clear();calls.clear();
      };
      api.on('before_reset',end);api.on('session_end',end);
      api.registerService({id:'kurumi-proactive',apiVersion:2,start(ctx){
        permittedTools(getConfig());
        activeSubject(getConfig(),ownerId,'proactive.use');activeSubject(getConfig(),ownerId,'memory.read');
        if(settings.notifyEnabled)activeSubject(getConfig(),ownerId,'proactive.notify');
        adapters.memory();
        scheduler=createWakeScheduler({intervalMs:settings.intervalMs,wake:trackedWake,clock:ctx.scheduler,shouldWake});
        const root=path.join(stateRoot,'state/proactive');
        fs.mkdirSync(root,{recursive:true,mode:0o700});
        if(fs.realpathSync(root)!==path.resolve(root)||fs.statSync(root).mode&0o077)throw error('invalid_proactive_state');
        store=new WakeStore(path.join(root,'proactive.sqlite'));store.recover(now());
        const sink=dependencies.emit??((kind,data,runId)=>createTraceSink(path.join(root,'trace.jsonl'),{maxBytes:4*1024*1024}).emit({source:'proactive',kind,correlation:{runId},data}));
        emitEvent=(...args)=>{try{sink(...args);}catch{}};
        engine=createProactiveEngine({store,scope,authorize,getMemory:adapters.memory,getRecentMainTurns:adapters.recentMainTurns,recent,runHost:host.model,query:adapters.query,sendText:adapters.send,
          injectMainSession:adapters.injectMainSession,fallbackBroadcast:adapters.fallbackRecordBroadcast,writeBackRetryDelaysMs:dependencies.writeBackRetryDelaysMs,
          catalog:capabilityCatalog.map(c=>({...c,available:settings.reads.includes(c.kind)})),emit:sink,now});
        lifecycle=createWakeLifecycle({authority:engine.authority,ownerId,activityMaxAgeMs:settings.night.activityMaxAgeMs,ignoredWindowMs:settings.restraint.ignoredWindowMs,now});
        accepting=true;
        scheduler.start();
      },async stop(){accepting=false;attempt?.abort();engine?.stop();
        await scheduler?.stop();await Promise.allSettled([...pending]);await engine?.drain();recent.clear();calls.clear();store?.close();store=undefined;engine=undefined;
      }});
      api.registerGatewayMethod('kurumi-proactive.run',async({params,respond,hasCurrentClientAuthority})=>{
        if(hasCurrentClientAuthority&&!hasCurrentClientAuthority())return respond(false,undefined,{code:'UNAVAILABLE',message:'Expired operator authority'});
        if(Object.keys(params??{}).some(k=>!['eventKey','force'].includes(k))||typeof params?.eventKey!=='string'
          ||params.force!==undefined&&typeof params.force!=='boolean')return respond(false,undefined,{code:'INVALID_REQUEST',message:'eventKey and optional boolean force required'});
        respond(true,await trackedWake({eventKey:params.eventKey,force:params.force}));
      },{scope:'operator.admin'});
      api.registerGatewayMethod('kurumi-proactive.status',({respond})=>respond(true,engine?{...engine.status(),scheduler:scheduler.status()}:{enabled:false}),{scope:'operator.admin'});
    }
    api.registerTool({contextVersion:2,create:ctx=>({...toolDeclaration,async execute(callId,args,signal){
      try {
        ctx.assertInvocationCurrent();signal?.throwIfAborted();if(!engine)throw error('wake_service_unavailable');
        const actual=calls.get(callKey(ctx,callId))??(typeof callId==='string'&&callId.startsWith('tool_call:')?calls.get(callKey(ctx,callId.split(':')[1])):undefined);if(!actual)throw error('untrusted_wake_context');
        if(isWakeSession(actual))return json(await engine.execute(actual,callId,args));
        if(!['status','records','pause','resume','record_put','record_remove'].includes(args?.action)
          ||!authorizedOwner(ctx,getConfig(),['status','records'].includes(args.action)?'proactive.read':'proactive.manage'))throw error('wake_owner_required');
        const allowed=args.action==='records'?['action','offset']:args.action==='pause'?['action','until','untilMs','mode']:['action','record','id','expectedVersion'];
        if(Object.keys(args).some(k=>!allowed.includes(k)))throw error('invalid_wake_action');
        if(args.action==='status')return json({...engine.status(),scheduler:scheduler.status()});
        if(['pause','resume'].includes(args.action)){
          if(args.action==='pause' && (args.until!==undefined&&!['morning','manual'].includes(args.until)
            ||args.mode!==undefined&&args.mode!=='until_morning'
            ||[args.until,args.untilMs,args.mode].filter(v=>v!==undefined).length>1
            ||args.untilMs!==undefined&&(!Number.isSafeInteger(args.untilMs)||args.untilMs<=now())))throw error('invalid_pause');
          const pausedUntil=args.until==='morning'||args.mode==='until_morning'?nextShanghaiMorningMs(now(),9):args.untilMs;
          attempt?.abort();return json(engine.authority.invalidate(scope,{paused:args.action==='pause',pausedUntil}));
        }
        const generation=adapters.memory().generation;
        if(args.action==='records')return json(engine.records.page(generation,{offset:args.offset}));
        // Owner changes revoke in-flight decisions before changing notes.
        attempt?.abort();engine.authority.invalidate(scope);ctx.assertInvocationCurrent();
        if(args.action==='record_remove'){
          const result=engine.records.remove(args);emitEvent('proactive.record',{action:'owner_remove',id:result.id,version:result.version},actual.runId);return json(result);
        }
        const source='owner:'+digest(actual.runId+':'+callId).slice(0,24);
        const result=engine.records.put({...args.record,sources:[source]},{generation,knownSources:new Set([source]),owner:true});
        emitEvent('proactive.record',{action:'owner_put',id:result.id,version:result.version},actual.runId);return json(result);
      }catch(e){return json({ok:false,error:{code:/^(wake_|untrusted_|invalid_|night_)[a-z_]+$/.test(e.code??'')?e.code:'wake_operation_failed'}});}
    }})},{name:'kurumi_proactive',optional:true});
    return provider;
  }};
}
