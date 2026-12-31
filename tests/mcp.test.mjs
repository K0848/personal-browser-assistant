import assert from 'node:assert/strict';
import test from 'node:test';
import { createHandler } from '../src/tools.mjs';
import { dispatchTool } from '../src/dispatch.mjs';

test('截止前最后一次轮询后到达的回复优先于超时，关闭时仍使用最初的标签',async()=>{
  const response=await dispatchTool('ask',{prompt:'继续？',timeout:1000},async(_,p)=>{
    if(p.action==='start')return {id:'case',state:'pending',tabId:25};
    assert.equal(p.tabId,25);
    if(p.action==='poll')return {id:'case',state:'pending'};
    assert.equal(p.expired,true);
    return {id:'case',state:'replied',reply:'换一种方式'};
  });
  assert.equal(response.state,'replied');
  assert.equal(response.reply,'换一种方式');
});

test('unbound new tab returns its actual URL and prevents implicit writes to the previous tab',async()=>{
  const receipt={tabId:5,url:'https://example.org/login',requestedUrl:'https://example.org/draft',ownershipVerified:false,navigationStatus:'redirected'};
  const calls=[];
  const handle=createHandler({ws:{readyState:1},call:async(method,p)=>{
    calls.push(method);
    if(method==='tabs' && p.action==='select')return {tabId:p.tabId,ownershipVerified:true};
    if(method==='tabs' && p.action==='new')return receipt;
    assert.fail('No page writes are expected');
  }});
  const rpc=(method,params)=>handle({jsonrpc:'2.0',id:1,method,params});
  const call=(name,args)=>rpc('tools/call',{name,arguments:args});
  await rpc('initialize',{protocolVersion:'2025-11-25'});
  await call('tabs',{action:'select',tabId:4,expectedUrl:'https://example.org/old'});
  const failed=(await call('tabs',{action:'new',url:receipt.requestedUrl})).result;
  assert.equal(failed.isError,true);
  assert.deepEqual(failed.structuredContent,receipt);
  assert.equal((await call('fill',{fields:[{selector:'#name',value:'Ada'}]})).result.isError,true);
  assert.deepEqual(calls,['tabs','tabs']);
});

test('closing the selected tab requires an explicit selection before writing again',async()=>{
  const calls=[];
  const handle=createHandler({ws:{readyState:1},call:async(method,p)=>{
    calls.push([method,p.action]);
    if(p.action==='select') return {tabId:p.tabId,ownershipVerified:true};
    if(p.action==='close') return {tabId:p.tabId,closed:true};
    assert.fail('unexpected operation on an older page');
  }});
  await handle({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}});
  const call=(name,args)=>handle({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}});
  for (const tabId of [1,2]) await call('tabs',{action:'select',tabId,expectedUrl:'https://example.org/'});
  await call('tabs',{action:'close',tabId:2});
  assert.equal((await call('type',{selector:'#text',text:'draft'})).result.isError,true);
  assert.deepEqual(calls,[['tabs','select'],['tabs','select'],['tabs','close']]);
});

test('MCP validates form requests and preserves the selected tab and returned value', async () => {
  const calls = [];
  const mock = { ws: { readyState: 1 }, call: async (...args) => {
    calls.push(args);
    if(args[0]==='tabs')return args[1].action==='list'?{tabs:[{tabId:4,url:'https://example.org'}]}:{tabId:4,ownershipVerified:true};
    return { fields: [{ selector: '#name', value: 'Ada' }] };
  } };
  const handle = createHandler(mock);
  const request = (method, params) => handle({ jsonrpc: '2.0', id: 1, method, params });
  await request('initialize', { protocolVersion: '2025-11-25' });
  const registered=(await request('tools/list')).result.tools.map(t => t.name);
  assert.equal(new Set(registered).size,registered.length);
  assert.ok(registered.includes('fill') && registered.includes('act') && registered.includes('ask'));
  const fill = args => request('tools/call', { name: 'fill', arguments: args });
  assert.equal((await fill({ tabId: 4, fields: [] })).error.code, -32602);
  assert.equal(calls.length, 0);
  const fields = [{ selector: '#name', value: 'Ada' }];
  assert.deepEqual((await fill({ tabId: 4, fields })).result.structuredContent.fields, fields);
  assert.equal(calls[0][1].action,'list');
  assert.equal(calls[1][1].expectedUrl,'https://example.org');
  assert.deepEqual(calls[2],['fill', { fields }, { tabId: 4 }]);
});
test('releaseTab requires an explicit target and clears the implicit MCP selection',async()=>{
  const calls=[];
  const handle=createHandler({ws:{readyState:1},call:async(method,p)=>{
    calls.push([method,p.action,p.tabId]);
    return p.action==='select'?{tabId:p.tabId,ownershipVerified:true}:{tabId:p.tabId,released:true};
  }});
  await handle({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}});
  const call=(name,args)=>handle({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:args}});
  const target={tabId:42,expectedUrl:'https://example.org/form'};
  await call('tabs',{action:'select',...target});
  for(const partial of [{tabId:42},{expectedUrl:target.expectedUrl}])
    assert.equal((await call('tabs',{action:'releaseTab',...partial})).error.code,-32602);
  assert.equal((await call('tabs',{action:'releaseTab',...target})).result.structuredContent.released,true);
  assert.equal((await call('type',{selector:'#text',text:'draft'})).result.isError,true);
  assert.deepEqual(calls,[['tabs','select',42],['tabs','releaseTab',42]]);
});
