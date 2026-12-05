// Real disposable v3/native/channel SQLite and JSONL. Synthetic text only; no production state.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {zstdCompressSync} from 'node:zlib';
import {createDomainAdapters,capabilityCatalog} from '../../plugins/kurumi-host-control/proactive/adapters.js';
import {ownerPolicy} from '../access-control/fixtures.mjs';
import {initializeContinuity,emptyState,replaceNotice} from '../../packages/memory-continuity/index.js';
import {migrateMemoryV3} from '../../plugins/kurumi-memory/system/migration.js';
import {RecordApplication} from '../../plugins/kurumi-memory/system/application.js';

const owner='100001',key='agent:main:kurumi-qq:direct:'+owner,now=Date.parse('2026-12-06T02:00:00Z');
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function fixture(t) {
  const root=fs.mkdtempSync(os.tmpdir()+'/kurumi-readonly-context-'),workspace=root+'/workspace';fs.mkdirSync(workspace,{mode:0o700});
  const cfg={channels:{'kurumi-qq':{ownerId:owner,accessControl:ownerPolicy(owner)}},agents:{entries:{main:{workspace}}},plugins:{entries:{'kurumi-memory':{config:{system:{enabled:true},continuity:{enabled:true}}}}}};
  const adapters=createDomainAdapters({getConfig:()=>cfg,ownerId:owner,stateRoot:root,now:()=>now});
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return {root,workspace,cfg,adapters};
}
function memoryFixture(t) {
  const f=fixture(t);initializeContinuity(f.workspace,emptyState(owner));replaceNotice(f.workspace);
  fs.mkdirSync(f.root+'/backup',{mode:0o700});
  const preview=migrateMemoryV3({workspace:f.workspace,ownerId:owner});
  migrateMemoryV3({workspace:f.workspace,ownerId:owner,apply:true,backupRoot:f.root+'/backup',expectedStateHash:preview.stateHash});
  const store=new RecordApplication({workspace:f.workspace,ownerId:owner});t.after(()=>{try{store.close();}catch{}});let seq=0;
  const raw=text=>store.appendIngress({ownerId:owner,sessionKey:key,sessionId:'owner-session',messageId:'synthetic-'+ ++seq,runId:'synthetic',raw:text,at:now});
  const add=(kind,text,source,patch={})=>store.write({kind,about:'owner',basis:kind==='fact'?'stated':'inferred',text,sources:[{rawId:source}],...patch},{runId:'synthetic'});
  return {...f,store,raw,add,file:f.workspace+'/.kurumi-memory/state.sqlite'};
}
function nativeFixture(f) {
  const file=f.root+'/agents/main/agent/openclaw-agent.sqlite';fs.mkdirSync(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(file);db.exec(`CREATE TABLE session_nodes(session_key TEXT PRIMARY KEY,current_session_id TEXT,entry_json TEXT);
    CREATE TABLE transcript_events(session_id TEXT,seq INTEGER,event_json TEXT,event_zstd BLOB,message_role TEXT,created_at INTEGER);`);
  db.prepare('INSERT INTO session_nodes VALUES(?,?,?)').run(key,'current','{}');
  const append=(id,seq,role,content,{compressed=false}={})=>{
    const raw=JSON.stringify({type:'message',message:{role,content}});
    db.prepare('INSERT INTO transcript_events VALUES(?,?,?,?,?,?)').run(id,seq,compressed?null:raw,compressed?zstdCompressSync(Buffer.from(raw)):null,role,now+seq);
  };
  return {file,db,append};
}
function assertQueryOnly(t) {
  let seen=0;const original=DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype,'exec',function(sql){
    const result=original.call(this,sql);
    if(sql.includes('PRAGMA query_only=ON')) {
      seen++;assert.equal(this.prepare('PRAGMA query_only').get().query_only,1);
      assert.throws(()=>this.prepare('CREATE TABLE forbidden_write(x)').run(),/readonly/i);
    }
    return result;
  });return ()=>seen;
}
test('v3 read projects active portraits/facts/events/topics and honors transitive masks/forgotten records',t=>{
  const f=memoryFixture(t),source=f.raw('合成主人明说的事实');
  const fact=f.add('fact','合成主人明说的事实',source),portrait=f.add('portrait','合成人物画像',source),episode=f.add('episode','合成近期事件',source);
  const topic=f.add('topic_impression','合成话题印象',source,{attrs:{topic:'论文',aliases:['合成论文'],tone:'task',importance:4}});
  const secretSource=f.raw('应该被遮罩的合成证据'),masked=f.add('episode','遮罩后不可返回的事件',secretSource);
  const child=f.store.write({kind:'note',about:'self',basis:'self',text:'遮罩事件派生的笔记',sources:[{recordId:masked.id}]},{runId:'synthetic'});
  f.store.db.prepare('INSERT INTO memory_masks VALUES(?,?,?,?,?)').run('test-mask',secretSource,null,null,'masked');
  const forgotten=f.add('episode','已遗忘合成事件',f.raw('独立合成证据'));
  f.store.db.prepare("UPDATE memory_records SET state='forgotten' WHERE id=?").run(forgotten.id);
  const aux=f.store.aux();aux.generation=7;aux.summaries=[{id:'synthetic-summary',kind:'interaction_summary',text:'合成有效摘要',updatedAt:new Date(now).toISOString(),expiresAt:new Date(now+3600000).toISOString()},
    {id:'expired',kind:'interaction_summary',text:'过期合成摘要',expiresAt:new Date(now-1).toISOString()}];f.store.saveAux(aux);
  const before=sha(f.file),queryOnly=assertQueryOnly(t),memory=f.adapters.memory();
  assert.equal(queryOnly(),1);assert.equal(sha(f.file),before);assert.equal(memory.generation,7);assert.equal(memory.revision,aux.revision);
  for(const id of [fact.id,portrait.id,episode.id])assert(memory.facts.some(row=>row.id===id));
  for(const id of [masked.id,child.id,forgotten.id])assert(!memory.facts.some(row=>row.id===id));
  assert.equal(memory.topicImpressions[0].id,topic.id);assert.equal(memory.topicImpressions[0].attrs.topic,'论文');
  assert.deepEqual(memory.recentSummaries.map(s=>s.id),['synthetic-summary']);
  const serialized=JSON.stringify(memory);assert(!serialized.includes(secretSource));assert(!serialized.includes('body_json'));assert(serialized.length<=6000);
});
test('v3 read keeps generation and cascaded forget suppression, refuses mismatched owner and never falls back to legacy',t=>{
  const f=memoryFixture(t),source=f.raw('合成被遗忘的话题'),record=f.add('topic_impression','合成被遗忘的话题',source,{attrs:{topic:'合成话题'}});
  const before=f.adapters.memory().generation;f.store.forgetInternal([record.id],{actor:'owner-forget',runId:'synthetic'});
  assert.equal(f.adapters.memory().generation,before+1);assert.deepEqual(f.adapters.memory().topicImpressions,[]);
  const aux=f.store.aux();aux.ownerId='100009';f.store.saveAux(aux);
  assert.throws(()=>f.adapters.memory(),/memory_owner_mismatch/);
  const empty=fixture(t);assert.throws(()=>empty.adapters.memory(),/wake_memory_adapter_not_supported/);
  assert(!fs.existsSync(empty.workspace+'/.kurumi-memory'));
});
test('v3 forgotten raw needles and legacy-before barriers exclude derived records and summaries',t=>{
  const f=memoryFixture(t),source=f.raw('合成针词需要遮罩');f.add('portrait','这个画像的来源应被遮罩',source);
  f.store.db.prepare('INSERT INTO memory_masks VALUES(?,?,?,?,?)').run('needle',null,null,'合成针词','masked');
  const aux=f.store.aux();aux.summaries=[{id:'hidden',kind:'interaction_summary',text:'合成针词被记过',expiresAt:new Date(now+1).toISOString()}];f.store.saveAux(aux);
  assert.deepEqual(f.adapters.memory().facts,[]);assert.deepEqual(f.adapters.memory().recentSummaries,[]);
  const legacy=f.add('episode','旧代合成事件',f.raw('独立旧代合成证据'));
  f.store.write({kind:'note',about:'self',basis:'self',text:'旧代事件派生的合成笔记',sources:[{recordId:legacy.id}]},{runId:'synthetic'});
  assert.equal(f.adapters.memory().facts.length,2);
  const stamp=new Date(now).toISOString();
  aux.summaries=[{id:'before',kind:'interaction_summary',text:'屏障之前的合成摘要',createdAt:stamp,expiresAt:new Date(now+3600000).toISOString()},
    {id:'after',kind:'interaction_summary',text:'屏障之后的合成摘要',createdAt:new Date(now+1).toISOString(),expiresAt:new Date(now+3600000).toISOString()}];
  f.store.saveAux(aux);f.store.db.prepare('INSERT INTO memory_masks VALUES(?,?,?,?,?)').run('legacy','legacy-before:'+stamp,null,null,'legacy');
  assert.deepEqual(f.adapters.memory().facts,[]);assert.deepEqual(f.adapters.memory().recentSummaries.map(row=>row.id),['after']);
});
test('recent main turns use only the current owner incarnation, latest 10 turns, bounded text and readonly compressed rows',t=>{
  const f=fixture(t),native=nativeFixture(f);t.after(()=>native.db.close());
  native.append('member',100,'user','其他成员不可读');native.append('old-owner',100,'user','旧代会话不可读');
  for(let i=1;i<=14;i++)native.append('current',i,i%2?'user':'assistant',i===14?'尾部合成'.repeat(200):'turn-'+i,{compressed:i===14});
  native.append('current',15,'toolResult','工具正文不可读');native.append('current',16,'assistant',[{type:'thinking',thinking:'内部推理不可读'}]);
  const before=sha(native.file),queryOnly=assertQueryOnly(t),turns=f.adapters.recentMainTurns();
  assert.equal(queryOnly(),1);assert.equal(sha(native.file),before);assert.equal(turns.length,10);assert.equal(turns[0].text,'turn-5');
  assert.equal(turns.at(-1).text.length,400);assert.equal(turns.at(-1).at,now+14);assert(turns.every(row=>['user','assistant'].includes(row.role)));
  assert.equal(f.adapters.recentMainTurns(1000).length,10);assert.equal(f.adapters.recentMainTurns(2)[0].text,'turn-13');
  assert(!JSON.stringify(turns).includes('不可读'));native.db.prepare('UPDATE session_nodes SET current_session_id=? WHERE session_key=?').run('new-owner',key);
  assert.deepEqual(f.adapters.recentMainTurns(),[]);
});
test('native transcript without a role projection reads envelope roles and redacts credentials without writes',t=>{
  const f=fixture(t),native=nativeFixture(f);t.after(()=>native.db.close());
  native.append('current',1,'user','token=synthetic-secret');native.append('current',2,'toolResult','合成工具内容');
  native.append('current',3,'assistant','合成助手回复',{compressed:true});native.db.exec('ALTER TABLE transcript_events DROP COLUMN message_role');
  const before=sha(native.file),queryOnly=assertQueryOnly(t),turns=f.adapters.recentMainTurns();
  assert.equal(queryOnly(),1);assert.equal(sha(native.file),before);assert.deepEqual(turns.map(row=>row.role),['user','assistant']);
  assert.equal(turns[1].text,'合成助手回复');assert(!JSON.stringify(turns).includes('synthetic-secret'));
});
test('missing/invalid native DB fails gracefully without creating paths; permissions still apply',t=>{
  const f=fixture(t);assert.deepEqual(f.adapters.recentMainTurns(),[]);assert(!fs.existsSync(f.root+'/agents'));
  const native=nativeFixture(f);native.db.exec('DROP TABLE transcript_events');native.db.close();assert.deepEqual(f.adapters.recentMainTurns(),[]);
  f.cfg.channels['kurumi-qq'].accessControl.subjects[0].permissions['memory.read']=false;
  assert.throws(()=>f.adapters.recentMainTurns(),/capability_not_allowed/);
});
test('readonly logs return 24h counts and at most 20 sanitized kinds, never text, IDs or credentials',async t=>{
  const f=fixture(t),channel=f.root+'/channel';fs.mkdirSync(channel);const file=channel+'/trace-events.jsonl',events=[];
  for(let i=0;i<30;i++)events.push({epochMs:now-i,kind:'qq.warning',data:{level:'WARN',text:'私聊正文不能输出',token:'synthetic-credential',senderId:owner}});
  events.push({epochMs:now-100,kind:'bad kind contains synthetic-private-text',data:{status:'failed',message:'私聊不能输出'}});
  events.push({epochMs:now-86400001,kind:'qq.old_error',data:{level:'ERROR'}});
  events.push({epochMs:now+1,kind:'qq.future_error',data:{level:'ERROR'}});
  fs.writeFileSync(file,events.map(e=>JSON.stringify(e)).join('\n')+'\n{invalid tail');
  const db=new DatabaseSync(channel+'/channel.sqlite');db.exec('CREATE TABLE outbound(id TEXT,status TEXT,message_id TEXT,at INTEGER); CREATE TABLE inbound(id TEXT,status TEXT,at INTEGER)');
  db.prepare('INSERT INTO outbound VALUES(?,?,?,?)').run('private-id','unknown','private-platform-id',now-2);
  db.prepare('INSERT INTO inbound VALUES(?,?,?)').run('private-owner-text','failed',now-3);db.close();
  const before=[sha(file),sha(channel+'/channel.sqlite')],queryOnly=assertQueryOnly(t);let verifies=0;
  const result=await f.adapters.query('logs',{verify(){verifies++;}});assert.equal(verifies,2);assert.equal(queryOnly(),1);
  assert.equal(result.errors,2);assert.equal(result.warnings,31);assert.equal(result.entries.length,20);
  assert(result.entries.every(e=>Object.keys(e).sort().join(',')==='at,kind,level'));
  assert.equal(result.from,now-86400000);assert.equal(result.to,now);
  assert.deepEqual([sha(file),sha(channel+'/channel.sqlite')],before);
  for(const word of ['私聊','synthetic','private','100001','token','message_id'])assert(!JSON.stringify(result).includes(word));
  assert(capabilityCatalog.some(c=>c.kind==='logs'));
  f.cfg.channels['kurumi-qq'].accessControl.subjects[0].permissions['logs.read']=false;
  await assert.rejects(f.adapters.query('logs',{verify(){}}),/capability_not_allowed/);
});
test('missing logs return an empty summary without creating channel state',async t=>{
  const f=fixture(t),result=await f.adapters.query('logs',{verify(){}});
  assert.equal(result.errors,0);assert.equal(result.warnings,0);assert.deepEqual(result.entries,[]);assert(!fs.existsSync(f.root+'/channel'));
});
