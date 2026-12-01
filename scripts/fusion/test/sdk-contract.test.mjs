// Installed SDK contract only: no production state, model or network access.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {OPENCLAW_RELEASE,SDK_ROOT,assertOpenClawRelease} from '../lib/openclaw-release.mjs';

test('approved SDK, schema metadata and connection library agree',()=>{
  assertOpenClawRelease(SDK_ROOT);
  const pkg=JSON.parse(fs.readFileSync(path.join(SDK_ROOT,'package.json')));
  assert.equal(pkg.engines.node,OPENCLAW_RELEASE.nodeRange);
  assert.deepEqual(pkg.openclaw.schemaVersions,{state:OPENCLAW_RELEASE.stateSchemaVersion,agent:OPENCLAW_RELEASE.agentSchemaVersion});
  assert.equal(JSON.parse(fs.readFileSync(path.join(SDK_ROOT,'node_modules/ws/package.json'))).version,OPENCLAW_RELEASE.wsVersion);
});
test('every repository SDK subpath still resolves in the approved host',()=>{
  const require=createRequire(import.meta.url),subpaths=new Set();
  function walk(dir){for(const row of fs.readdirSync(dir,{withFileTypes:true})){
    if(['node_modules','dist','.git'].includes(row.name))continue;
    const f=path.join(dir,row.name);if(row.isDirectory())walk(f);
    else if(/\.(?:m?js|ts)$/.test(f))for(const match of fs.readFileSync(f,'utf8').matchAll(/['"](openclaw\/plugin-sdk\/[\w/-]+)['"]/g))subpaths.add(match[1]);
  }}
  walk(fileURLToPath(new URL('../../../chatbot',import.meta.url)));
  assert(subpaths.size>10);
  for(const subpath of subpaths)assert(require.resolve(subpath).startsWith(fs.realpathSync(SDK_ROOT)+'/'),subpath);
});
