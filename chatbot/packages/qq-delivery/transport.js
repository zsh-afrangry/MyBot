import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {account,ownerTarget,token} from './config.js';
import {Ledger} from './ledger.js';
import {setTimeout as pause} from 'node:timers/promises';
import {presentForQQ} from './presentation.js';
import {imageType, MAX_IMAGE_BYTES} from './image.js';
import {imageDeliveryPrefix, recordImageFeedback, subjectDeliveryPrefix, writeImageFeedback} from './image-feedback.js';
import {observeFeedback} from '../feedback-core/index.js';
import {isRedlineFilename} from '../host-paths/index.js';
export const MAX_MEDIA_PER_PAYLOAD = 8;
export async function onebot(a,action,params,signal,{timeoutMs=15000}={}){
 const r=await fetch(new URL('/'+action,a.httpUrl),{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token(a,'http')}`},body:JSON.stringify(params),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs)});
 if(!r.ok)throw Error(`OneBot HTTP ${r.status}`);
 const data=await r.json();
 if(data?.status==='failed'&&Number.isInteger(data.retcode)&&data.retcode!==0)throw Object.assign(Error(`OneBot rejected action (${data.retcode})`),{rejected:true});
 if(data?.status!=='ok'||data.retcode!==0)throw Error('Invalid OneBot action receipt');
 return data.data;
}
export function localImage(file,a){
 // Only explicitly staged media (plus owner-configured workspace roots when supplied);
 // symlink escapes, redline filenames and arbitrary files are rejected.
 const stateRoot=a.stateDir&&fs.existsSync(a.stateDir)?fs.realpathSync(a.stateDir):undefined;
 const roots=[fs.realpathSync(a.mediaRoot)];
 for(const extra of a.extraMediaRoots??[]){
  if(typeof extra!=='string'||!path.isAbsolute(extra)||extra===path.parse(extra).root)continue;
  try{
   const stat=fs.lstatSync(extra);
   if(!stat.isDirectory()||stat.isSymbolicLink())continue;
   const real=fs.realpathSync(extra);
   if(stateRoot&&(real===stateRoot||real.startsWith(stateRoot+path.sep)))continue;
   roots.push(real);
  }catch{}
 }
 const target=fs.realpathSync(file.replace(/^file:\/\//,''));
 const matchedRoot=roots.find(root=>target.startsWith(root+path.sep));
 if(!matchedRoot||!fs.statSync(target).isFile())throw Error('Image outside staged media');
 if(path.relative(matchedRoot,target).split(path.sep).some(isRedlineFilename))throw Error('Image outside staged media');
 const bytes=fs.readFileSync(target);if(bytes.length>MAX_IMAGE_BYTES)throw Error('Image exceeds 8 MiB');
 if(!imageType(bytes))throw Error('Unsupported image bytes');
 return {type:'image',data:{file:'base64://'+bytes.toString('base64')}};
}
export async function sendSegments(cfg,to,message,id=randomUUID(),context={}){
 const a=account(cfg),target=ownerTarget(to,a);
 // Preserve legacy owner receipt keys; every member has a separate idempotency namespace.
 const subjectPrefix=subjectDeliveryPrefix(target,a.ownerId);
 id=subjectPrefix+id;
 const isSingleRecord=message.length===1&&message[0]?.type==='record';
 if(!Array.isArray(message)||!message.length||(!isSingleRecord&&message.some(x=>!['text','reply','image'].includes(x.type))))throw Error('Invalid message segments');
 context.signal?.throwIfAborted();
 const l=new Ledger(a.stateDir);
 try{
  const onReserve=context.onReserve && (db=>context.onReserve(db,id,target));
  const prior=l.reserve(id,a.sendLimit,a.dailySendLimit??120,context.quota?{...context.quota,prefix:subjectPrefix+context.quota.prefix}:undefined,null,onReserve);
  if(prior){
   if(prior.status==='sent')return {channel:'kurumi-qq',messageId:prior.message_id,...(context.reportReplay?{replayed:true}:{})};
   throw Object.assign(Error('Previous QQ send unresolved/failed; manual reconciliation required'),{code:'qq_receipt_unresolved'});
  }
  try{
   await context.onPlatformSendDispatch?.();
   context.signal?.throwIfAborted();context.assertDirectAdapterHandoff?.();
   ownerTarget(to,account(cfg));
   const r=await onebot(a,'send_private_msg',{user_id:Number(target),message},context.signal,context.timeoutMs?{timeoutMs:context.timeoutMs}:undefined);
   if(!Number.isSafeInteger(r?.message_id)||r.message_id===0)throw Error('Missing message receipt');
   l.sent(id,r.message_id);return {channel:'kurumi-qq',messageId:String(r.message_id)};
  }catch(e){if(e.rejected)l.failed(id);throw e;}
 }finally{l.close();}
}
export async function sendImage({cfg,to,bytes,contentType,key,text='',signal,dailyLimit=20,assertDirectAdapterHandoff,feedback}){
 signal?.throwIfAborted();
 if(typeof key!=='string'||!key||key.length>512)throw Error('Stable image delivery key required');
 const type=imageType(bytes);
 if(!type||bytes.length>MAX_IMAGE_BYTES||type!==contentType)throw Error('Invalid QQ image');
 if(typeof text!=='string'||text.length>500)throw Error('Invalid QQ image caption');
 const segments=[];
 if(text)segments.push({type:'text',data:{text}});
 segments.push({type:'image',data:{file:'base64://'+bytes.toString('base64')}});
 const observation = feedback && {...feedback, imageStatus: 'generated'};
 const onReserve = observation && ((db,id,peer)=>observeFeedback(observation.action, observation.log,
   ()=>writeImageFeedback(db,{...observation,id,peer,reserved:true})));
 try {
  return await sendSegments(cfg,to,segments,imageDeliveryPrefix+key,{signal,assertDirectAdapterHandoff,reportReplay:true,
   quota:{prefix:imageDeliveryPrefix,limit:dailyLimit},onReserve});
 }catch(error){
  if(observation)observeFeedback(observation.action,observation.log,()=>{
   assertDirectAdapterHandoff?.();
   recordImageFeedback(cfg,{...observation,to,key});
  });
  throw error;
 }
}
export async function sendImages({cfg,to,images,text='',key,signal,dailyLimit=20,assertDirectAdapterHandoff,feedback}){
 signal?.throwIfAborted();
 if(typeof key!=='string'||!key||key.length>512)throw Error('Stable image delivery key required');
 if(!Array.isArray(images)||images.length<1||images.length>MAX_MEDIA_PER_PAYLOAD)throw Error(`Invalid QQ image batch (1..${MAX_MEDIA_PER_PAYLOAD})`);
 if(typeof text!=='string'||text.length>500)throw Error('Invalid QQ image caption');
 for(const item of images){
  const type=imageType(item?.bytes);
  if(!type||item.bytes.length>MAX_IMAGE_BYTES||type!==item.contentType)throw Error('Invalid QQ image');
 }
 const a=account(cfg);
 const segmentDelayMs=a.segmentDelayMs??450;
 const observation=feedback&&{...feedback,imageStatus:'generated'};
 const onReserveFirst=observation&&((db,id,peer)=>observeFeedback(observation.action,observation.log,
  ()=>writeImageFeedback(db,{...observation,id,peer,reserved:true})));
 const messageIds=[];
 let allReplayed=true;
 let prevReplayed=false;
 try{
  for(let i=0;i<images.length;i++){
   if(i>0&&!prevReplayed&&segmentDelayMs>0)await pause(segmentDelayMs,undefined,{signal});
   const segments=[];
   if(i===0&&text)segments.push({type:'text',data:{text}});
   segments.push({type:'image',data:{file:'base64://'+images[i].bytes.toString('base64')}});
   const res=await sendSegments(cfg,to,segments,`${imageDeliveryPrefix}${key}:${i}`,{
    signal,
    assertDirectAdapterHandoff,
    reportReplay:true,
    quota:{prefix:imageDeliveryPrefix,limit:dailyLimit},
    ...(i===0&&onReserveFirst?{onReserve:onReserveFirst}:{}),
   });
   messageIds.push(res.messageId);
   prevReplayed=Boolean(res.replayed);
   if(!res.replayed)allReplayed=false;
  }
  return {channel:'kurumi-qq',messageIds,...(allReplayed?{replayed:true}:{})};
 }catch(error){
  if(observation&&messageIds.length===0)observeFeedback(observation.action,observation.log,()=>{
   assertDirectAdapterHandoff?.();
   recordImageFeedback(cfg,{...observation,to,key:`${key}:0`});
  });
  throw error;
 }
}
export async function sendPayload({cfg,to,text='',mediaUrl,mediaUrls,replyToId,key,deliveryQueueId,deliveryPartIndex,signal,onPlatformSendDispatch,assertDirectAdapterHandoff,onDeliveryResult,onTextPlan}){
 key??=deliveryQueueId?`delivery:${deliveryQueueId}:${deliveryPartIndex??0}`:randomUUID();
 const a=account(cfg),target=ownerTarget(to,a);
 const hostControl=cfg.plugins?.entries?.['kurumi-host-control'];
 const ownerWorkspace=target===a.ownerId&&hostControl?.enabled===true&&typeof hostControl.config?.hostPaths?.defaultWorkspace==='string'
  ?hostControl.config.hostPaths.defaultWorkspace:undefined;
 const mediaAccount=target===a.ownerId
  ?(ownerWorkspace?{...a,extraMediaRoots:[ownerWorkspace]}:a)
  :{...a,mediaRoot:path.join(a.mediaRoot,'subjects',target)};
 if(replyToId!=null&&!/^-?[1-9]\d*$/.test(String(replyToId)))throw Error('Invalid reply id');
 if(mediaUrls!==undefined&&!Array.isArray(mediaUrls))throw Error('Invalid mediaUrls');
 const rawUrls=Array.isArray(mediaUrls)&&mediaUrls.length?mediaUrls:(mediaUrl?[mediaUrl]:[]);
 for(const u of rawUrls)if(typeof u!=='string'||!u.trim())throw Error('Invalid mediaUrl');
 if(rawUrls.length>MAX_MEDIA_PER_PAYLOAD)throw Error(`Too many media attachments (max ${MAX_MEDIA_PER_PAYLOAD})`);
 // Validate the entire batch before planning, reserving or sending any part.
 const medias=rawUrls.map(u=>localImage(u,mediaAccount));
 const {pieces,paced}=presentForQQ(text,a.chunkLimit??1200,a.naturalSegments!==false);
 if(!pieces.length&&medias.length)pieces.push('');
 if(pieces.length&&!medias.length)onTextPlan?.(subjectDeliveryPrefix(target,a.ownerId)+key,pieces.length);
 const segmentDelayMs=a.segmentDelayMs??450;
 let last;
 for(let i=0;i<pieces.length;i++){
  if(i>0&&paced&&segmentDelayMs>0)await pause(segmentDelayMs,undefined,{signal});
  const message=[];
  if(i===0&&replyToId)message.push({type:'reply',data:{id:String(replyToId)}});
  if(pieces[i])message.push({type:'text',data:{text:pieces[i]}});
  if(i===pieces.length-1&&medias[0])message.push(medias[0]);
  last=await sendSegments(cfg,to,message,`${key}:${i}`,{signal,onPlatformSendDispatch,assertDirectAdapterHandoff});
  await onDeliveryResult?.(last);
 }
 for(let j=1;j<medias.length;j++){
  const step=pieces.length+(j-1);
  if(segmentDelayMs>0)await pause(segmentDelayMs,undefined,{signal});
  last=await sendSegments(cfg,to,[medias[j]],`${key}:${step}`,{signal,onPlatformSendDispatch,assertDirectAdapterHandoff});
  await onDeliveryResult?.(last);
 }
 return last??{channel:'kurumi-qq',messageId:''};
}
