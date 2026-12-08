// Read-only operational health: valid scheduled jobs are not failures. No credentials or message contents.
import fs from 'node:fs';import {spawnSync} from 'node:child_process';import {DatabaseSync} from 'node:sqlite';import {rpc} from './rpc.mjs';import {account} from '../../chatbot/packages/qq-delivery/index.js';import {onebot} from '../../chatbot/packages/qq-delivery/index.js';
import {KnowledgeMapClient} from '../../chatbot/packages/knowledgemap-client/client.js';
import {readListSource} from '../../chatbot/plugins/personal-reminder-list/data-source.js';import {cronIssues} from './lib/health-cron.mjs';import {checkOrganizerHealth} from './lib/health-organizer.mjs';
const state='/home/afrangry/.openclaw-fusion',cfg=JSON.parse(fs.readFileSync(state+'/openclaw.json')),acceptance=process.argv.includes('--acceptance'),r={at:new Date().toISOString(),ok:true,issues:[]};
const issue=x=>{r.ok=false;r.issues.push(x);};
try{await rpc('health',{},8000);r.gateway=true;}catch{issue('Gateway is unavailable');r.gateway=false;}
try{const status=await onebot(account(cfg),'get_status',{});r.qq={online:status.online===true,good:status.good===true};if(!r.qq.online||!r.qq.good)issue('QQ client is offline or degraded');}catch{issue('OneBot status is unavailable');}
r.testIngress=cfg.channels['kurumi-qq'].testIngress===true;if(r.testIngress&&!acceptance)issue('Acceptance ingress is still enabled');
if(r.gateway){
 try{const status=await rpc('channels.status',{probe:true},10000);r.channel=status.channelAccounts?.['kurumi-qq']?.map(x=>({running:x.running,connected:x.connected}));if(!r.channel?.some(x=>x.running&&x.connected))issue('QQ channel is disconnected');}catch{issue('QQ channel probe failed');}
 try{const result=await rpc('cron.list',{includeDisabled:true,limit:100},10000);const jobs=result.jobs??[];r.cron={total:result.total??jobs.length,hasMore:result.hasMore??false,jobs:jobs.map(j=>({id:j.id,enabled:j.enabled,lastRunStatus:j.state?.lastRunStatus??null,lastStatus:j.state?.lastStatus??null,lastDeliveryStatus:j.state?.lastDeliveryStatus??null,nextRunAtMs:j.state?.nextRunAtMs??null}))};const failures=cronIssues(jobs);if(failures.length){r.cronFailures=failures;for(const failure of failures)issue(failure);}}catch{issue('Cron state is unavailable');}
 if(!r.testIngress){try{await rpc('kurumi-qq.testInbound',{},3000);issue('Acceptance RPC remains available');}catch(e){r.testMethodDisabled=/unknown method|not found/i.test(e.message);if(!r.testMethodDisabled)issue('Acceptance RPC removal not verified');}}
 if(cfg.plugins?.entries?.['kurumi-host-control']?.enabled===true){
  try{r.hostControl=(await rpc('kurumi-host-control.status',{},3000)).ready===true;}catch{r.hostControl=false;}
  if(!r.hostControl)issue('Host tool authorization is unavailable');
 }
}
for(const [name,file] of [['channel','channel/channel.sqlite'],['weather','state/personal-weather/weather.sqlite'],['reminders','state/personal-reminders/reminders.sqlite'],...(cfg.plugins?.entries?.['personal-reminder-list']?.enabled?[['reminderList','state/personal-reminder-list/list.sqlite']]:[])]){
 try{const db=new DatabaseSync(state+'/'+file,{readOnly:true});try{const check=db.prepare('PRAGMA quick_check').get();r[name+'Database']=Object.values(check)[0];if(r[name+'Database']!=='ok')issue(name+' database integrity error');if(name==='channel'){r.outbound=db.prepare('SELECT status,COUNT(*) count FROM outbound GROUP BY status').all();r.recentAttempts=db.prepare('SELECT COUNT(*) n FROM outbound WHERE at>=?').get(Date.now()-86400000).n;r.dailyLimit=cfg.channels['kurumi-qq'].dailySendLimit??120;if(r.recentAttempts>=r.dailyLimit)issue('QQ daily send quota exhausted');r.recentFailedInbound=db.prepare("SELECT COUNT(*) n FROM inbound WHERE status='failed' AND at>=?").get(Date.now()-86400000).n;}}finally{db.close();}}catch{issue(name+' database could not be checked');}
}
const sharedList=cfg.plugins?.entries?.['personal-reminder-list']?.config;
if((cfg.plugins?.entries?.['kurumi-host-control']??cfg.plugins?.entries?.['kurumi-qq'])?.config?.proactive?.enabled){
 try{
  r.proactive=await rpc('kurumi-proactive.status',{},5000);
  if(!r.proactive.control||!r.proactive.scheduler?.started)issue('Proactive service is unavailable');
  const db=new DatabaseSync(state+'/state/proactive/proactive.sqlite',{readOnly:true});
  try{
   r.proactive.database=Object.values(db.prepare('PRAGMA quick_check').get())[0];
   if(r.proactive.database!=='ok')issue('Proactive database integrity error');
   r.proactive.unknownMessages=db.prepare("SELECT COUNT(*) AS n FROM wake_message WHERE status='unknown'").get().n;
   if(r.proactive.unknownMessages)issue('Proactive delivery receipts require reconciliation');
  }finally{db.close();}
 }catch{issue('Proactive state could not be checked');}
}
if(sharedList?.dataSource==='knowledgemap'){
 try{const source=readListSource(state);if(!source||source.baseUrl!==sharedList.bridgeBaseUrl||source.tokenFile!==sharedList.bridgeTokenFile)issue('Reminder-list cutover marker is missing or differs from configuration');
 const status=await new KnowledgeMapClient({baseUrl:sharedList.bridgeBaseUrl,tokenFile:sharedList.bridgeTokenFile,trace(){}}).request('/api/assistant/status');r.knowledgeMap={ok:status.ok,contract:status.contract,domains:status.domains};if(status.ok!==true||status.contract!==1)issue('KnowledgeMap business contract is unavailable');
 }catch{issue('KnowledgeMap shared data API is unavailable');}
}
r.services={};for(const name of ['kurumi-fusion','qq-bridge','openclaw-gateway','snowluma','snowluma-qq',...(sharedList?.dataSource==='knowledgemap'?['knowledgemap-assistant']:[])]){const p=spawnSync('systemctl',['--user','show',name+'.service','-p','ActiveState','-p','UnitFileState'],{encoding:'utf8',timeout:3000});r.services[name]=Object.fromEntries((p.stdout??'').trim().split('\n').filter(x=>x.includes('=')).map(x=>x.split('=')));}
if(r.services['qq-bridge'].ActiveState==='active')issue('Old bridge is active: duplicate consumer risk');
if(!acceptance){if(r.services['kurumi-fusion'].ActiveState!=='active'||r.services['kurumi-fusion'].UnitFileState!=='enabled')issue('Fusion default service is not active and enabled');for(const name of ['openclaw-gateway'])if(r.services[name].ActiveState==='active')issue('Legacy assistant still active: '+name);}
if(cfg.plugins?.entries?.['kurumi-memory']?.config?.system?.enabled===true){try{r.memoryOrganizer=checkOrganizerHealth(state);if(r.memoryOrganizer.failing)issue(`Memory organizer failed ${r.memoryOrganizer.consecutiveFailures} consecutive runs (last error: ${r.memoryOrganizer.lastError})`);}catch{issue('Memory organizer health could not be checked');}}
console.log(JSON.stringify(r,null,2));if(!r.ok)process.exitCode=1;
