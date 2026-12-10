import {withAccess} from '../../../tests/access-control/fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {EventEmitter} from 'node:events';
import {registerHooks} from 'node:module';
import {finalizeInboundContext,dispatchReplyWithBufferedBlockDispatcher} from 'openclaw/plugin-sdk/reply-dispatch-runtime';
import {account, ownerTarget, Ledger, MAX_IMAGE_BYTES, MAX_MEDIA_PER_PAYLOAD, sendPayload, sendImage, localImage, splitForQQ} from '../../../packages/qq-delivery/index.js';
import {sendQueuedText} from '../../../packages/qq-delivery/cron-text-feedback.js';
import {parseInbound,handleInbound,createOneBotInbound} from '../src/inbound.js';
import qqPlugin from '../index.js';
function fixture(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kurumi-channel-'));fs.writeFileSync(path.join(dir,'token'),'test',{mode:0o600});const cfg=withAccess({channels:{'kurumi-qq':{enabled:true,ownerId:'365999865',httpUrl:'http://127.0.0.1:1',wsUrl:'ws://127.0.0.1:2',httpTokenFile:path.join(dir,'token'),wsTokenFile:path.join(dir,'token'),stateDir:dir,mediaRoot:dir,sendLimit:10}}});return {dir,cfg,a:account(cfg)};}
const valid={post_type:'message',message_type:'private',self_id:123456789,user_id:365999865,message_id:789,message:[{type:'text',data:{text:'你好'}}]};
const pngs=[
 Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082','hex'),
 Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMYsAAAAASUVORK5CYII=','base64'),
];
function stagePngs(dir,count=2){
 fs.mkdirSync(dir,{recursive:true});
 return Array.from({length:count},(_,i)=>{const file=path.join(dir,`shot-${i}.png`);fs.writeFileSync(file,pngs[i%pngs.length]);return file;});
}
async function mockOneBot(t,cfg,{realHttp=false}={}){
 const calls=[];
 const receipt=action=>({status:'ok',retcode:0,data:action==='/get_login_info'?{user_id:valid.self_id}:{message_id:500+calls.length}});
 cfg.channels['kurumi-qq'].segmentDelayMs=0;
 if(!realHttp){
  t.mock.method(globalThis,'fetch',async(url,options)=>{
   const action=new URL(url).pathname;
   calls.push({path:action,...JSON.parse(options.body)});
   return Response.json(receipt(action));
  });
  return calls;
 }
 const server=http.createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  calls.push({path:req.url,...JSON.parse(body)});
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify(receipt(req.url)));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>server.close(r)));
 cfg.channels['kurumi-qq'].httpUrl='http://127.0.0.1:'+server.address().port;
 return calls;
}
for(const text of ['两张截图。','']){
 test(`Multiple local images preserve order, receipts and replay deduplication (${text?'text and reply':'empty text'})`,async t=>{
  const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const calls=await mockOneBot(t,cfg),mediaUrls=stagePngs(path.join(dir,'staged'));
  const receipts=[];let dispatched=0,handoffs=0;
  const args={cfg,to:'user:365999865',text,mediaUrls,key:'multi',...(text?{replyToId:'-12'}:{}),
   onTextPlan:()=>assert.fail('media payload must not create a text-only plan'),
   onPlatformSendDispatch:()=>{dispatched++;},assertDirectAdapterHandoff:()=>{handoffs++;},onDeliveryResult:r=>receipts.push(r)};
  assert.deepEqual(await sendPayload(args),{channel:'kurumi-qq',messageId:'502'});
  assert.deepEqual(calls,[
   {path:'/send_private_msg',user_id:365999865,message:[...(text?[
    {type:'reply',data:{id:'-12'}},{type:'text',data:{text}},
   ]:[]),{type:'image',data:{file:'base64://'+pngs[0].toString('base64')}}]},
   {path:'/send_private_msg',user_id:365999865,message:[{type:'image',data:{file:'base64://'+pngs[1].toString('base64')}}]},
  ]);
  assert.deepEqual(receipts.map(r=>r.messageId),['501','502']);
  assert.equal((await sendPayload(args)).messageId,'502');
  assert.equal(calls.length,2);assert.equal(dispatched,2);assert.equal(handoffs,2);
  assert.deepEqual(receipts.map(r=>r.messageId),['501','502','501','502']);
  const ledger=new Ledger(dir);
  try{assert.deepEqual(ledger.db.prepare('SELECT id,status,message_id FROM outbound ORDER BY id').all().map(r=>[r.id,r.status,r.message_id]),[
   ['multi:0','sent','501'],['multi:1','sent','502'],
  ]);}finally{ledger.close();}
 });
}
test('Multiple text pieces attach only the first image to the last piece, followed by image-only sends',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const calls=await mockOneBot(t,cfg),mediaUrls=stagePngs(path.join(dir,'staged'),3);
 await sendPayload({cfg,to:'user:365999865',text:'第一段。\n\n第二段。',replyToId:'12',mediaUrls,key:'pieces'});
 assert.deepEqual(calls.map(c=>c.message.map(s=>s.type)),[['reply','text'],['text','image'],['image'],['image']]);
 assert.deepEqual(calls.slice(0,2).map(c=>c.message.find(s=>s.type==='text').data.text),['第一段。','第二段。']);
 assert.deepEqual(calls.flatMap(c=>c.message.filter(s=>s.type==='image').map(s=>s.data.file)),mediaUrls.map(f=>'base64://'+fs.readFileSync(f).toString('base64')));
 const ledger=new Ledger(dir);
 try{assert.deepEqual(ledger.db.prepare('SELECT id FROM outbound ORDER BY id').all().map(r=>r.id),['pieces:0','pieces:1','pieces:2','pieces:3']);}finally{ledger.close();}
});
test('Media normalization preserves single-image fallback and accepts the exported maximum',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const calls=await mockOneBot(t,cfg),mediaUrls=stagePngs(path.join(dir,'staged'),MAX_MEDIA_PER_PAYLOAD);
 cfg.channels['kurumi-qq'].sendLimit=20;
 assert.equal(MAX_MEDIA_PER_PAYLOAD,8);
 for(const [i,media] of [
  {mediaUrl:mediaUrls[0]},
  {mediaUrl:mediaUrls[0],mediaUrls:[]},
  {mediaUrl:path.join(dir,'not-found.png'),mediaUrls:[mediaUrls[0]]},
 ].entries())await sendPayload({cfg,to:'user:365999865',text:'截图。',replyToId:'12',key:'single-'+i,...media});
 assert.deepEqual(calls.map(c=>c.message),Array.from({length:3},()=>[
  {type:'reply',data:{id:'12'}},{type:'text',data:{text:'截图。'}},{type:'image',data:{file:'base64://'+pngs[0].toString('base64')}},
 ]));
 assert.deepEqual(await sendPayload({cfg,to:'user:365999865',mediaUrls:[],key:'empty'}),{channel:'kurumi-qq',messageId:''});
 assert.equal(calls.length,3);
 await sendPayload({cfg,to:'user:365999865',mediaUrls,key:'maximum'});
 assert.equal(calls.length,3+MAX_MEDIA_PER_PAYLOAD);
 assert(calls.slice(3).every(c=>c.message.length===1&&c.message[0].type==='image'));
});
test('The entire media batch is validated before text plans, ledger reservations or HTTP calls',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const calls=await mockOneBot(t,cfg),mediaRoot=path.join(dir,'staged');
 cfg.channels['kurumi-qq'].mediaRoot=mediaRoot;
 const [first]=stagePngs(mediaRoot),outside=path.join(dir,'private.png'),escape=path.join(mediaRoot,'escape.png');
 fs.writeFileSync(outside,pngs[0]);fs.symlinkSync(outside,escape);
 const notImage=path.join(mediaRoot,'invalid.png'),oversized=path.join(mediaRoot,'oversized.png');
 fs.writeFileSync(notImage,'not an image');
 const big=Buffer.alloc(MAX_IMAGE_BYTES+1);pngs[0].copy(big);fs.writeFileSync(oversized,big);
 const ledger=new Ledger(dir);t.after(()=>ledger.close());
 const cases=[
  ['outside root',{mediaUrls:[first,outside]},/outside staged media/],
  ['symlink escape',{mediaUrls:[first,escape]},/outside staged media/],
  ['non-image bytes',{mediaUrls:[first,notImage]},/Unsupported image bytes/],
  ['over 8 MiB',{mediaUrls:[first,oversized]},/exceeds 8 MiB/],
  ...['','  ',null,undefined,42,{}].map(value=>['invalid item '+String(value),{mediaUrls:[first,value]},/Invalid mediaUrl/]),
  ['sparse array',{mediaUrls:[first,,]},/Invalid mediaUrl/],
  ...[null,first,{}].map(value=>['non-array '+String(value),{mediaUrls:value},/Invalid mediaUrls$/]),
  ['too many images',{mediaUrls:Array(MAX_MEDIA_PER_PAYLOAD+1).fill(first)},/Too many media attachments \(max 8\)/],
 ];
 for(const [label,media,expected] of cases)await t.test(label,async()=>{
  await assert.rejects(sendPayload({cfg,to:'user:365999865',text:'must not send',mediaUrl:first,key:'invalid',...media,
   onTextPlan:()=>assert.fail('unexpected text plan'),onPlatformSendDispatch:()=>assert.fail('unexpected dispatch'),
   onDeliveryResult:()=>assert.fail('unexpected receipt'),assertDirectAdapterHandoff:()=>assert.fail('unexpected handoff')}),expected);
  assert.equal(calls.length,0);
  assert.equal(ledger.db.prepare('SELECT COUNT(*) n FROM outbound').get().n,0);
 });
});
test('Cron mediaUrls bypass text-only feedback preparation',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const calls=await mockOneBot(t,cfg),mediaUrls=stagePngs(path.join(dir,'staged'));
 await sendQueuedText({cfg,to:'user:365999865',text:'截图。',mediaUrls,
  deliveryQueueId:'cron-direct-delivery:v1:cron:12345678-1234-1234-1234-123456789abc:123:kurumi-qq:default:365999865:'});
 assert.deepEqual(calls.map(c=>c.path),['/send_private_msg','/send_private_msg']);
 assert.deepEqual(calls.map(c=>c.message.map(s=>s.type)),[['text','image'],['image']]);
});
test('binary image delivery shares the private OneBot transport, durable deduplication and quota', async t => {
 const {cfg,dir}=fixture(), calls=[];
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const server=http.createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  calls.push({path:req.url,...JSON.parse(body)});
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({status:'ok',retcode:0,data:{message_id:901}}));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try{
  cfg.channels['kurumi-qq'].httpUrl='http://127.0.0.1:'+server.address().port;
  const bytes=Buffer.from('RIFF0000WEBP'),opts={cfg,to:'user:365999865',bytes,contentType:'image/webp',key:'requested',text:'Source',dailyLimit:1};
  await assert.rejects(sendImage({...opts,to:'group:365999865'}));
  await assert.rejects(sendImage({...opts,contentType:'image/png'}),/Invalid QQ image/);
  assert.equal((await sendImage(opts)).messageId,'901');
  assert.equal((await sendImage(opts)).messageId,'901');
  await assert.rejects(sendImage({...opts,key:'second'}),{code:'qq_category_daily_limit'});
  assert.deepEqual(calls,[{path:'/send_private_msg',user_id:365999865,message:[
   {type:'text',data:{text:'Source'}},{type:'image',data:{file:'base64://'+bytes.toString('base64')}},
  ]}]);
 }finally{await new Promise(r=>server.close(r));}
});
test('Owner and endpoint validation fail closed',()=>{const {a,cfg}=fixture();assert.equal(ownerTarget('user:365999865',a),'365999865');for(const to of ['group:365999865','123456','365999865x','user:365999865:thread'])assert.throws(()=>ownerTarget(to,a));cfg.channels['kurumi-qq'].httpUrl='http://example.com';assert.throws(()=>account(cfg));});
test('Reject group, stranger, self, wrong bot, malformed event',()=>{const {a}=fixture();assert.equal(parseInbound(valid,a,'123456789').text,'你好');for(const patch of [{message_type:'group'},{user_id:777777},{self_id:999999},{message_id:0},{message:'[CQ:at,qq=all]'}])assert.equal(parseInbound({...valid,...patch},a,'123456789'),null);});
test('CQ text is literal, not metadata',()=>{const {a}=fixture();const r=parseInbound({...valid,message:[{type:'text',data:{text:'[CQ:reply,id=1]'}}]},a,'123456789');assert.equal(r.replyId,undefined);});
test('Platform nicknames are bounded display data; missing or mismatched sender metadata uses a neutral name',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const cases=[
  {sender:{user_id:valid.user_id,nickname:'  阿晴\n\u202e 🐈  '},expected:'阿晴 🐈'},
  {sender:{user_id:valid.user_id,nickname:'🐈'.repeat(100)},expected:'🐈'.repeat(80)},
  {sender:undefined,expected:'用户'},
  {sender:{user_id:valid.user_id,nickname:'\u0000\n\u200b '},expected:'用户'},
  {sender:{user_id:777777,nickname:'假冒昵称'},expected:'用户'},
  {sender:{user_id:valid.user_id,nickname:42},expected:'用户'},
 ];
 const seen=[];
 const runtime={channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},session:{resolveStorePath:()=>'/test',recordInboundSession:async()=>{}},reply:{finalizeInboundContext:x=>x,dispatchReplyWithBufferedBlockDispatcher:async({ctx})=>seen.push(ctx)}}};
 for(const [i,item] of cases.entries()){
  await handleInbound({cfg,runtime,event:{...valid,message_id:900+i,sender:item.sender},selfId:'123456789'});
  const ctx=seen.at(-1);
  assert.equal(ctx.SenderName,item.expected);assert(ctx.SenderName.isWellFormed());
  assert.equal(ctx.SenderId,'365999865');assert.equal(ctx.OriginatingTo,'user:365999865');
  assert.equal(ctx.SessionKey,'agent:main:kurumi-qq:direct:365999865');assert.equal(ctx.CommandAuthorized,true);
 }
});
test('Durable ingress and egress survive restart, unknown cannot be reserved again',()=>{const {dir}=fixture();let l=new Ledger(dir);assert(l.admit('m'));assert(!l.admit('m'));assert.equal(l.reserve('send',1),null);l.close();l=new Ledger(dir);assert(!l.admit('m'));assert.equal(l.reserve('send',1).status,'unknown');assert.throws(()=>l.reserve('second',1),/budget/);l.close();});
test('Unicode chunking never breaks surrogate pairs',()=>{const s='🐋'.repeat(20)+'\n结束';for(const limit of [1,2,7,12]){const xs=splitForQQ(s,limit);assert.equal(xs.join(''),s);assert(xs.every(x=>x.isWellFormed()));}});
test('Media rejects arbitrary files and symlink escapes',()=>{const {dir,a}=fixture();fs.writeFileSync(path.join(dir,'text'),'not an image');assert.throws(()=>localImage(path.join(dir,'text'),a));fs.symlinkSync('/etc/hosts',path.join(dir,'escape'));assert.throws(()=>localImage(path.join(dir,'escape'),a));});
test('Owner sendPayload accepts validated images under hostPaths.defaultWorkspace while rejecting escapes, redlines and non-images',async t=>{
 const {dir,cfg}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'kurumi-space-'));t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
 const outside=fs.mkdtempSync(path.join(os.tmpdir(),'kurumi-outside-'));t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
 cfg.plugins={entries:{'kurumi-host-control':{enabled:true,config:{hostPaths:{defaultWorkspace:workspace}}}}};
 const calls=await mockOneBot(t,cfg);
 const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082','hex');
 const sub=path.join(workspace,'cat-images');fs.mkdirSync(sub,{recursive:true});
 const validImg=path.join(sub,'cat.png');fs.writeFileSync(validImg,png);
 const outsideImg=path.join(outside,'outside.png');fs.writeFileSync(outsideImg,png);
 const escapeLink=path.join(sub,'escape.png');fs.symlinkSync(outsideImg,escapeLink);
 const redlineImg=path.join(sub,'.env');fs.writeFileSync(redlineImg,png);
 const notImg=path.join(sub,'note.txt');fs.writeFileSync(notImg,'plain text');
 const sent=await sendPayload({cfg,to:'user:365999865',text:'找到了猫图',mediaUrl:validImg,key:'ws-valid'});
 assert.equal(sent.messageId,'501');
 assert.equal(calls[0].message.find(s=>s.type==='image')?.data?.file,'base64://'+png.toString('base64'));
 await assert.rejects(sendPayload({cfg,to:'user:365999865',mediaUrl:outsideImg,key:'ws-outside'}),/Image outside staged media/);
 await assert.rejects(sendPayload({cfg,to:'user:365999865',mediaUrl:escapeLink,key:'ws-escape'}),/Image outside staged media/);
 await assert.rejects(sendPayload({cfg,to:'user:365999865',mediaUrl:redlineImg,key:'ws-redline'}),/Image outside staged media/);
 await assert.rejects(sendPayload({cfg,to:'user:365999865',mediaUrl:notImg,key:'ws-not-img'}),/Unsupported image bytes/);
 assert.equal(calls.length,1);
});
test('Real HTTP adapter validates private target, sends literal segments, deduplicates',async()=>{const {cfg}=fixture();const calls=[];const server=http.createServer(async(req,res)=>{let b='';for await(const c of req)b+=c;calls.push(JSON.parse(b));res.setHeader('content-type','application/json');res.end(JSON.stringify({status:'ok',retcode:0,data:{message_id:500+calls.length}}));});await new Promise(r=>server.listen(0,'127.0.0.1',r));cfg.channels['kurumi-qq'].httpUrl=`http://127.0.0.1:${server.address().port}`;try{const args={cfg,to:'user:365999865',text:'[CQ:at,qq=all] **你好**',replyToId:'-12',key:'same'};await sendPayload(args);await sendPayload(args);assert.equal(calls.length,1);assert.equal(calls[0].user_id,365999865);assert.equal(calls[0].message[0].type,'reply');assert.equal(calls[0].message[1].type,'text');await assert.rejects(sendPayload({...args,to:'group:123'}));assert.equal(calls.length,1);}finally{await new Promise(r=>server.close(r));}});
test('Inbound dispatch uses trusted sender, core route and only final delivery',async()=>{const {cfg}=fixture();let seen;const deliveries=[];const runtime={channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},session:{resolveStorePath:()=>'/test',recordInboundSession:async()=>{}},reply:{finalizeInboundContext:x=>x,dispatchReplyWithBufferedBlockDispatcher:async({ctx,dispatcherOptions})=>{seen=ctx;await dispatcherOptions.deliver({text:'private reasoning',isReasoning:true},{kind:'final'});await dispatcherOptions.deliver({text:'tool log'},{kind:'tool'});await dispatcherOptions.deliver({text:'你好'},{kind:'final'});}}}};const args={cfg,runtime,event:valid,selfId:'123456789',deliverOverride:async x=>deliveries.push(x)};assert((await handleInbound(args)).ok);assert((await handleInbound(args)).duplicate);assert.equal(seen.SenderId,'365999865');assert.equal(deliveries.length,1);assert.equal(deliveries[0].text,'你好');});
test('Host durable delivery ID deduplicates and cancellation fences physical I/O',async()=>{const {cfg}=fixture();let count=0;const server=http.createServer((req,res)=>{count++;res.end(JSON.stringify({status:'ok',retcode:0,data:{message_id:900+count}}));});await new Promise(r=>server.listen(0,'127.0.0.1',r));cfg.channels['kurumi-qq'].httpUrl=`http://127.0.0.1:${server.address().port}`;try{const args={cfg,to:'user:365999865',text:'durable',deliveryQueueId:'host-intent',deliveryPartIndex:2,replyToId:null};await sendPayload(args);await sendPayload(args);assert.equal(count,1);const c=new AbortController();c.abort();await assert.rejects(sendPayload({...args,deliveryQueueId:'canceled',signal:c.signal}));assert.equal(count,1);await assert.rejects(sendPayload({...args,deliveryQueueId:'revoked',assertDirectAdapterHandoff:()=>{throw Error('revoked');}}));assert.equal(count,1);}finally{await new Promise(r=>server.close(r));}});
test('Accepted request with lost receipt stays unknown and never automatically resends',async()=>{const {cfg,a}=fixture();let count=0;const server=http.createServer(async(req,res)=>{for await(const c of req){}count++;req.socket.destroy();});await new Promise(r=>server.listen(0,'127.0.0.1',r));cfg.channels['kurumi-qq'].httpUrl=`http://127.0.0.1:${server.address().port}`;try{const args={cfg,to:'user:365999865',text:'unknown',deliveryQueueId:'lost-receipt'};await assert.rejects(sendPayload(args));const reopened=new Ledger(a.stateDir);assert.equal(reopened.db.prepare('SELECT status FROM outbound').get().status,'unknown');reopened.close();await assert.rejects(sendPayload(args),/manual reconciliation/);assert.equal(count,1);}finally{await new Promise(r=>server.close(r));}});
test('Receipt observer failure does not repeat physical delivery',async()=>{const {cfg}=fixture();let count=0;const server=http.createServer((req,res)=>{count++;res.end(JSON.stringify({status:'ok',retcode:0,data:{message_id:77}}));});await new Promise(r=>server.listen(0,'127.0.0.1',r));cfg.channels['kurumi-qq'].httpUrl=`http://127.0.0.1:${server.address().port}`;try{const args={cfg,to:'user:365999865',text:'receipt',deliveryQueueId:'observer'};await assert.rejects(sendPayload({...args,onDeliveryResult:()=>{throw Error('observer failed');}}));assert.equal((await sendPayload(args)).messageId,'77');assert.equal(count,1);}finally{await new Promise(r=>server.close(r));}});
test('Inbound dispatcher delivery failure is persisted rather than reported completed',async()=>{const {cfg,a}=fixture();const runtime={channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},session:{resolveStorePath:()=>'/test',recordInboundSession:async()=>{}},reply:{finalizeInboundContext:x=>x,dispatchReplyWithBufferedBlockDispatcher:async({dispatcherOptions})=>{dispatcherOptions.onError(Error('delivery rejected'));}}}};await assert.rejects(handleInbound({cfg,runtime,event:valid,selfId:'123456789'}),/delivery rejected/);const l=new Ledger(a.stateDir);assert.equal(l.db.prepare('SELECT status FROM inbound').get().status,'failed');l.close();});
test('Quoted confirmation remains outside original RawBody',async()=>{const {cfg}=fixture();const server=http.createServer((req,res)=>res.end(JSON.stringify({status:'ok',retcode:0,data:{message_type:'private',sender:{user_id:365999865},target_id:123456789,message:[{type:'text',data:{text:'确认 quoted-proposal'}}]}})));await new Promise(r=>server.listen(0,'127.0.0.1',r));cfg.channels['kurumi-qq'].httpUrl=`http://127.0.0.1:${server.address().port}`;let seen;const runtime={channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},session:{resolveStorePath:()=>'/test',recordInboundSession:async()=>{}},reply:{finalizeInboundContext:x=>x,dispatchReplyWithBufferedBlockDispatcher:async({ctx})=>{seen=ctx;}}}};try{await handleInbound({cfg,runtime,selfId:'123456789',event:{...valid,time:1791150000,message:[{type:'text',data:{text:'只是看看'}},{type:'reply',data:{id:'123'}}]}});assert.equal(seen.RawBody,'只是看看');assert.match(seen.BodyForAgent,/确认 quoted-proposal/);assert.equal(seen.Timestamp,1791150000000);}finally{await new Promise(r=>server.close(r));}});
test('Ingress provenance is explicit; negative QQ IDs are still real messages',()=>{const {dir}=fixture();const l=new Ledger(dir);l.admit('-123','onebot');l.admit('-124','synthetic');const rows=l.db.prepare('SELECT origin FROM inbound ORDER BY id').all();assert.deepEqual(rows.map(x=>x.origin),['onebot','synthetic']);l.close();});

import {qqImageUrl,qqMediaFetchPolicy} from '../src/media.js';
test('real NT QQ image domain is accepted without widening arbitrary media access',()=>{assert.equal(new URL(qqImageUrl('https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=test&rkey=test')).hostname,'multimedia.nt.qq.com.cn');for(const url of ['http://multimedia.nt.qq.com.cn/download','https://multimedia.nt.qq.com.cn.evil.test/x','https://user:pass@multimedia.nt.qq.com.cn/x','https://multimedia.nt.qq.com.cn:8443/x','https://127.0.0.1/x'])assert.throws(()=>qqImageUrl(url),/Unsupported/);});
test('fake-IP media allowance is scoped to the exact QQ CDN host only',()=>{for(const host of ['multimedia.nt.qq.com.cn','p.qpic.cn']){const p=qqMediaFetchPolicy(`https://${host}/x`);assert.deepEqual(p.hostnameAllowlist,[host]);assert.equal(p.allowRfc2544BenchmarkRange,true);assert.equal(p.allowPrivateNetwork,undefined);assert.equal(p.dangerouslyAllowPrivateNetwork,undefined);}for(const url of ['http://p.qpic.cn/x','https://p.qpic.cn.evil.test/x','https://198.18.0.39/x','https://example.com/x'])assert.throws(()=>qqMediaFetchPolicy(url),/Unsupported/);});
test('Suppressed deliverReply calls explicitly return visibleReplySent=false while sent replies return undefined',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const results=[];const deliveries=[];
 const runtime={channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},session:{resolveStorePath:()=>'/test',recordInboundSession:async()=>{}},reply:{finalizeInboundContext:x=>x,dispatchReplyWithBufferedBlockDispatcher:async({dispatcherOptions})=>{
  const mediaUrl=path.join(dir,'shot.png');
  results.push(await dispatcherOptions.deliver({text:'non-commentary block with media',mediaUrl},{kind:'block'}));
  results.push(await dispatcherOptions.deliver({text:'non-commentary block'},{kind:'block'}));
  results.push(await dispatcherOptions.deliver({text:'正在检查页面…',isCommentary:true},{kind:'block'}));
  results.push(await dispatcherOptions.deliver({text:'正在检查页面…',isCommentary:true},{kind:'block'}));
  results.push(await dispatcherOptions.deliver({text:'private reasoning',isReasoning:true},{kind:'final'}));
  results.push(await dispatcherOptions.deliver({text:'tool log'},{kind:'tool'}));
  results.push(await dispatcherOptions.deliver({text:'已打开页面并截图',mediaUrl},{kind:'final'}));
 }}}};
 await handleInbound({cfg,runtime,event:valid,selfId:'123456789',deliverOverride:async x=>{deliveries.push(x);return {messageId:'m1'};}});
 assert.deepEqual(results,[
  {visibleReplySent:false},
  {visibleReplySent:false},
  undefined,
  {visibleReplySent:false},
  {visibleReplySent:false},
  {visibleReplySent:false},
  undefined,
 ]);
 assert.equal(deliveries.length,2);
 assert.equal(deliveries[0].text,'正在检查页面…');
 assert.equal(deliveries[0].mediaUrl,undefined);
 assert.equal(deliveries[1].text,'已打开页面并截图');
 assert.equal(deliveries[1].mediaUrl,path.join(dir,'shot.png'));
});
test('Real OpenClaw dispatcher preserves final text+media reply when suppressed media block fires first',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const prevStateDir=process.env.OPENCLAW_STATE_DIR;
 process.env.OPENCLAW_STATE_DIR=dir;
 t.after(()=>{if(prevStateDir===undefined)delete process.env.OPENCLAW_STATE_DIR;else process.env.OPENCLAW_STATE_DIR=prevStateDir;});
 const mediaDir=path.join(dir,'media','outbound');
 fs.mkdirSync(mediaDir,{recursive:true});
 const mediaUrl=path.join(mediaDir,'shot.png');
 fs.writeFileSync(mediaUrl,Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082','hex'));
 {
  const deliveries=[];
  const runtime={channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},session:{resolveStorePath:()=>path.join(dir,'sessions.json'),recordInboundSession:async()=>{}},reply:{finalizeInboundContext,dispatchReplyWithBufferedBlockDispatcher:params=>dispatchReplyWithBufferedBlockDispatcher({...params,replyResolver:async(_ctx,opts)=>{
   await opts?.onBlockReply?.({text:'已打开页面并截图',mediaUrl,mediaUrls:[mediaUrl]});
   return {text:'已打开页面并截图',mediaUrl,mediaUrls:[mediaUrl]};
  }})}}};
  const r=await handleInbound({cfg,runtime,event:{...valid,message_id:9901},selfId:'123456789',deliverOverride:async x=>{deliveries.push(x);return {messageId:'9901'};}});
  assert.equal(r.ok,true);
  assert.equal(deliveries.length,1);
  assert.equal(deliveries[0].text,'已打开页面并截图');
  assert.equal(deliveries[0].mediaUrl,mediaUrl);
 }
 {
  const deliveries=[];
  const runtime={channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},session:{resolveStorePath:()=>path.join(dir,'sessions.json'),recordInboundSession:async()=>{}},reply:{finalizeInboundContext,dispatchReplyWithBufferedBlockDispatcher:params=>dispatchReplyWithBufferedBlockDispatcher({...params,replyResolver:async(_ctx,opts)=>{
   await opts?.onBlockReply?.({text:'正在打开页面…',isCommentary:true});
   await opts?.onBlockReply?.({text:'已打开页面并截图',mediaUrl,mediaUrls:[mediaUrl]});
   return {text:'已打开页面并截图',mediaUrl,mediaUrls:[mediaUrl]};
  }})}}};
  const r=await handleInbound({cfg,runtime,event:{...valid,message_id:9902},selfId:'123456789',deliverOverride:async x=>{deliveries.push(x);return {messageId:'9902'};}});
  assert.equal(r.ok,true);
  assert.equal(deliveries.length,2);
  assert.equal(deliveries[0].text,'正在打开页面…');
  assert.equal(deliveries[0].mediaUrl,undefined);
  assert.equal(deliveries[1].text,'已打开页面并截图');
  assert.equal(deliveries[1].mediaUrl,mediaUrl);
 }
});
for(const realHttp of [false,true]){
test(`Real OpenClaw dispatcher delivers two final screenshots after a suppressed media block (${realHttp?'HTTP':'captured requests'})`,async t=>{
 const messageId=realHttp?9904:9903;
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const prevStateDir=process.env.OPENCLAW_STATE_DIR;
 process.env.OPENCLAW_STATE_DIR=dir;
 t.after(()=>{if(prevStateDir===undefined)delete process.env.OPENCLAW_STATE_DIR;else process.env.OPENCLAW_STATE_DIR=prevStateDir;});
 cfg.channels['kurumi-qq'].mediaRoot=path.join(dir,'media');
 const mediaUrls=stagePngs(path.join(dir,'media','outbound')),calls=await mockOneBot(t,cfg,{realHttp}),suppressed=[];
 const payload={text:'已打开页面并截取两张截图。',mediaUrl:mediaUrls[0],mediaUrls};
 const runtime={channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},
  session:{resolveStorePath:()=>path.join(dir,'sessions.json'),recordInboundSession:async()=>{}},
  reply:{finalizeInboundContext,dispatchReplyWithBufferedBlockDispatcher:params=>dispatchReplyWithBufferedBlockDispatcher({...params,
   dispatcherOptions:{...params.dispatcherOptions,deliver:async(p,info)=>{
    const result=await params.dispatcherOptions.deliver(p,info);
    if(info.kind==='block')suppressed.push(result);
    return result;
   }},replyResolver:async(_ctx,opts)=>{
    await opts.onBlockReply(payload);
    return payload;
   }})}}};
 const result=await handleInbound({cfg,runtime,event:{...valid,message_id:messageId},selfId:'123456789'});
 assert.equal(result.ok,true);
 assert.deepEqual(suppressed,[{visibleReplySent:false}]);
 assert.deepEqual(calls,[
  {path:'/send_private_msg',user_id:365999865,message:[{type:'text',data:{text:payload.text}},
   {type:'image',data:{file:'base64://'+pngs[0].toString('base64')}}]},
  {path:'/send_private_msg',user_id:365999865,message:[{type:'image',data:{file:'base64://'+pngs[1].toString('base64')}}]},
 ]);
 const ledger=new Ledger(dir);
 try{assert.equal(ledger.db.prepare('SELECT status FROM inbound WHERE id=?').get(`123456789:365999865:${messageId}`).status,'completed');}finally{ledger.close();}
});
}
test('testInbound capture retains multiple mediaUrls and the legacy single mediaUrl shape',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 cfg.channels['kurumi-qq'].testIngress=true;
 const calls=await mockOneBot(t,cfg),mediaUrls=stagePngs(path.join(dir,'staged')),methods={};let answer;
 const runtime={channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},
  session:{resolveStorePath:()=>path.join(dir,'sessions.json'),recordInboundSession:async()=>{}},
  reply:{finalizeInboundContext:x=>x,dispatchReplyWithBufferedBlockDispatcher:async({dispatcherOptions})=>{
   await dispatcherOptions.deliver(answer,{kind:'final'});
  }}}};
 qqPlugin.register({config:cfg,runtime,registerTrustedToolPolicy:()=>{},registerChannel:()=>{},registerTool:()=>{},on:()=>{},
  registerGatewayMethod:(name,handler,options)=>{assert.equal(options.scope,'operator.admin');methods[name]=handler;}});
 const cases=[
  {text:'两张截图。',mediaUrls},
  {text:'单张截图。',mediaUrls:[mediaUrls[0]]},
  {text:'兼容单图。',mediaUrl:mediaUrls[0],mediaUrls:[]},
 ];
 for(const [i,payload] of cases.entries()){
  answer=payload;let response;
  await methods['kurumi-qq.testInbound']({params:{capture:true,event:{...valid,message_id:9950+i}},hasCurrentClientAuthority:()=>true,
   respond:(ok,result,error)=>{assert.equal(ok,true,JSON.stringify(error));response=result;}});
  assert.equal(response.ok,true);
  assert.deepEqual(response.captured,[{text:payload.text,mediaUrl:mediaUrls[0],...(i===0?{mediaUrls}:{})}]);
 }
 assert.deepEqual(calls.map(c=>c.path),['/get_login_info','/get_login_info','/get_login_info']);
});
test('Delivery error logs contain only a bounded, single-line summary with tokens and base64 redacted',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const sensitive=Object.assign(Error('failed\n  Bearer synthetic-secret\tbase64://QUJD+/==  bEaReR second-secret'),{
  code:'QQ_SEND_FAILED',request:{text:'PRIVATE_CHAT_SENTINEL'},stack:'PRIVATE_STACK_SENTINEL',
 });
 const cases=[
  [sensitive,'QQ_SEND_FAILED: failed Bearer [REDACTED] base64://[redacted] Bearer [REDACTED]'],
  [Object.assign(Error('delivery\n  rejected'),{code:'  '}),'delivery rejected'],
  [Object.assign(Error('typed code'),{code:42}),'typed code'],
  ['string\n  rejection','string rejection'],
  [{code:'QQ_EMPTY',message:''},'QQ_EMPTY: [object Object]'],
  [Error('x'.repeat(300)),'x'.repeat(160)],
 ];
 for(const [i,[error,expected]] of cases.entries()){
  const logs=[];
  const runtime={channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},
   session:{resolveStorePath:()=>path.join(dir,'sessions.json'),recordInboundSession:async()=>{}},
   reply:{finalizeInboundContext:x=>x,dispatchReplyWithBufferedBlockDispatcher:async({dispatcherOptions})=>dispatcherOptions.onError(error)}}};
  await assert.rejects(handleInbound({cfg,runtime,event:{...valid,message_id:9960+i},selfId:'123456789',log:{error:(...args)=>logs.push(args)}}),e=>e===error);
  assert.deepEqual(logs,[[`Kurumi QQ reply delivery failed: ${expected}`]]);
  assert(expected.length<=160);assert(!/\s{2}|[\r\n\t]/.test(expected));
  assert(!JSON.stringify(logs).includes('synthetic-secret'));assert(!JSON.stringify(logs).includes('second-secret'));
  assert(!JSON.stringify(logs).includes('QUJD+/=='));assert(!JSON.stringify(logs).includes('PRIVATE_'));
 }
 const ledger=new Ledger(dir);
 try{assert.equal(ledger.db.prepare("SELECT COUNT(*) n FROM inbound WHERE status='failed'").get().n,cases.length);}finally{ledger.close();}
});

function inboundRuntime(dispatch) {
 return {channel:{routing:{resolveAgentRoute:()=>({agentId:'main',sessionKey:'agent:main:kurumi-qq:direct:365999865'})},
  session:{resolveStorePath:()=>'/fixture',recordInboundSession:async()=>{}},
  reply:{finalizeInboundContext:x=>x,dispatchReplyWithBufferedBlockDispatcher:dispatch}}};
}
function silentDrops(dir) {
 const file=path.join(dir,'trace-events.jsonl');
 return fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse).filter(row=>row.kind==='qq.silent_drop_suspected'):[];
}
for(const [name,dispatch,expected] of [
 ['assistant started',async({replyOptions})=>replyOptions.onAssistantMessageStart(),{suppressedBlockCount:0,suppressedFinalCount:0,assistantStarted:true}],
 ['suppressed block and final',async({dispatcherOptions})=>{
  await dispatcherOptions.deliver({text:'non-commentary block'},{kind:'block'});
  await dispatcherOptions.deliver({text:'private reasoning',isReasoning:true},{kind:'final'});
 },{suppressedBlockCount:1,suppressedFinalCount:1,assistantStarted:false}],
 ['empty progress',async({replyOptions})=>{replyOptions.onAssistantMessageStart();await replyOptions.onToolStart();},
  {suppressedBlockCount:1,suppressedFinalCount:0,assistantStarted:true}],
])test(`A completed zero-outbound turn alerts on ${name} without failing its ledger`,async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const warnings=[];
 const result=await handleInbound({cfg,runtime:inboundRuntime(dispatch),event:valid,selfId:'123456789',
  log:{warn:message=>warnings.push(message)},deliverOverride:async()=>assert.fail('suppressed replies must not send')});
 assert.equal(result.ok,true);
 assert.deepEqual(warnings,['Kurumi QQ turn completed with zero outbound deliveries']);
 const [event]=silentDrops(dir);assert.equal(silentDrops(dir).length,1);
 assert.deepEqual(event.correlation,{qqMessageId:'789',sessionKey:'agent:main:kurumi-qq:direct:365999865',senderId:'365999865'});
 assert.deepEqual(event.data,{level:'warn',status:'failed',code:'qq_silent_drop_suspected',deliveredCount:0,...expected});
 const ledger=new Ledger(dir);try{assert.equal(ledger.db.prepare('SELECT status FROM inbound').get().status,'completed');}finally{ledger.close();}
});
for(const payload of [{text:'已完成'},{text:'NO_REPLY'},{text:' HEARTBEAT_OK '},{text:'internal silent body',isSilent:true}]){
 test(`Delivered or intentionally silent replies do not raise silent-drop alerts (${JSON.stringify(payload)})`,async t=>{
  const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let delivered=0;const warnings=[];
  const runtime=inboundRuntime(async({dispatcherOptions,replyOptions})=>{
   replyOptions.onAssistantMessageStart();await dispatcherOptions.deliver(payload,{kind:'final'});
  });
  assert((await handleInbound({cfg,runtime,event:valid,selfId:'123456789',log:{warn:line=>warnings.push(line)},deliverOverride:async()=>{delivered++;}})).ok);
  assert.equal(delivered,payload.text==='已完成'?1:0);
  assert.deepEqual(silentDrops(dir),[]);assert.deepEqual(warnings,[]);
 });
}
test('Unavailable diagnostic sinks cannot change a successful inbound return or ledger state',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const sink=path.join(dir,'not-a-directory');fs.writeFileSync(sink,'fixture');
 const runtime=inboundRuntime(async({replyOptions})=>{
  replyOptions.onAssistantMessageStart();cfg.channels['kurumi-qq'].stateDir=sink;
 });
 assert((await handleInbound({cfg,runtime,event:valid,selfId:'123456789'})).ok);
 const ledger=new Ledger(dir);try{assert.equal(ledger.db.prepare('SELECT status FROM inbound').get().status,'completed');}finally{ledger.close();}
});
test('Buffered inbound failures retain a sanitized cause in host logs',{timeout:5000},async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const failure=Object.assign(Error('failed\n Bearer fixture-secret base64://QUJD https://user:pass@example.test/path'),{code:'INBOUND_FAILED',request:{text:'PRIVATE_CHAT'}});
 const logged=Promise.withResolvers(),logs=[];
 const inbound=createOneBotInbound({cfg,selfId:'123456789',runtime:inboundRuntime(async()=>{throw failure;}),
  log:{error:line=>{logs.push(line);logged.resolve();}}});
 t.after(()=>inbound.close());
 await inbound.enqueue(valid);await logged.promise;
 assert.deepEqual(logs,['Kurumi QQ inbound failed; see task state: INBOUND_FAILED: failed Bearer [REDACTED] base64://[redacted] https://[redacted]@example.test/path']);
 const ledger=new Ledger(dir);try{assert.equal(ledger.db.prepare('SELECT status FROM inbound').get().status,'failed');}finally{ledger.close();}
});
test('Gateway enqueue and socket errors log bounded sanitized summaries without using a network',{timeout:5000},async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 await mockOneBot(t,cfg);
 const socket=new EventEmitter();socket.close=()=>{};
 const key='kurumi-qq-log-fixture';globalThis[key]=socket;t.after(()=>delete globalThis[key]);
 const url=new URL('../index.js?logging-fixture',import.meta.url).href;
 const hook=registerHooks({resolve(specifier,context,next){
  if(specifier==='ws'&&context.parentURL===url)return {url:'data:text/javascript,'+encodeURIComponent(`export default class {constructor(){return globalThis[${JSON.stringify(key)}];}}`),shortCircuit:true};
  return next(specifier,context);
 }});
 let gateway;try{gateway=(await import(url)).plugin.gateway;}finally{hook.deregister();}
 const controller=new AbortController(),reported=Promise.withResolvers(),logs=[];
 const failure=Object.assign(Error('failed\n Bearer fixture-secret sk-fixture0123456789 base64://QUJD https://user:pass@example.test/path'),{code:'QQ_FAILED',request:{text:'PRIVATE_CHAT'}});
 const runtime=inboundRuntime(async()=>{});runtime.channel.routing.resolveAgentRoute=()=>{throw failure;};
 const task=gateway.startAccount({cfg,account:account(cfg),abortSignal:controller.signal,setStatus(){},getStatus:()=>({}),
  log:{error:line=>{logs.push(line);reported.resolve();},warn:line=>logs.push(line)}},{runtime});
 try{
  // Login is a mocked fetch; waiting one microtask lets the gateway install listeners.
  while(socket.listenerCount('message')===0)await new Promise(resolve=>setImmediate(resolve));
  socket.emit('message',Buffer.from(JSON.stringify(valid)));await reported.promise;
  socket.emit('error',failure);
  const summary='QQ_FAILED: failed Bearer [REDACTED] [REDACTED] base64://[redacted] https://[redacted]@example.test/path';
  assert.deepEqual(logs,[`Kurumi QQ inbound failed; see task state: ${summary}`,`Kurumi QQ socket error: ${summary}`]);
  assert(!JSON.stringify(logs).includes('PRIVATE_CHAT'));
 }finally{controller.abort();await task;}
});
test('OpenClaw isFallbackNotice payloads are suppressed from QQ chat and logged as metadata-only trace events',async t=>{
 const {cfg,dir}=fixture();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const deliveries=[],results=[];
 const runtime=inboundRuntime(async({dispatcherOptions})=>{
  results.push(await dispatcherOptions.deliver({text:'↪️ Model Fallback cleared: cortex-high/gpt-6.1-sol (was deepseek/deepseek-flash)',isFallbackNotice:true},{kind:'final'}));
  results.push(await dispatcherOptions.deliver({text:'嗯，我在呢。'},{kind:'final'}));
 });
 const r=await handleInbound({cfg,runtime,event:{...valid,message_id:9951},selfId:'123456789',deliverOverride:async x=>{deliveries.push(x);return {messageId:'9951'};}});
 assert.equal(r.ok,true);
 assert.deepEqual(results,[{visibleReplySent:false},undefined]);
 assert.deepEqual(deliveries.map(x=>x.text),['嗯，我在呢。']);
 const traces=fs.readFileSync(path.join(dir,'trace-events.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
 const suppressed=traces.find(row=>row.kind==='qq.fallback_notice_suppressed');
 assert(suppressed);
 assert.equal(suppressed.data.phase,'cleared');
 assert(!JSON.stringify(suppressed).includes('deepseek-flash'));
});
