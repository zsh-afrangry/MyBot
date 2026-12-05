// Synthetic memory telemetry only. No production runtime, private chat or model calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {normalizeTraceEvent} from '../../packages/observability/index.js';
import {buildTurnAudit,collectEvents,renderQuery,runCli} from '../../packages/log-query/index.js';

const at=Date.parse('2026-12-05T12:00:00Z'),key='agent:main:kurumi-qq:direct:900001',recordId='123456abcdef';
const correlation={sessionKey:key,sessionId:'memory-session',runId:'memory-run',qqMessageId:'101'};
const hit={recordId,kind:'topic_impression',topic:'数值分析',matchedTerms:['数分'],score:13.5};
const event=(kind,data,patch={},offset=0)=>normalizeTraceEvent({at:at+offset,source:'openclaw-session',kind,correlation:{...correlation,...patch},data});

test('memory recall/change adapters and turn audit preserve only bounded metadata and tool outcomes for the selected turn',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kurumi-memory-trace-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const channel=path.join(root,'channel');fs.mkdirSync(channel);
  const rawHit={...hit,text:'PRIVATE_RECORD_BODY',sources:[{rawId:'PRIVATE_SOURCE'}]};
  const recall={at,source:'memory',kind:'memory.context_recalled',correlation:{...correlation,text:'PRIVATE_CORRELATION'},
    data:{hits:[rawHit],recordCount:1,injectedChars:321,revision:7,generation:2,raw:'PRIVATE_QUERY',context:'PRIVATE_CONTEXT'},original:'PRIVATE_ORIGINAL'};
  const changed={at:at+2,source:'memory',kind:'memory.record_changed',correlation,
    data:{action:'write',ids:[recordId],revision:8,generation:2,text:'PRIVATE_CHANGED_RECORD',args:{query:'PRIVATE_TOOL_QUERY'}}};
  const foreign={...recall,at:at+1000,correlation:{...correlation,runId:'other-run',qqMessageId:'102'},data:{hits:[{...hit,recordId:'abcdef123456'}],recordCount:99,injectedChars:9999}};
  // Both retained JSONL generations belong to the kurumi-memory source.
  fs.writeFileSync(path.join(channel,'memory-events.jsonl.1'),JSON.stringify(recall)+'\n');
  fs.writeFileSync(path.join(channel,'memory-events.jsonl'),[changed,foreign].map(JSON.stringify).join('\n')+'\n');
  const calls=[event('agent.inbound',{text:'PRIVATE_INBOUND'}),
    ...['kurumi_memory','kurumi_memory_records','kurumi_memory_raw'].flatMap((tool,index)=>[
      event('agent.tool_call',{tool,arguments:{query:'PRIVATE_TOOL_ARGUMENT',evidence:'PRIVATE_TOOL_EVIDENCE'}},{toolCallId:'memory-call-'+index},index*10+3),
      event('agent.tool_result',{tool,isError:false,summary:{ok:true},textPreview:'PRIVATE_TOOL_RESULT'},{toolCallId:'memory-call-'+index},index*10+4),
    ]),event('agent.tool_call',{tool:'browser'},{toolCallId:'browser-call'},40)];
  const options={runtimeRoot:root,sources:['kurumi-memory'],from:at-1,to:at+2000,expand:true,fullContent:true};
  const before=['memory-events.jsonl.1','memory-events.jsonl'].map(name=>fs.readFileSync(path.join(channel,name)));
  const collected=collectEvents(options);assert.equal(collected.length,3);assert(collected.every(row=>row.source==='kurumi-memory'));
  assert(!JSON.stringify(collected).includes('PRIVATE_'));
  const recalled=collected.find(row=>row.kind==='memory.context_recalled' && row.correlation.qqMessageId==='101');
  assert.deepEqual(recalled.data,{hits:[hit],recordCount:1,injectedChars:321,revision:7,generation:2});
  const events=[...calls,...collected],report=buildTurnAudit(events,{messageId:'101'});
  assert.deepEqual(report.memoryTrace,{recalledCount:1,injectedChars:321,hits:[hit],
    toolCalls:['kurumi_memory','kurumi_memory_records','kurumi_memory_raw'].map(tool=>({tool,outcome:'ok',businessOutcome:'ok'})),
    recordChanges:[{action:'write',ids:[recordId],revision:8,generation:2}]});
  assert(!JSON.stringify(report.memoryTrace).includes('PRIVATE_'));
  // The pure view is safe even if its caller bypasses the source adapter.
  const direct=buildTurnAudit([normalizeTraceEvent(recall),normalizeTraceEvent(changed),...calls],{messageId:'101'});
  assert.deepEqual(direct.memoryTrace,report.memoryTrace);
  const projected=renderQuery(events,{...options,messageId:'101',turnAudit:true,noText:true}).json;
  assert.equal(projected.memoryTrace.recalledCount,1);assert.equal(projected.memoryTrace.injectedChars,321);assert.equal(projected.memoryTrace.hits[0].recordId,recordId);
  assert.equal(projected.memoryTrace.hits[0].score,13.5);assert.equal(projected.memoryTrace.hits[0].topic,undefined);assert.equal(projected.memoryTrace.hits[0].matchedTerms,undefined);
  assert(!JSON.stringify(projected).includes('PRIVATE_'));
  const printed=[],consoleMock=t.mock.method(console,'log',value=>printed.push(value));
  try {assert.equal(runCli(['--runtime-root',root,'--since','all','--source','kurumi-memory','--turn-audit','--message-id','101','--json'],at+2000),0);} finally {consoleMock.mock.restore();}
  const cli=JSON.parse(printed[0]);assert.equal(cli.memoryTrace.recalledCount,1);assert.deepEqual(cli.memoryTrace.hits,[hit]);
  assert(renderQuery(events,{...options,messageId:'101',turnAudit:true}).lines.some(line=>line.includes('记忆召回 1')));
  ['memory-events.jsonl.1','memory-events.jsonl'].forEach((name,index)=>assert.deepEqual(fs.readFileSync(path.join(channel,name)),before[index]));
});

test('memory trace bounds/redacts matched terms and rejects arbitrary payload fields, identities and nonnumeric scores',()=>{
  const unsafe={...hit,topic:'Bearer synthetic-private-token',matchedTerms:['数分','数分','Bearer synthetic-private-token','sk-syntheticprivate1234567890','private@example.test','数'.repeat(41),'PRIVATE_LINE\nSECOND_LINE',...Array.from({length:30},(_,i)=>'term'+i)],score:NaN,text:'PRIVATE_TEXT'};
  const recalled=event('memory.context_recalled',{recordCount:2,injectedChars:400,hits:[unsafe,{...hit,recordId:'PRIVATE_ID',score:'PRIVATE_SCORE'}],query:'PRIVATE_RAW_QUERY'});
  const trace=buildTurnAudit([recalled]).memoryTrace;
  assert.equal(trace.hits.length,1);assert.equal(trace.hits[0].topic,'[REDACTED]');assert.equal(trace.hits[0].score,0);assert.equal(trace.hits[0].matchedTerms.length,16);
  for (const forbidden of ['synthetic-private-token','syntheticprivate1234567890','private@example.test','PRIVATE_','数'.repeat(41)]) assert(!JSON.stringify(trace).includes(forbidden));
  const empty=buildTurnAudit([event('agent.inbound',{text:'PRIVATE_UNRELATED'})]).memoryTrace;
  assert.deepEqual(empty,{recalledCount:0,injectedChars:0,hits:[],toolCalls:[],recordChanges:[]});
  const repeated=buildTurnAudit([event('memory.context_recalled',{recordCount:1,injectedChars:100,hits:[hit]}),event('memory.context_recalled',{recordCount:2,injectedChars:200,hits:[hit]}, {},1)]).memoryTrace;
  assert.equal(repeated.recalledCount,3);assert.equal(repeated.injectedChars,300);assert.equal(repeated.hits.length,2);
});
