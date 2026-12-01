import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeRuntimeIntent} from '../sync-config.mjs';
test('upgrade merges declared compatibility leaf while preserving unrelated host metadata',()=>{
 const before={meta:{lastTouchedVersion:'old',migrations:{other:true}},plugins:{allow:['old']},skills:{workshop:{}}};
 const intent={_managed:['plugins','skills'],meta:{migrations:{skillWorkshopPlugin:true}},plugins:{entries:{'skill-workshop':{enabled:false}}}};
 const after=mergeRuntimeIntent(intent,before);
 assert.deepEqual(after,{meta:{lastTouchedVersion:'old',migrations:{other:true,skillWorkshopPlugin:true}},plugins:intent.plugins});
 assert.equal(before.plugins.allow[0],'old');
});
