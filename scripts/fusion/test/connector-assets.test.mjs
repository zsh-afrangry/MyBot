// Offline synthetic connector plans/credentials only; no real login or API use.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {MEDIA_ROOT,FLYCLAW_ROOT,externalRuntimeAssets,captureConnectorCredentials} from '../lib/external-runtime-assets.mjs';
import {artifactKindsForRestore} from '../lib/backup-layout.mjs';
import {remap,assertNoProduction,disableConnectorRecovery} from '../lib/recovery-isolation.mjs';

function fixture(){return {plugins:{entries:{
  'kurumi-media':{enabled:true,config:{bilibili:{account:'123456',pythonPath:MEDIA_ROOT+'/venv/bin/python',sessionPath:MEDIA_ROOT+'/credentials/dedicated.json',speechModelPath:MEDIA_ROOT+'/models/whisper-tiny'},schedule:{enabled:true,paused:false,grant:{enabled:true}},interaction:{enabled:true}}},
  'kurumi-flights':{enabled:true,config:{flyClawRoot:FLYCLAW_ROOT}},
}}};}
test('only configured dedicated connector dependencies enter the backward-compatible recovery plan',()=>{
  const cfg=fixture(),plan=externalRuntimeAssets(cfg);
  assert.deepEqual(plan.assets.map(a=>a.kind),['media-python','media-speech-model','flyclaw']);
  assert.deepEqual(plan.credentials,[{source:MEDIA_ROOT+'/credentials/dedicated.json',backup:'config/bilibili-dedicated-session.json'}]);
  assert.deepEqual(artifactKindsForRestore({formatVersion:3,scope:'fusion-only',externalRuntime:plan}),['openclaw','paper-python','exec-fence','media-python','media-speech-model','flyclaw']);
  for(const source of [MEDIA_ROOT+'/credentials/owner-test.json','/outside/session.json']){
    cfg.plugins.entries['kurumi-media'].config.bilibili.sessionPath=source;assert.throws(()=>externalRuntimeAssets(cfg),/dedicated/u);
  }
  assert.throws(()=>artifactKindsForRestore({formatVersion:3,scope:'fusion-only',externalRuntime:{assets:[{kind:'personal-profile'}]}}));
  assert.throws(()=>artifactKindsForRestore({formatVersion:3,scope:'fusion-only',externalRuntime:{assets:[{kind:'flyclaw'},{kind:'flyclaw'}]}}));
  assert.deepEqual(externalRuntimeAssets({}),{assets:[],credentials:[]});
});
test('credential capture is exact, private, exclusive and refuses links or public permissions',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'connector-backup-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'dedicated.json'),dest=path.join(root,'backup'),backup='config/bilibili-dedicated-session.json';
  fs.writeFileSync(source,'{"synthetic":"fixture"}',{mode:0o600});
  const plan={credentials:[{source,backup}]};captureConnectorCredentials(plan,dest);
  assert.equal(fs.readFileSync(path.join(dest,backup),'utf8'),fs.readFileSync(source,'utf8'));
  assert.equal(fs.statSync(path.join(dest,backup)).mode&0o777,0o600);
  assert.throws(()=>captureConnectorCredentials(plan,dest));
  fs.chmodSync(source,0o644);assert.throws(()=>captureConnectorCredentials(plan,path.join(root,'public')));
  fs.chmodSync(source,0o600);fs.symlinkSync(source,path.join(root,'link'));
  assert.throws(()=>captureConnectorCredentials({credentials:[{source:path.join(root,'link'),backup}]},path.join(root,'linked')));
});
test('recovery remaps connector paths and suppresses every external opportunity without mutating the source',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'connector-recovery-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const original=fixture(),copy=remap(original,root+'/runtime',root+'/repo');assertNoProduction(copy);
  assert.throws(()=>assertNoProduction(original));disableConnectorRecovery(copy,root);
  for(const id of ['kurumi-media','kurumi-flights'])assert.equal(copy.plugins.entries[id].enabled,false);
  const media=copy.plugins.entries['kurumi-media'].config;
  assert.equal(media.schedule.enabled,false);assert.equal(media.schedule.paused,true);assert.equal(media.schedule.grant.enabled,false);assert.equal(media.interaction.enabled,false);
  assert.equal(fs.readFileSync(media.bilibili.sessionPath,'utf8'),'{}\n');
  assert.equal(original.plugins.entries['kurumi-media'].config.schedule.enabled,true);
  assert.equal(copy.plugins.entries['kurumi-flights'].config.flyClawRoot,root+'/external/FlyClaw');
});
