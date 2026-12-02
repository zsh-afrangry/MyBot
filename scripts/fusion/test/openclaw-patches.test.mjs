// Offline SDK patch contract: copies only public code into a temporary fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {SDK_ROOT,OPENCLAW_RELEASE,openClawDigest,readOpenClawPatches,assertOpenClawRelease} from '../lib/openclaw-release.mjs';

const script=fileURLToPath(new URL('../patch-openclaw.mjs',import.meta.url));
const apply=root=>execFileSync(process.execPath,[script,'--sdk',root],{encoding:'utf8',stdio:'pipe'});

function sdkFixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kurumi-sdk-patches-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'dist'));
  fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'openclaw',version:OPENCLAW_RELEASE.version}));
  const patches=readOpenClawPatches(SDK_ROOT);
  assert.deepEqual(patches.map(p=>p.kind),['dispatch-abort','notice-tools']);
  for(const patch of patches){
    assert([patch.original,patch.patched].includes(patch.digest),'Installed SDK input must match an approved digest');
    const {from,to}=patch.replacement;
    const original=patch.digest===patch.original?patch.source:patch.source.replace(to,from);
    assert.equal(original.split(from).length,2,'Each patch must replace exactly one occurrence');
    assert.equal(openClawDigest(original),patch.original);
    fs.writeFileSync(path.join(root,'dist',path.basename(patch.file)),original);
  }
  return {root,patches:readOpenClawPatches(root)};
}

test('approved SDK patches apply exactly and idempotently from upstream files',t=>{
  const {root,patches}=sdkFixture(t);
  assert.throws(()=>assertOpenClawRelease(root),/dispatch-abort patch missing or altered/u);
  const first=apply(root);
  for(const patch of patches){
    assert(first.includes(`Applied OpenClaw ${OPENCLAW_RELEASE.version} ${patch.kind} patch`));
    const actual=fs.readFileSync(patch.file,'utf8'),{from,to}=patch.replacement;
    assert.equal(actual,patch.source.replace(from,to));
    assert.equal(openClawDigest(actual),patch.patched);
    assert.equal(actual.split(to).length,2);
    assert.equal(actual.replace(to,from),patch.source,'Each fix must preserve all other code');
  }
  assertOpenClawRelease(root);
  const second=apply(root);
  for(const patch of patches)assert(second.includes(`OpenClaw ${patch.kind} patch already applied`));
  assertOpenClawRelease(root);

  const notice=patches.find(p=>p.kind==='notice-tools');
  fs.writeFileSync(notice.file,notice.source);
  assert.equal(readOpenClawPatches(root).find(p=>p.kind==='notice-tools').digest,notice.original);
  assert.throws(()=>assertOpenClawRelease(root),/notice-tools patch missing or altered/u);
  apply(root);
  assert.equal(fs.readFileSync(notice.file,'utf8'),notice.source.replace(notice.replacement.from,notice.replacement.to));
  apply(root);assertOpenClawRelease(root);
  fs.appendFileSync(notice.file,'\n// altered');
  assert.throws(()=>apply(root));
  assert.throws(()=>assertOpenClawRelease(root),/missing or altered/u);
});

test('altered SDK inputs are rejected before any patch is written',t=>{
  const {root,patches}=sdkFixture(t);
  const notice=patches.find(p=>p.kind==='notice-tools');
  fs.appendFileSync(notice.file,'\n// altered');
  const before=patches.map(p=>fs.readFileSync(p.file,'utf8'));
  assert.throws(()=>apply(root),error=>{
    assert(error.stderr.includes('OpenClaw patch input does not match the approved file: notice-tools'));
    return true;
  });
  assert.deepEqual(patches.map(p=>fs.readFileSync(p.file,'utf8')),before);
  assert.throws(()=>assertOpenClawRelease(root),/missing or altered/u);
});
