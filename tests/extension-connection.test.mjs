import assert from 'node:assert/strict';
import test from 'node:test';

const endpoint='http://127.0.0.1:20000';
const oldToken='a'.repeat(43);
const newToken='b'.repeat(43);
const instanceId='00000000-0000-4000-8000-000000000001';
let moduleId=0;

function storage(data){
  return {
    async setAccessLevel(){},
    async get(keys){
      return Object.fromEntries([keys].flat().filter(key=>key in data).map(key=>[key,structuredClone(data[key])]));
    },
    async set(values){Object.assign(data,structuredClone(values));},
    async remove(key){delete data[key];}
  };
}

function relayError(status,code,message){
  return Response.json({error:{code,message}},{status});
}

function pendingPoll(){
  const {promise:reached,resolve}=Promise.withResolvers();
  return {
    reached,
    response(signal){
      resolve();
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    }
  };
}

function simulate(t,{responses,nativeReplies=[{ok:true,token:oldToken,endpoint}],pairing}){
  const session={};
  const local={instanceId,...(pairing && {pairing})};
  const requests=[];
  const pairingRequests=[];
  const delays=[];
  let nativeCalls=0;
  globalThis.chrome={
    storage:{local:storage(local),session:storage(session)},
    runtime:{
      getManifest:()=>({version:'0.2.2',permissions:[]}),
      async sendNativeMessage(host, message){
        pairingRequests.push(message);
        const reply=nativeReplies[Math.min(nativeCalls++,nativeReplies.length-1)];
        if(reply instanceof Error)throw reply;
        return reply;
      }
    }
  };
  t.after(()=>{delete globalThis.chrome;});
  t.mock.method(globalThis,'setTimeout',(callback,delay)=>{
    delays.push(delay);
    queueMicrotask(callback);
    return {};
  });
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests.push({url,body:JSON.parse(options.body),headers:options.headers});
    const response=responses.shift();
    if(response instanceof Error)throw response;
    if(typeof response==='function')return response(options.signal);
    assert.ok(response,'unexpected fetch to '+url);
    return response;
  });
  return {
    session,local,requests,pairingRequests,delays,nativeCalls:()=>nativeCalls,
    load:()=>import(`../extension/connection.js?case=${++moduleId}`)
  };
}

test('instance conflict stops immediately and stays blocked after a worker wake until explicit reconnect',async t=>{
  const live=pendingPoll();
  const state=simulate(t,{responses:[
    relayError(409,'INSTANCE_CONFLICT','Another extension instance owns this relay'),
    Response.json({job:null}),live.response
  ]});
  const first=await state.load();
  await first.connectBackground();
  assert.equal(state.session.connection.code,'INSTANCE_CONFLICT');
  assert.match(state.session.connection.message,/另一个扩展实例.*手动重连/);
  await first.connectBackground();
  const woken=await state.load();
  await woken.connectBackground();
  assert.equal(state.requests.length,1);
  assert.equal(state.nativeCalls(),1);
  assert.deepEqual(state.delays,[]);

  await woken.reconnect();
  await live.reached;
  assert.equal(state.session.connection.online,true);
  assert.equal(state.session.connection.code,undefined);
  assert.equal(state.requests.length,3);
  assert.equal(state.nativeCalls(),2);
  assert.deepEqual(state.pairingRequests.map(r=>r.recoverFor),[undefined,instanceId]);
  await woken.disconnect();
  await woken.connectBackground();
  assert.equal(state.session.connection.message,'已断开');
  assert.equal(state.requests.length,3);
});

test('新装只申请一次恢复，等待原实例后重试握手，后续轮询和后台唤醒不携带证明',async t=>{
  const live=pendingPoll();
  const recovery={issuedAt:Date.now(),proof:'sample'};
  const state=simulate(t,{nativeReplies:[{ok:true,token:oldToken,endpoint,recovery}],responses:[
    Response.json({error:{code:'OWNER_GRACE',message:'pending',retryAfterMs:1200}},{status:409}),
    Response.json({job:null}),live.response,relayError(409,'INSTANCE_CONFLICT','another instance')
  ]});
  delete state.local.instanceId;
  const first=await state.load();
  const running=first.connectBackground();
  await live.reached;
  assert.deepEqual(state.delays,[1200]);
  assert.equal(state.pairingRequests[0].recoverFor,state.local.instanceId);
  assert.equal(state.local.pendingNativeInstall,undefined);
  assert.deepEqual(state.requests.map(r=>r.body.recovery),[recovery,recovery,undefined]);
  assert.equal(state.session.connection.online,true);
  await first.disconnect();
  await running;
  state.local.connectionPaused=false;
  const afterWake=await state.load();
  await afterWake.connectBackground();
  assert.equal(state.pairingRequests[1].recoverFor,undefined);
  assert.equal(state.requests[3].body.recovery,undefined);
});

test('a failed online indicator write cannot swallow an already delivered job',async t=>{
  const live=pendingPoll();
  const job={id:'delivered',method:'type',params:{text:'draft'}};
  const state=simulate(t,{responses:[Response.json({job}),Response.json({ok:true}),live.response]});
  const connection=await state.load();
  const warnings=t.mock.method(console,'warn',()=>{});
  const save=chrome.storage.session.set;
  t.mock.method(chrome.storage.session,'set',async values=>{
    if(values.connection?.online)throw new Error('fixture: session storage unavailable');
    return save(values);
  });
  const received=[];
  connection.connectBackground(async task=>{received.push(task);return {dispatched:true};});
  await live.reached;
  assert.equal(warnings.mock.callCount(),1);
  assert.deepEqual(received,[job]);
  assert.deepEqual(state.requests[1].body,{id:job.id,result:{dispatched:true}});
  await connection.disconnect();
});

test('a pending Chrome reload rejects further wakeups even if the reply was lost',async t=>{
  const job={id:'reloading',method:'reload',params:{}};
  const state=simulate(t,{responses:[Response.json({job,limit:4}),new TypeError('connection closed')]});
  const connection=await state.load();
  await connection.connectBackground(()=>({reloadRequested:true}));
  await connection.connectBackground();
  assert.equal(state.requests.length,2);
  assert.deepEqual(state.delays,[]);
});

test('temporary poll and reply failures recover with the same credentials and run the browser operation once',async t=>{
  const live=pendingPoll();
  const click={id:'click-1',method:'click',params:{selector:'#submit'}};
  const state=simulate(t,{responses:[
    relayError(409,'POLL_IN_PROGRESS','Only one outstanding poll is supported'),
    new TypeError('Failed to fetch'),Response.json({job:click}),
    new TypeError('Failed to fetch'),Response.json({job:null}),live.response
  ]});
  const connection=await state.load();
  const jobs=[];
  const run=connection.connectBackground(job=>{jobs.push(job);return {clicked:true};});
  await live.reached;
  assert.equal(state.session.connection.online,true);
  assert.deepEqual(jobs,[click]);
  assert.deepEqual(state.requests.map(request=>request.url.split('/').at(-1)),['poll','poll','poll','reply','poll','poll']);
  assert.deepEqual(state.requests[3].body,{id:click.id,result:{clicked:true}});
  assert.ok(state.requests.every(request=>request.headers.Authorization==='Bearer '+oldToken));
  assert.equal(state.nativeCalls(),1);
  assert.deepEqual(state.delays,[500,1000,500]);
  await connection.disconnect();
  await run;
});

test('temporary failures have a finite budget while other structured errors surface immediately',async t=>{
  const busy=()=>relayError(409,'POLL_IN_PROGRESS','Only one outstanding poll is supported');
  const state=simulate(t,{responses:[
    ...Array.from({length:6},busy),relayError(400,'INSTANCE_REQUIRED','Expected a valid extension instance ID')
  ]});
  const connection=await state.load();
  await connection.connectBackground();
  assert.equal(state.requests.length,6);
  assert.equal(state.nativeCalls(),1);
  assert.equal(state.session.connection.code,'POLL_IN_PROGRESS');
  assert.deepEqual(state.delays,[500,1000,2000,4000,4000]);
  await connection.connectBackground();
  assert.equal(state.requests.length,7);
  assert.equal(state.nativeCalls(),2);
  assert.equal(state.session.connection.code,'INSTANCE_REQUIRED');
  assert.match(state.session.connection.message,/Expected a valid extension instance ID/);
  assert.equal(state.delays.length,5);
});

test('rejected native credentials refresh once per uninterrupted failure and can recover after rotation',async t=>{
  const denied=()=>relayError(401,'UNAUTHORIZED','Invalid credentials');
  const live=pendingPoll();
  const state=simulate(t,{responses:[denied(),denied(),denied(),Response.json({job:null}),live.response],nativeReplies:[
    {ok:true,token:oldToken,endpoint},{ok:true,token:oldToken,endpoint},
    {ok:true,token:oldToken,endpoint},{ok:true,token:newToken,endpoint}
  ]});
  const connection=await state.load();
  await connection.connectBackground();
  assert.equal(state.session.connection.code,'UNAUTHORIZED');
  assert.equal(state.requests.length,2);
  assert.equal(state.nativeCalls(),2);
  await connection.reconnect();
  await live.reached;
  assert.equal(state.session.connection.online,true);
  assert.deepEqual(state.requests.map(request=>request.headers.Authorization),[oldToken,oldToken,oldToken,newToken,newToken].map(token=>'Bearer '+token));
  assert.equal(state.nativeCalls(),4);
  assert.deepEqual(state.delays,[]);
  await connection.disconnect();
});

test('explicit manual pairing supersedes a failing native connection and survives a worker wake',async t=>{
  const live=pendingPoll();
  const state=simulate(t,{responses:[
    relayError(409,'INSTANCE_CONFLICT','Another extension instance owns this relay'),
    Response.json({job:null}),relayError(401,'UNAUTHORIZED','Invalid credentials'),
    Response.json({job:null}),live.response
  ]});
  const connection=await state.load();
  await connection.connectBackground();
  await connection.pair(newToken);
  await connection.connectBackground();
  assert.equal(state.session.connection.code,'UNAUTHORIZED');
  const woken=await state.load();
  woken.connectBackground();
  await live.reached;
  assert.equal(state.session.connection.online,true);
  assert.deepEqual(state.requests.map(request=>request.headers['X-PBS-Connection']),['native','manual','manual','manual','manual']);
  assert.deepEqual(state.requests.map(request=>request.headers.Authorization),[oldToken,newToken,newToken,newToken,newToken].map(token=>'Bearer '+token));
  assert.equal(state.nativeCalls(),1);
  await woken.disconnect();
  assert.equal(state.local.pairing,undefined);
});

test('startup retries a temporarily missing native host and asks for only one immediate handshake',async t=>{
  const live=pendingPoll();
  const state=simulate(t,{responses:[Response.json({job:null}),live.response],
    nativeReplies:[new Error('not installed yet'),{ok:false},{ok:true,token:oldToken,endpoint}]});
  const connection=await state.load();
  connection.connectBackground();
  await live.reached;
  assert.deepEqual(state.delays,[500,1000]);
  assert.deepEqual(state.requests.map(r=>r.body),[{parallel:true,limit:4,probe:true},{parallel:true,limit:4}]);
  assert.equal(state.session.connection.online,true);
  await connection.disconnect();
});

test('reducing the limit wakes the idle poll and drains active tasks without replay',async t=>{
  const gates=[Promise.withResolvers(),Promise.withResolvers()];
  const waiting=Promise.withResolvers(),wake=Promise.withResolvers();
  const live=pendingPoll();
  const state=simulate(t,{responses:[
    Response.json({job:{id:'a'},limit:4}),Response.json({job:{id:'b'},limit:4}),
    ()=>{waiting.resolve();return wake.promise;},
    ()=>{wake.resolve(Response.json({job:null}));return Response.json({ok:true});},
    Response.json({ok:true}),Response.json({ok:true}),live.response
  ]});
  const connection=await state.load();
  const jobs=[];
  connection.connectBackground(job=>{
    jobs.push(job.id);
    return gates[jobs.length-1].promise;
  });
  await waiting.promise;
  await connection.updateParallelLimit(1);
  gates[0].resolve({done:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(state.requests.map(req=>req.url.split('/').at(-1)),['poll','poll','poll','wake','reply']);
  gates[1].resolve({done:true});
  await live.reached;
  assert.deepEqual(jobs,['a','b']);
  assert.equal(state.requests.at(-1).body.limit,1);
  await connection.disconnect();
});

test('legacy saved pairing still works when the native host is unavailable',async t=>{
  const live=pendingPoll();
  const state=simulate(t,{responses:[Response.json({job:null}),live.response],
    nativeReplies:[new Error('Native host unavailable')],pairing:{token:oldToken,instance:instanceId}});
  const connection=await state.load();
  connection.connectBackground();
  await live.reached;
  assert.equal(state.session.connection.online,true);
  assert.equal(state.nativeCalls(),1);
  assert.ok(state.requests.every(request=>request.headers['X-PBS-Connection']==='manual'));
  await connection.disconnect();
});
