// Deterministic host ports and temporary SQLite only; no external effects.
import fs from 'node:fs';
import os from 'node:os';
import {WakeStore} from '../../packages/proactive-core/store.js';
import {createProactiveEngine} from '../../packages/proactive-core/engine.js';
import {createRecentContext} from '../../packages/proactive-core/context.js';

export const owner='100001',scope='qq:user:'+owner,mainSessionKey='agent:main:kurumi-qq:direct:'+owner;
export const videoId=n=>'BV'+String(n).padStart(10,'0');
export const deferred=()=>{
  let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};
};
export function fixture(t,options={}) {
  const root=fs.mkdtempSync(os.tmpdir()+'/kurumi-proactive-ports-'),store=new WakeStore(root+'/proactive.sqlite');
  let at=Date.parse('2026-12-06T10:00:00+08:00'),model=async()=>({decision:{kind:'silent'}}),sends=0;
  const config={enabled:true,role:'owner',subjectKey:scope,policyRevision:1,agentId:'main',
    sessionKey:'agent:main:kurumi-proactive:'+owner,sessionId:'synthetic-background',generation:0,notifyEnabled:true,
    tools:['kurumi_proactive'],route:{channel:'kurumi-qq',accountId:'default',to:'user:'+owner},
    night:{startMinute:60,endMinute:540,timeZone:'Asia/Shanghai',activityMaxAgeMs:900000}};
  const events=[],reads=[],context=request=>({runId:request.runId,agentId:'main',sessionKey:config.sessionKey,sessionId:config.sessionId});
  const engine=createProactiveEngine({store,scope,authorize:()=>config,
    getMemory:()=>({revision:1,generation:0,facts:[],recentSummaries:[],topicImpressions:[]}),
    recent:createRecentContext({ownerId:owner,now:()=>at}),runHost:request=>model(request),
    query:async(_kind,{params,verify})=>{
      verify();reads.push(params);
      return {status:'read',video:{id:params.videoId,title:'synthetic title'},evidence:[{kind:'subtitle',text:'synthetic subtitles'}]};
    },sendText:async request=>{request.assertCurrent();sends++;return {status:'sent',messageId:'synthetic-qq-'+sends};},
    catalog:[{kind:'bilibili',available:true},{kind:'weather',available:true}],now:()=>at,emit:(...args)=>events.push(args),...options});
  t.after(async()=>{engine.stop();await engine.drain();store.close();fs.rmSync(root,{recursive:true,force:true});});
  return {root,store,engine,config,events,reads,context,sends:()=>sends,now:()=>at,setTime:value=>at=value,
    model:fn=>model=fn,wake:(eventKey='synthetic-wake',signal)=>engine.wake({eventKey,timeoutMs:5000,signal}),
    read:(request,n)=>engine.execute(context(request),'read-'+n,{action:'query',kind:'bilibili',params:{mode:'read',videoId:videoId(n)}}),
    notify:(request,text='synthetic notification',sourceCard)=>engine.execute(context(request),'notify',{
      action:'notify',reason:'topic_impression_match',text,...(sourceCard===undefined?{}:{sourceCard})})};
}
