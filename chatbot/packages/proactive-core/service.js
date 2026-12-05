// Composition supplies the real host/model and a sender with a synchronous
// final-effect guard. No timers, concrete domain/plugin imports or production I/O.
import {decision,error} from './policy.js';
async function abortable(start,signal) {
  signal.throwIfAborted();let rejectAbort;
  const stopped=new Promise((_,reject)=>{rejectAbort=()=>reject(error('wake_aborted'));signal.addEventListener('abort',rejectAbort,{once:true});});
  try {return await Promise.race([Promise.resolve().then(()=>{signal.throwIfAborted();return start();}),stopped]);}
  finally {signal.removeEventListener('abort',rejectAbort);}
}
export function createWakeService({authority,runModel,sendText}) {
  return {
    async wake({eventKey,timeoutMs=180000,triggerKind,signal,writebackSignal=signal}) {
      signal?.throwIfAborted();
      const claim=authority.begin({eventKey,timeoutMs,triggerKind});
      if (claim.skip) return {status:'skipped',reason:claim.skip};
      const {handle,run}=claim,controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(),timeoutMs);
      const scopeSignal=AbortSignal.any([controller.signal,handle.signal,...(signal?[signal]:[])]);
      let sending=false;
      try {
        const result=decision(await abortable(()=>runModel({runId:run.run_id,binding:structuredClone(run.binding),signal:scopeSignal,externalSignal:writebackSignal}),scopeSignal));
        authority.assertCurrent(handle);
        if (result.kind!=='notify') return {status:authority.complete(handle,result.kind==='done'?'completed':'silent').status,runId:run.run_id};
        const delivery=authority.prepareDelivery(handle,result.text);sending=true;
        const receipt=await abortable(()=>Promise.resolve(sendText({route:delivery.route,key:delivery.key,text:result.text,signal:scopeSignal,
          assertCurrent:()=>{scopeSignal.throwIfAborted();delivery.assertCurrent();}})).then(receipt=>{
            delivery.recordReceipt(receipt);return receipt;
          }),scopeSignal);
        return {status:authority.recordReceipt(handle,receipt).status,runId:run.run_id};
      } catch (e) {
        const status=sending?authority.recordReceipt(handle,{status:'unknown'}).status
          :authority.complete(handle,'failed',/^(wake_|untrusted_|invalid_|night_)[a-z_]+$/.test(e.code??'')?e.code:'wake_run_failed').status;
        return {status,runId:run.run_id,reason:/^(wake_|untrusted_|invalid_|night_)[a-z_]+$/.test(e.code??'')?e.code:'wake_run_failed'};
      } finally {clearTimeout(timer);controller.abort();authority.release(handle);}
    },
  };
}
