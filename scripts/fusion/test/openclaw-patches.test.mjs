// Offline SDK patch contract: copies only public code into a temporary fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {SDK_ROOT,OPENCLAW_RELEASE,readOpenClawPatches,assertOpenClawRelease} from '../lib/openclaw-release.mjs';

test('approved SDK patches are idempotent and the no-tools fix preserves all other code',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kurumi-sdk-patches-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'dist'));
  fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'openclaw',version:OPENCLAW_RELEASE.version}));
  const patches=readOpenClawPatches(SDK_ROOT);
  assert.equal(patches.length,2);
  for(const patch of patches)fs.writeFileSync(path.join(root,'dist',path.basename(patch.file)),patch.source);
  assertOpenClawRelease(root);
  const notice=patches.find(p=>p.kind==='notice-tools'),file=path.join(root,'dist',path.basename(notice.file));
  const from='const ne=F?e=>{if(K)return listSessionForkTools(K,e);',to='const ne=F&&!t.disableTools?e=>{if(K)return listSessionForkTools(K,e);';
  assert.equal(notice.source.split(to).length,2);
  fs.writeFileSync(file,notice.source.replace(to,from));
  assert.equal(readOpenClawPatches(root).find(p=>p.kind==='notice-tools').digest,notice.original);
  assert.throws(()=>assertOpenClawRelease(root),/notice-tools patch missing or altered/u);
  const script=fileURLToPath(new URL('../patch-openclaw.mjs',import.meta.url));
  execFileSync(process.execPath,[script,'--sdk',root]);
  assert.equal(fs.readFileSync(file,'utf8'),notice.source);
  execFileSync(process.execPath,[script,'--sdk',root]);assertOpenClawRelease(root);
  fs.appendFileSync(file,'\n// altered');
  assert.throws(()=>execFileSync(process.execPath,[script,'--sdk',root],{stdio:'pipe'}));
  assert.throws(()=>assertOpenClawRelease(root),/missing or altered/u);
});
