import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

test('numeric videoshot header does not shift a timestamp onto the next blank sprite tile',()=>{
 const worker=fileURLToPath(new URL('../../plugins/kurumi-media/python/bilibili_worker.py',import.meta.url));
 const script=String.raw`
import ast,asyncio,json,math,sys
from io import BytesIO
from base64 import b64encode
tree=ast.parse(open(sys.argv[1]).read())
node=next(n for n in tree.body if isinstance(n,ast.AsyncFunctionDef) and n.name=='storyboard')
class Unavailable(Exception):pass
class Tile:
 width=4800; height=2700
 def __enter__(self):return self
 def __exit__(self,*args):pass
 def crop(self,box):global crop;crop=box;return self
 def convert(self,*args):return self
 def save(self,out,**kwargs):out.write(b'fixture-jpeg')
class Image:
 @staticmethod
 def open(*args,**kwargs):return Tile()
async def public_asset(*args):return b'fixture'
class Source:
 async def get_video_snapshot(self,**kwargs):return snap
exec(compile(ast.Module(body=[node],type_ignores=[]),'<fixture>','exec'))
async def main():
 global snap
 outputs=[]
 for times in [[0,0,10],[0,10],[{'timestamp':0},{'timestamp':10}]]:
  snap={'img_x_len':10,'img_y_len':10,'img_x_size':480,'img_y_size':270,'image':['fixture'],'index':times}
  row=await storyboard('BV1vR1qzFEEr',1,Source(),{'pages':[{'page':1,'duration':13,'cid':1}]})
  outputs.append([row['atSeconds'],crop])
 print(json.dumps(outputs))
asyncio.run(main())`;
 const rows=JSON.parse(execFileSync('/usr/bin/python3',['-c',script,worker],{encoding:'utf8',timeout:10000}));
 assert.deepEqual(rows,Array.from({length:3},()=>[10,[480,0,960,270]]));
});
