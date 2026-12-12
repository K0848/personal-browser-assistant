import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {codexOrigin,localServer,wakeCodex} from '../src/codex-return.mjs';
import {CodexAssistance} from '../src/codex-assistance.mjs';

const endpoint='ws://127.0.0.1:4567';
const threadId=randomUUID(),sessionId=randomUUID(),turnId=randomUUID();
const origin={threadId,sessionId,turnId};
const meta={threadId,sessionId,'x-codex-turn-metadata':{thread_id:threadId,session_id:sessionId,turn_id:turnId}};
const id=randomUUID();
const args=[endpoint,origin,7,id];

function server(t,overrides={}){
  const calls=[];
  const state={
    'initialize':{},
    'thread/loaded/list':{data:[threadId]},
    'thread/read':{thread:{id:threadId,sessionId,canAcceptDirectInput:true,status:{type:'idle'}}},
    'thread/turns/list':{data:[{id:turnId,status:'completed'}]},
    'turn/start':{turn:{id:randomUUID()}},
    'turn/steer':{turnId},...overrides
  };
  const prior=globalThis.WebSocket;
  globalThis.WebSocket=class {
    constructor(url){assert.equal(new URL(url).href,new URL(endpoint).href);queueMicrotask(()=>this.onopen());}
    send(data){
      const req=JSON.parse(data);
      if(!req.id)return;
      calls.push(req);
      const result=state[req.method];
      queueMicrotask(()=>result===null ? this.onclose() : this.onmessage({data:JSON.stringify({id:req.id,result})}));
    }
    close(){}
  };
  t.after(()=>{globalThis.WebSocket=prior;});
  return {state,calls,writes:()=>calls.filter(r=>r.method.startsWith('turn/'))};
}
test('只接受一致的宿主线程和轮次，不接受外部网络地址',()=>{
  assert.deepEqual(codexOrigin(meta),origin);
  for(const m of [null,{threadId},{...meta,threadId:randomUUID()},{...meta,sessionId:randomUUID()}])
    assert.equal(codexOrigin(m),null);
  for(const url of ['ws://10.0.0.7:9000','ws://127.0.0.1:8/p','ws://name@127.0.0.1:88','ws://127.0.0.1:70000'])
    assert.equal(localServer(url),null);
});
test('原会话未加载、换过任务、没有输入权或浏览器已换页时不发送',async t=>{
  const s=server(t);
  assert.equal(await wakeCodex(...args,async()=>false),'expired');
  s.state['thread/turns/list'].data[0].id=randomUUID();
  assert.equal(await wakeCodex(...args,async()=>true),'expired');
  s.state['thread/read'].thread.canAcceptDirectInput=false;
  assert.equal(await wakeCodex(...args,async()=>true),'expired');
  s.state['thread/loaded/list'].data=[];
  assert.equal(await wakeCodex(...args,async()=>true),'unavailable');
  assert.equal(s.writes().length,0);
});
test('活跃轮次只 steer 原轮次，回执丢失时不改走 start',async t=>{
  const s=server(t,{'turn/steer':null});
  s.state['thread/read'].thread.status.type='active';
  assert.equal(await wakeCodex(...args,async()=>true),'unknown');
  assert.deepEqual(s.writes().map(x=>x.method),['turn/steer']);
  assert.equal(s.writes()[0].params.expectedTurnId,turnId);
  assert.equal(s.writes()[0].params.threadId,threadId);
});
test('同一条回复只唤醒一次，启动消息只包含原标签和请求标识，页面原文不会被拼入',async t=>{
  const s=server(t);
  const page={tabId:7,binding:randomUUID()},stages=[];
  const client={ws:{readyState:1},call:async(_,params)=>{
    if(params.action==='assistState')return {pages:[page]};
    assert.equal(params.binding,page.binding);
    stages.push(params.stage);return {current:true};
  }};
  const helper=new CodexAssistance(client,endpoint);
  t.after(()=>helper.close());
  await helper.after({method:'tabs',params:{action:'select'},tabId:7,result:{ownershipVerified:true},meta,started:Date.now()});
  Object.assign(page,{kind:'reply',requestId:id,reply:'never send this via wake endpoint'});
  await Promise.all([helper.check(),helper.check()]);
  await helper.check();
  assert.equal(s.writes().length,1);
  const {method,params}=s.writes()[0];
  assert.equal(method,'turn/start');
  assert.equal(params.threadId,threadId);
  assert.ok(params.input[0].text.includes(id));
  assert.ok(!JSON.stringify(s.calls).includes(page.reply));
  assert.equal(stages.at(-1),'accepted');
  page.binding=randomUUID();
  page.requestId=randomUUID();
  await helper.check();
  assert.equal(s.writes().length,1);
});
test('没有共享端点也能在原工具内接住回复',async()=>{
  const actions=[];
  const helper=new CodexAssistance({ws:{readyState:1},call:async(_,p,opt)=>{
    if(p.action==='assistState')return {pages:[{tabId:7,binding:'v1',kind:'login',requestId:id}]};
    actions.push([p.action,opt.tabId]);
    if(p.action==='start')return {state:'pending',id};
    return {state:'replied',reply:'选择微信'};
  }},'');
  const result={};
  await helper.after({method:'snapshot',params:{},tabId:7,result,meta,started:Date.now()});
  assert.equal(result.userReply,'选择微信');
  assert.deepEqual(actions,[['start',7],['poll',7],['close',7]]);
  helper.close();
});

test('宿主取消时中止短轮询并关闭原页面求助，不重放旧操作',async()=>{
  const cancel=new AbortController(),actions=[];
  const helper=new CodexAssistance({ws:{readyState:1},call:async(_,p,opt)=>{
    if(p.action==='assistState')return {pages:[{tabId:7,binding:'x',kind:'login',requestId:id}]};
    actions.push([p.action,opt.tabId,p.cancelled]);
    if(p.action==='start')cancel.abort();
    return {id,state:'pending'};
  }},'');
  const result={};
  await helper.after({method:'click',params:{},result,tabId:7,meta,started:Date.now(),signal:cancel.signal});
  assert.deepEqual(actions,[['start',7,undefined],['close',7,true]]);
  assert.equal(result.assistance.state,'unconfirmed');
  helper.close();
});
