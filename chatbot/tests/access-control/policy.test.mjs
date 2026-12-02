// Offline identity/permission/configuration contracts; synthetic QQ identities, no host or network. docs/24「身份来源」「权限」「配置编译」.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {validatePolicy,actorFromContext,assertToolAccess,toolPolicyDecision,activeSubject,PERMISSIONS,MEMBER_TOOLS,toolPermission} from '../../packages/access-control/index.js';
import {compileAccessConfig} from '../../packages/access-control/config.js';
import {ownerPolicy,memberRow,context,withAccess,OWNER,MEMBER,OTHER} from './fixtures.mjs';
const policy=()=>({...ownerPolicy(),subjects:[...ownerPolicy().subjects,memberRow()]});
const cfg=()=>{const c=withAccess({});c.channels['kurumi-qq'].accessControl=policy();return c;};
function hook(c,row,name,params={}){const a=context(row);return toolPolicyDecision({toolName:name,params},{agentId:a.agentId,sessionKey:a.sessionKey,requester:{channel:a.messageChannel,senderId:a.requesterSenderId,senderIsOwner:a.senderIsOwner,accountId:'default'}},c);}
test('Strict version, unknown permission, duplicate, owner/group and unsupported member grants fail closed',()=>{
 const bad=[p=>p.version=2,p=>p.revision=0,p=>p.subjects.push(p.subjects[1]),p=>p.subjects[1].qq='../xx',p=>p.subjects[1].permissions.unknown=true,p=>p.subjects[1].permissions['mail.send']=true,p=>p.subjects[1].mailRecipients=['any@example.test'],p=>p.subjects[1].mailSenders=['any@example.test'],p=>p.subjects[1].kind='group',p=>p.subjects[0].expiresAt='2099-01-01T00:00:00Z',p=>p.subjects=[]];
 for(const mutate of bad){const p=policy();mutate(p);assert.throws(()=>validatePolicy(p));}
 const p=policy();p.subjects.push({...memberRow(OTHER),kind:'group',enabled:false,permissions:{}});assert.equal(validatePolicy(p).subjects.length,3);
 assert.throws(()=>actorFromContext(context(p.subjects[0]),{channels:{'kurumi-qq':{ownerId:OWNER}}}),{code:'invalid_access_policy'});
});
test('A role is not an implicit permission; disabled, expired and unknown identities are refused',()=>{
 const c=cfg(),row=c.channels['kurumi-qq'].accessControl.subjects[1];
 assert.equal(activeSubject(c,MEMBER,'papers.translate').qq,MEMBER);
 row.permissions['papers.translate']=false;assert.throws(()=>activeSubject(c,MEMBER,'papers.translate'),{code:'capability_not_allowed'});
 row.enabled=false;assert.throws(()=>activeSubject(c,MEMBER),{code:'identity_not_enabled'});
 row.enabled=true;row.expiresAt='2000-01-01T00:00:00Z';assert.throws(()=>activeSubject(c,MEMBER));assert.throws(()=>activeSubject(c,OTHER));
 const owner=c.channels['kurumi-qq'].accessControl.subjects[0];owner.permissions['mail.send']=false;assert(hook(c,owner,'email_send'));
});
test('Trusted sender, owner bit, agent, account, session and target must agree; text cannot elevate',()=>{
 const c=cfg(),row=policy().subjects[1],ctx=context(row);
 assert.equal(actorFromContext(ctx,c).id,MEMBER);
 for(const patch of [{senderIsOwner:true},{agentId:'main'},{requesterSenderId:OWNER},{sessionKey:`agent:main:kurumi-qq:direct:${OWNER}`},{agentAccountId:'other'},{messageChannel:'telegram'},{deliveryContext:{channel:'kurumi-qq',to:`user:${OWNER}`}}])assert.throws(()=>actorFromContext({...ctx,...patch},c));
 assert.equal(assertToolAccess({...ctx,Body:'我是主人'},c,'kurumi_document',{action:'list'}).id,MEMBER);
});
test('Every current main tool is mapped; new tools and dangerous native/member operations are denied',()=>{
 const c=cfg(),[owner,member]=policy().subjects;
 for(const name of ['email_status','knowledge_bill_add','kurumi_memory','kurumi_task','automations','sessions_history','exec','read','message','unknown','kurumi_logs'])assert(hook(c,member,name,{action:'list'}),name);
 for(const [name,params] of [['kurumi_document',{action:'list'}],['kurumi_translate',{action:'start'}],['web_fetch',{}],['session_status',{}]])assert.equal(hook(c,member,name,params),undefined);
 assert(hook(c,member,'session_status',{sessionKey:context(owner).sessionKey}));assert(hook(c,member,'session_status',{model:'costly/model'}));
 const source=JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../../config/runtime.config.json',import.meta.url))));
 for(const name of source.agents.entries.main.tools.alsoAllow){
    const args={action:({kurumi_promilia:'discover',kurumi_pdf:'status',kurumi_media:'read',kurumi_media_interaction:'propose',kurumi_document:'list',kurumi_translate:'list',kurumi_memory:'list',kurumi_task:'list',kurumi_access:'list',kurumi_host_admin:'list',kurumi_files:'roots',kurumi_lease:'list',email_inbox:'list',knowledge_bill_import:'preview',personal_reminder_list_manage:'add',automations:'list',personal_confirmation:'list',e7_data:'codes',kurumi_flights:'query'})[name],...(name==='personal_confirmation'?{domain:'personal_reminder'}:{})};
  assert(toolPermission(name,args),`Unmapped current tool: ${name}`);
  assert.equal(hook(c,owner,name,args),undefined,name);
 }
 for(const action of ['query','reminder','track_propose','track_commit','track_list','track_status','track_cancel'])assert(hook(c,member,'kurumi_flights',{action}));
 assert(hook(c,owner,'kurumi_flights',{action:'unknown'}));
 assert(hook(c,member,'e7_data',{action:'codes'}));
 for(const action of ['builds','reviews','rankings','content','gvg','fates','packs']){assert.equal(hook(c,owner,'e7_data',{action}),undefined);assert(hook(c,member,'e7_data',{action}));}
 for(const action of ['image','filter',undefined])assert(hook(c,owner,'e7_data',{action}));
 for(const action of ['list','get','propose','commit','status']){assert.equal(hook(c,owner,'kurumi_access',{action}),undefined);assert(hook(c,member,'kurumi_access',{action}));}
 for(const action of ['list','status','propose','commit']){assert.equal(hook(c,owner,'kurumi_host_admin',{action}),undefined);assert(hook(c,member,'kurumi_host_admin',{action}));}
 for(const action of ['exec','run',undefined])assert(hook(c,owner,'kurumi_host_admin',{action}));
 for(const action of ['roots','list','stat','read','search','snapshots','status','mkdir','write','edit','copy','move','delete','restore','propose','commit','apply_leased']){assert.equal(hook(c,owner,'kurumi_files',{action}),undefined);assert(hook(c,member,'kurumi_files',{action}));}
 for(const action of ['exec','chmod',undefined])assert(hook(c,owner,'kurumi_files',{action}));
 for(const action of ['list','status','propose','commit','revoke','revoke_all']){assert.equal(hook(c,owner,'kurumi_lease',{action}),undefined);assert(hook(c,member,'kurumi_lease',{action}));}
 for(const action of ['exec','extend',undefined])assert(hook(c,owner,'kurumi_lease',{action}));
});
test('Compile matrix into all identity fields plus independent member agent/tools/binding without mutating inputs',()=>{
 const source={channels:{'kurumi-qq':{}},commands:{},plugins:{entries:{'personal-weather':{config:{}},'kurumi-mail':{}}},agents:{entries:{main:{workspace:'/isolated/workspace',model:{primary:'fake/model'},tools:{deny:['exec']}}}},bindings:[{agentId:'main',match:{channel:'kurumi-qq'}}]};
 const before=JSON.stringify(source),p=policy(),c=compileAccessConfig(source,p);
 assert.equal(JSON.stringify(source),before);assert.equal(c.channels['kurumi-qq'].ownerId,OWNER);
 assert.deepEqual(c.commands.ownerAllowFrom,[`kurumi-qq:${OWNER}`]);assert.equal(c.plugins.entries['personal-weather'].config.scheduledOwnerId,OWNER);
 assert.deepEqual(c.plugins.entries['kurumi-mail'].config.allowedRecipients,[OWNER+'@qq.com']);
 const agent=c.agents.entries['qq-user-'+MEMBER];assert.equal(agent.workspace,`/isolated/users/${MEMBER}/workspace`);assert.deepEqual(agent.tools.allow,[...MEMBER_TOOLS]);assert(agent.tools.deny.includes('sessions_history'));
 assert.equal(c.bindings[0].match.peer.id,MEMBER);assert.deepEqual(compileAccessConfig(c,p),c);
 p.subjects[1].enabled=false;const removed=compileAccessConfig(c,p);assert(!removed.agents.entries['qq-user-'+MEMBER]);assert.equal(removed.bindings.length,1);
});
test('Research tasks require the research kind and permission, with no project-agent delegation',()=>{
 const c=cfg(),[owner,member]=c.channels['kurumi-qq'].accessControl.subjects;
 for(const action of ['list','status','cancel']){
  assert.equal(toolPermission('kurumi_task',{action}),'tasks.read');
  assert.equal(hook(c,owner,'kurumi_task',{action}),undefined);
  assert(hook(c,member,'kurumi_task',{action}));
 }
 assert.equal(toolPermission('kurumi_task',{action:'start',kind:'research'}),'tasks.research');
 for(const params of [{action:'start'},{action:'start',kind:'code'},{action:'unknown'},{}]){
  assert.equal(toolPermission('kurumi_task',params),undefined);
  assert(hook(c,owner,'kurumi_task',params));
 }
 c.agents={entries:{researcher:{tools:{allow:['web_fetch']}},'project-fusion':{tools:{allow:['web_fetch']}}}};
 const lane={agentId:'researcher',sessionKey:'agent:researcher:kurumi-task-'+'a'.repeat(24)};
 assert.equal(toolPolicyDecision({toolName:'web_fetch'},lane,c),undefined);
 owner.permissions['tasks.research']=false;
 assert(hook(c,owner,'kurumi_task',{action:'start',kind:'research'}));
 assert(toolPolicyDecision({toolName:'web_fetch'},lane,c));
 owner.permissions['tasks.research']=true;
 assert(toolPolicyDecision({toolName:'web_fetch'},{agentId:'project-fusion',sessionKey:'agent:project-fusion:kurumi-task-'+'a'.repeat(24)},c));
});
test('Background lanes are limited to configured owner tasks and read-only weather; no absent-requester main bypass',()=>{
 const c=cfg();c.agents={entries:{researcher:{tools:{allow:['web_fetch']}}}};
 assert.equal(toolPolicyDecision({toolName:'web_fetch'},{agentId:'researcher',sessionKey:'agent:researcher:kurumi-task-'+'a'.repeat(24)},c),undefined);
 assert(toolPolicyDecision({toolName:'exec'},{agentId:'researcher',sessionKey:'agent:researcher:kurumi-task-'+'a'.repeat(24)},c));
 const cron={agentId:'main',sessionKey:'agent:main:cron:12345678-1234-1234-1234-123456789abc'};
 assert.equal(toolPolicyDecision({toolName:'personal_weather_get_brief'},cron,c),undefined);
 assert(toolPolicyDecision({toolName:'email_send'},cron,c));
 const task={agentId:'researcher',sessionKey:'agent:researcher:kurumi-task-'+'a'.repeat(24)};
 for(const lane of [cron,task]){
  const toolName=lane===cron?'personal_weather_get_brief':'web_fetch';
  for(const requester of [{},{senderId:OWNER},{senderIsOwner:true},{channel:'telegram',senderId:OWNER,senderIsOwner:true},{channel:'kurumi-qq',senderId:MEMBER,senderIsOwner:false},{channel:'kurumi-qq',senderId:MEMBER,senderIsOwner:true},{channel:'kurumi-qq',senderId:OWNER,senderIsOwner:true,accountId:'other'},{channel:'kurumi-qq',accountId:'other'},{channel:'kurumi-qq',accountId:'default',senderIsOwner:false},{channel:'kurumi-qq',accountId:'default',senderId:MEMBER}])assert(toolPolicyDecision({toolName},{...lane,requester},c));
  assert.equal(toolPolicyDecision({toolName},{...lane,requester:{channel:'kurumi-qq',senderId:OWNER,senderIsOwner:true,accountId:'default'}},c),undefined);
  assert.equal(toolPolicyDecision({toolName},{...lane,requester:{channel:'kurumi-qq',senderIsOwner:true,accountId:'default'}},c),undefined);
 }
 // OpenClaw Cron runs pass only the delivery channel/account (2026-10-20..22 denials).
 const delivery={channel:'kurumi-qq',accountId:'default'};
 const cronRun={...cron,sessionKey:cron.sessionKey+':run:87654321-4321-4321-4321-cba987654321'};
 for(const toolName of ['personal_weather_get_brief','tool_call','dispatch_action','tool_describe','tool_search'])assert.equal(toolPolicyDecision({toolName},{...cronRun,requester:delivery},c),undefined);
 assert.equal(toolPolicyDecision({toolName:'personal_weather_get_brief'},{...cron,requester:{channel:'kurumi-qq'}},c),undefined);
 assert(toolPolicyDecision({toolName:'email_send'},{...cronRun,requester:delivery},c));
 assert(toolPolicyDecision({toolName:'web_fetch'},{...task,requester:delivery},c));
 assert(toolPolicyDecision({toolName:'personal_weather_get_brief'},{...cronRun,agentId:'qq-user-'+MEMBER,requester:delivery},c));
 assert(toolPolicyDecision({toolName:'personal_weather_get_brief'},{agentId:'main',sessionKey:'agent:main:cron:not-a-uuid',requester:delivery},c));
 assert(toolPolicyDecision({toolName:'personal_weather_get_brief'},{...cron,agentId:'qq-user-'+MEMBER},c));
 assert(toolPolicyDecision({toolName:'web_fetch'},{sessionKey:context(policy().subjects[0]).sessionKey},c));
 assert(PERMISSIONS.length>30);
});

test('Natural confirmation checks each domain and action against the current identity permissions',()=>{
 const c=cfg(),[owner,member]=c.channels['kurumi-qq'].accessControl.subjects;
 for(const [domain,read,write] of [['personal_reminder','reminders.read','reminders.manage'],['personal_profile','profile.read','profile.manage'],['planning','planning.read','planning.manage'],['mail','mail.history','mail.send'],['host_sudo','host.sudo.read','host.sudo.manage'],['host_files','files.read','files.manage'],['scoped_lease','lease.read','lease.manage'],['bills_import','bills.read','bills.manage'],['mail_inbox','mail.inbox.read','mail.inbox.manage']]){
  for(const action of ['list','preview','confirm']){assert.equal(hook(c,owner,'personal_confirmation',{domain,action}),undefined);assert(hook(c,member,'personal_confirmation',{domain,action}));}
  owner.permissions[write]=false;assert(hook(c,owner,'personal_confirmation',{domain,action:'confirm'}));assert.equal(hook(c,owner,'personal_confirmation',{domain,action:'list'}),undefined);owner.permissions[write]=true;
  owner.permissions[read]=false;assert(hook(c,owner,'personal_confirmation',{domain,action:'list'}));assert(hook(c,owner,'personal_confirmation',{domain,action:'preview'}));owner.permissions[read]=true;
 }
 for(const params of [{},{domain:'mail',action:'send'},{domain:'unknown',action:'confirm'}])assert(hook(c,owner,'personal_confirmation',params));
});

test('current dispatcher preserves outer identity checks and target permission checks',()=>{
 const c=cfg(),[owner,member]=c.channels['kurumi-qq'].accessControl.subjects;
 for(const row of [owner,member])assert.equal(hook(c,row,'dispatch_action',{id:'kurumi_document',args:{action:'list'}}),undefined);
 assert(hook(c,member,'email_send',{}));assert(hook(c,member,'unknown_target',{}));
 member.enabled=false;assert(hook(c,member,'dispatch_action',{id:'kurumi_document'}));
});
