import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {WakeStore} from '../../packages/proactive-core/store.js';
import {DEFAULT_RESTRAINT_POLICY,restraintPolicy} from '../../packages/proactive-core/policy.js';
import {createDomainAdapters,capabilityCatalog} from '../../plugins/kurumi-host-control/proactive/adapters.js';
import {toolDeclaration,validateSettings} from '../../plugins/kurumi-host-control/proactive/index.js';
import {ownerPolicy} from '../access-control/fixtures.mjs';
import {fixture,scope,owner,videoId,deferred} from './fixtures.mjs';

test('Bilibili seen records survive reopen, ignore duplicates and isolate scopes/days/runs',t=>{
  const f=fixture(t),record={videoId:videoId(1),dayKey:'2026-12-06',runId:'run-1',seenAt:f.now()};
  assert.equal(f.store.recordBilibiliSeen(scope,record),true);
  assert.equal(f.store.recordBilibiliSeen(scope,{...record,dayKey:'2026-12-07',runId:'run-2'}),false);
  f.store.recordBilibiliSeen(scope,{...record,videoId:videoId(2),seenAt:f.now()+1});
  f.store.recordBilibiliSeen('qq:user:100002',{...record,videoId:videoId(3)});
  const reopened=new WakeStore(f.root+'/proactive.sqlite');
  try {
    assert.equal(reopened.isBilibiliSeen(scope,videoId(1)),true);assert.equal(reopened.isBilibiliSeen(scope,videoId(3)),false);
    assert.equal(reopened.bilibiliReadCountToday(scope,'2026-12-06'),2);assert.equal(reopened.bilibiliReadCountToday(scope,'2026-12-07'),0);
    assert.equal(reopened.bilibiliReadCountForRun(scope,'run-1'),2);assert.equal(reopened.bilibiliReadCountForRun(scope,'run-2'),0);
    assert.deepEqual(reopened.recentBilibiliSeen(scope),[videoId(2),videoId(1)]);assert.deepEqual(reopened.recentBilibiliSeen(scope,1),[videoId(2)]);
  } finally {reopened.close();}
});
test('discover filters recent and older seen IDs without consuming quota or logging keywords',async t=>{
  const f=fixture(t,{query:async(_kind,{params})=>{
    assert.equal(params.source,'search');assert.equal(params.keyword,'private synthetic topic');
    return {status:'listed',items:[1,55,99].map(n=>({id:videoId(n)}))};
  }});
  for(let n=1;n<=55;n++)f.store.recordBilibiliSeen(scope,{videoId:videoId(n),dayKey:'2026-12-05',runId:'old',seenAt:f.now()+n});
  f.model(async request=>{
    const result=await f.engine.execute(f.context(request),'discover',{action:'query',kind:'bilibili',params:{mode:'discover',source:'search',keyword:'private synthetic topic'}});
    assert.deepEqual(result,{items:[{id:videoId(99)}],filteredSeenCount:2,remainingToday:6,remainingThisWake:3});
    return {decision:{kind:'silent'}};
  });
  assert.equal((await f.wake()).status,'silent');assert.equal(f.store.bilibiliReadCountToday(scope,'2026-12-06'),0);
  assert(!JSON.stringify(f.events).includes('private synthetic topic'));
  assert.equal(f.events.find(([kind])=>kind==='proactive.bilibili')[1].mode,'discover');
});
test('reads enforce 3 per wake and 6 per Shanghai day, dedup forever and register only real sources',async t=>{
  const f=fixture(t);assert.equal(DEFAULT_RESTRAINT_POLICY.maxBilibiliPerWake,3);assert.equal(DEFAULT_RESTRAINT_POLICY.maxBilibiliPerDay,6);
  let base=0;
  f.model(async request=>{
    for(let n=1;n<=3;n++) {
      const result=await f.read(request,base+n);assert.equal(result.remainingThisWake,3-n);assert(result.sourceId);
      assert(f.store.db.prepare('SELECT 1 FROM wake_source WHERE source_id=? AND run_id=?').get(result.sourceId,request.runId));
    }
    assert.equal((await f.read(request,base+1)).reason,'already_seen');
    assert.equal((await f.read(request,base+4)).reason,'wake_bilibili_limit');
    return {decision:{kind:'silent'}};
  });
  assert.equal((await f.wake('one')).status,'silent');base=3;assert.equal((await f.wake('two')).status,'silent');assert.equal(f.reads.length,6);
  f.model(async request=>{
    assert.equal((await f.read(request,7)).reason,'daily_bilibili_limit');return {decision:{kind:'silent'}};
  });assert.equal((await f.wake('spent')).status,'silent');assert.equal(f.reads.length,6);
  f.setTime(Date.parse('2026-12-07T00:01:00+08:00'));
  f.model(async request=>{
    assert.equal((await f.read(request,1)).reason,'already_seen');
    assert.equal((await f.read(request,7)).remainingToday,5);return {decision:{kind:'silent'}};
  });assert.equal((await f.wake('new-day')).status,'silent');assert.equal(f.reads.length,7);
  assert.deepEqual(f.engine.records.list(0),[]);assert(!JSON.stringify(f.events).includes('synthetic subtitles'));
});
test('parallel tool calls cannot overspend the final wake quota or read the same BV twice',async t=>{
  const f=fixture(t);f.model(async request=>{
    const results=await Promise.all([1,1,2,3,4,5].map(n=>f.read(request,n)));
    assert.equal(results.filter(row=>row.data?.status==='read').length,3);
    assert.equal(results.filter(row=>row.reason==='already_seen').length,1);
    assert.equal(results.filter(row=>row.reason==='wake_bilibili_limit').length,2);
    return {decision:{kind:'silent'}};
  });assert.equal((await f.wake()).status,'silent');assert.equal(f.reads.length,3);
});
test('metadata-only counts, unavailable/error do not, and configured zero quotas block reads',async t=>{
  let attempts=0;
  const f=fixture(t,{query:async()=>{
    attempts++;if(attempts===1)return {status:'unavailable'};if(attempts===2)throw Error('synthetic provider failure');
    return {status:'metadata_only',evidence:[]};
  }});
  f.model(async request=>{
    assert.equal((await f.read(request,1)).data.status,'unavailable');await assert.rejects(f.read(request,1));
    assert.equal(f.store.bilibiliReadCountForRun(scope,request.runId),0);
    assert.equal((await f.read(request,1)).remainingThisWake,2);assert.equal((await f.read(request,1)).reason,'already_seen');
    return {decision:{kind:'silent'}};
  });assert.equal((await f.wake('first')).status,'silent');assert.equal(attempts,3);
  f.config.restraint={maxBilibiliPerWake:0};
  f.model(async request=>{assert.equal((await f.read(request,2)).reason,'wake_bilibili_limit');return {decision:{kind:'silent'}};});
  assert.equal((await f.wake('disabled')).status,'silent');assert.equal(attempts,3);
});
test('invalid BV, modes and excess parameters fail closed; other query kinds reject params',async t=>{
  const f=fixture(t);f.model(async request=>{
    const invalid=[undefined,null,[],{}, {mode:'write'},{mode:'read',videoId:'av123'},{mode:'read',videoId:videoId(1)+'x'},
      {mode:'read',videoId:videoId(1),fallbacks:true},{mode:'discover',source:'following'},
      {mode:'discover',source:null},{mode:'discover',source:'search'},{mode:'discover',source:'search',keyword:' '},
      {mode:'discover',source:'search',keyword:'中'.repeat(81)},{mode:'discover',keyword:42}];
    for(const params of invalid)await assert.rejects(f.engine.execute(f.context(request),'invalid',{action:'query',kind:'bilibili',params}),/invalid_wake_bilibili_params/);
    await assert.rejects(f.engine.execute(f.context(request),'weather',{action:'query',kind:'weather',params:{}}),/wake_query_not_allowed/);
    return {decision:{kind:'silent'}};
  });assert.equal((await f.wake()).status,'silent');assert.equal(f.reads.length,0);
});

function domain(f,options={}) {
  const cfg={channels:{'kurumi-qq':{ownerId:owner,accessControl:ownerPolicy(owner)}},plugins:{entries:{'kurumi-media':{config:{
    bilibili:{pythonPath:'/usr/bin/python3',sessionPath:f.root+'/synthetic-session',account:'100001',allowWrites:true},interaction:{enabled:true}}}}}};
  return {cfg,adapters:createDomainAdapters({getConfig:()=>cfg,ownerId:owner,stateRoot:f.root,...options})};
}
const readOptions=n=>({verify(){},signal:new AbortController().signal,runId:'synthetic',params:{mode:'read',videoId:videoId(n)}});
test('real media service receives hardcoded read-only connector and never calls audio/frames/interactions',async t=>{
  const f=fixture(t),calls=[];
  const {adapters}=domain(f,{connectorFactory:options=>{
    calls.push(options);assert.deepEqual(options,{pythonPath:'/usr/bin/python3',sessionPath:f.root+'/synthetic-session',account:'100001',allowWrites:false});
    const forbidden=()=>assert.fail('background fallback or interaction called');
    return {read:async({id,part})=>({status:'ok',id,part,title:'title',author:'author',description:'description',evidence:[],evidenceReason:'no_subtitles'}),
      audio:forbidden,frames:forbidden,send:forbidden,discussion:forbidden};
  }});
  const result=await adapters.query('bilibili',readOptions(1));assert.equal(result.status,'metadata_only');assert.deepEqual(result.evidence,[]);assert.equal(calls.length,1);
});
test('injected media service receives fallbacks=false; projection bounds text and excludes audio/visual/private fields',async t=>{
  const f=fixture(t),{adapters}=domain(f,{mediaService:{async read(url,options){
    assert.equal(url,'https://www.bilibili.com/video/'+videoId(1)+'/');assert.equal(options.fallbacks,false);assert(options.signal);
    return {status:'read',video:{id:videoId(1),title:'t'.repeat(500),author:'a'.repeat(500),description:'d'.repeat(5000),token:'synthetic private'},
      evidence:[{kind:'audio',text:'forbidden audio'},{kind:'visual',text:'forbidden visual'},...Array.from({length:16},()=>({kind:'subtitle',text:'字'.repeat(5000),fromSeconds:0,toSeconds:2,raw:'synthetic private'}))]};
  }}});
  const result=await adapters.query('bilibili',readOptions(1));
  assert(result.evidence.length);assert(result.evidence.every(item=>item.kind==='subtitle'));
  assert(result.video.title.length+result.video.author.length+result.video.description.length+result.evidence.reduce((n,item)=>n+item.text.length,0)<=4000);
  assert(!JSON.stringify(result).includes('forbidden'));assert(!JSON.stringify(result).includes('synthetic private'));
});
test('feed maps to homepage recommendations, popular/search stay read-only, and permission revocation rejects results',async t=>{
  const f=fixture(t),calls=[],waiting=deferred(),requested=deferred();
  const {adapters,cfg}=domain(f,{mediaService:{async discover(options){calls.push(options);return {status:'listed',items:[{id:videoId(1),title:'title',author:'author'}]};},
    async read(){requested.resolve();await waiting.promise;return {status:'read',video:{id:videoId(1)},evidence:[]};}}});
  for(const params of [{mode:'discover'},{mode:'discover',source:'popular'},{mode:'discover',source:'search',keyword:'topic'}])
    assert.equal((await adapters.query('bilibili',{...readOptions(1),params})).items.length,1);
  assert.deepEqual(calls.map(row=>row.source),['recommendations','popular','search']);assert.equal(calls[2].keyword,'topic');
  const work=adapters.query('bilibili',readOptions(1));await requested.promise;
  cfg.channels['kurumi-qq'].accessControl.subjects[0].permissions['media.read']=false;waiting.resolve();
  await assert.rejects(work,/capability_not_allowed/);
  await assert.rejects(adapters.query('bilibili',readOptions(1)),/capability_not_allowed/);assert.equal(calls.length,3);
});
test('catalog, tool schema and disabled example expose only Bilibili read params and default budgets',()=>{
  assert(capabilityCatalog.some(row=>row.kind==='bilibili'));
  const schema=toolDeclaration.parameters.properties;assert(schema.kind.enum.includes('bilibili'));assert.deepEqual(schema.params.properties.mode.enum,['discover','read']);
  const settings=JSON.parse(fs.readFileSync(new URL('../../../config/proactive.example.json',import.meta.url)));
  assert.equal(settings.enabled,false);assert(settings.reads.includes('bilibili'));validateSettings({...settings,enabled:true});
  assert.equal(restraintPolicy(settings.restraint).maxBilibiliPerDay,6);
  const manifest=JSON.parse(fs.readFileSync(new URL('../../plugins/kurumi-host-control/openclaw.plugin.json',import.meta.url)));
  assert(manifest.configSchema.properties.proactive.properties.reads.items.enum.includes('bilibili'));
  assert.equal(manifest.configSchema.properties.proactive.properties.restraint.properties.maxBilibiliPerWake.default,3);
});
