import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readdir,rmdir,symlink,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {dispatchDataTool} from '../src/data-tools.mjs';
import {handleNetworkTool} from '../extension/network-tools.js';

test('download combines buffered chunks, preserves byte order and returns before a slow next chunk',async t=>{
  const grant={url:'https://example.org/form'};
  const pending=Promise.withResolvers();
  const pieces=Array.from({length:1024},(_,i)=>Buffer.alloc(1024,i%256));
  const tail=Buffer.alloc(250000,17);
  let index=0;
  const reader={read(){
    if(index<pieces.length)return Promise.resolve({value:pieces[index++]});
    if(index++===pieces.length)return pending.promise;
    return Promise.resolve({done:true});
  }};
  globalThis.chrome={permissions:{contains:async()=>true}};
  globalThis.location=new URL(grant.url);
  t.mock.method(globalThis,'fetch',async url=>({url,ok:true,headers:new Headers(),body:{getReader:()=>reader}}));
  const run=params=>handleNetworkTool({sessionId:'reader',method:'download',params},grant,{downloads:true},
    (_,func,...args)=>func(...args));
  const {id}=await run({action:'stream',url:'/file.bin'});
  t.after(async()=>{
    if(globalThis.__pbsNetworkStreams.has(id))await run({action:'abort',id});
    delete globalThis.__pbsNetworkStreams;
    delete globalThis.chrome;
    delete globalThis.location;
  });
  const received=[];
  const read=async()=>{
    const part=await run({action:'read',id});
    if(!part.done)received.push(Buffer.from(part.data,'base64'));
    return part;
  };
  for(let i=0;i<5;i++)assert.equal((await read()).length,192*1024);
  assert.equal((await read()).length,64*1024);
  pending.resolve({value:tail});
  assert.equal((await read()).length,192*1024);
  assert.equal((await read()).length,tail.length-192*1024);
  assert.equal((await read()).done,true);
  assert.deepEqual(Buffer.concat(received),Buffer.concat([...pieces,tail]));
});

test('an interrupted download leaves no partial file and never replays a chunk',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'pbs-data-output-'));
  const calls=[];
  try{
    await assert.rejects(dispatchDataTool('download',{tabId:7,url:'/file',savePath:join(directory,'test.bin')},async(_,{action})=>{
      calls.push(action);
      if(action==='stream')return {id:'one'};
      if(action==='read' && calls.length===2)return {length:3,data:'YWJj'};
      if(action==='read')throw new Error('incomplete response');
      return {aborted:true};
    }),/incomplete response/);
    assert.deepEqual(calls,['stream','read','read','abort']);
    assert.deepEqual(await readdir(directory),[]);
  }finally{await rmdir(directory);}
});

test('destination beneath a directory alias is rejected before the browser request',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'pbs-data-link-'));
  const folder=join(directory,'real'),alias=join(directory,'alias');
  await mkdir(folder);
  await symlink(folder,alias,process.platform==='win32'?'junction':'dir');
  try{
    await assert.rejects(dispatchDataTool('download',{tabId:7,url:'/file',savePath:join(alias,'file.bin')},()=>assert.fail('unexpected HTTP call')),/directory link/);
    assert.deepEqual(await readdir(folder),[]);
  }finally{await unlink(alias);await rmdir(folder);await rmdir(directory);}
});
