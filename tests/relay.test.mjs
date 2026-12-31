import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { runJobfill } from '../src/jobfill.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { startRelay } from '../src/relay.mjs';
import { BridgeClient } from '../src/lib/rpc.js';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

async function fixture(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'pbs-relay-test-'));
  const previousHome = process.env.PBS_HOME;
  process.env.PBS_HOME = home;
  const relay = await startRelay({ home, port: 0, pollMs: 80, ...options });
  const { clientToken } = JSON.parse(await readFile(join(home, 'client.json'), 'utf8'));
  const instance = randomUUID();
  const clients = [];
  const client = sessionId => {
    const bridge = new BridgeClient({ client: 'test', sessionId, label: 'test session' });
    clients.push(bridge);
    return bridge;
  };
  function post(path, data, headers = {}) {
    return fetch(relay.endpoint + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + relay.extensionKey, 'content-type': 'application/json',
        'x-pbs-instance': instance, ...headers },
      body: JSON.stringify(data)
    });
  }
  const poll = async (options = {}) => {
    const res = await post('/extension/poll', options);
    assert.equal(res.status, 200);
    return (await res.json()).job;
  };
  const reply = async (job, response) => {
    const res = await post('/extension/reply', { id: job.id, ...response });
    assert.equal(res.status, 200);
  };
  t.after(async () => {
    for (const item of clients) item.close();
    await relay.close();
    if (previousHome === undefined) delete process.env.PBS_HOME;
    else process.env.PBS_HOME = previousHome;
    const entries = await readdir(home);
    assert.ok(entries.every(name => ['client.json', 'extension.key', 'extension.owner'].includes(name)));
    for (const name of entries) await unlink(join(home, name));
    await rmdir(home);
  });
  return { home, relay, clientToken, client, post, poll, reply };
}

test('网申身份证仅取本机资料，绑定原页快照，拒绝混合请求并只返回匹配状态', async t => {
  const f = await fixture(t,{pollMs:2000});
  const root = await mkdtemp(join(tmpdir(),'pbs-id-test-'));
  const previous = process.env.JOBFILL_SKILL_ROOT;
  process.env.JOBFILL_SKILL_ROOT = root;
  const dirs = ['data','tools','extension'].map(d => join(root,d));
  const files = [join(dirs[0],'profile.md'),join(dirs[1],'jobfill-batch-cli.js'),join(dirs[2],'profile.js'),join(root,'request.json')];
  t.after(async () => {
    if (previous === undefined) delete process.env.JOBFILL_SKILL_ROOT;
    else process.env.JOBFILL_SKILL_ROOT = previous;
    for (const file of files) await unlink(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
    for (const dir of dirs) await rmdir(dir);
    await rmdir(root);
  });
  for (const dir of dirs) await mkdir(dir);
  await writeFile(files[1],'');
  await writeFile(files[2],'module.exports = {parse: JSON.parse};');
  const basic = {idType:'中国-居民身份证',idNumber:'99000020000101001X',birthday:'2000-01-01'};
  const url='https://fixture.test/jobs#/apply';
  const request={action:'fillConfirmedResidentId',userConfirmed:true,url,jobTitle:'合成岗位',selector:'#id',snapshotHint:{tabId:42}};
  const client=f.client('jobfill-test');
  await f.poll({probe:true});
  await client.connect();
  for (const extra of [{userConfirmed:false},{profilePath:files[0]},{number:basic.idNumber},{url:'http://fixture.test/'},{plannedFields:[]}]) {
    await writeFile(files[3], JSON.stringify({...request,...extra}));
    await assert.rejects(runJobfill(files[3],{client}),/授权/);
  }
  const params={expectedUrl:url,selector:'#id',jobTitle:'合成岗位',userConfirmed:true,snapshotId:'bound'};
  await writeFile(files[0],JSON.stringify({basic:{...basic,birthday:'2001-01-01'}}));
  await assert.rejects(client.call('jobfillResidentId',params,{tabId:42}),{code:'ID_PROFILE_BLOCKED'});
  await writeFile(files[0],JSON.stringify({basic}));
  for(const extra of [{userConfirmed:false},{number:'caller value'},{fields:[]},{submit:true}])
    await assert.rejects(client.call('jobfillResidentId',{...params,...extra},{tabId:42}),{code:'ID_PROFILE_BLOCKED'});
  await writeFile(files[3], JSON.stringify(request));
  const done=runJobfill(files[3],{client});
  const claim=await f.poll();
  assert.equal(claim.params.expectedUrl,url);
  await f.reply(claim,{result:{tabId:42,ownershipVerified:true}});
  const snapshot=await f.poll();
  assert.equal(snapshot.method,'snapshot');
  await f.reply(snapshot,{result:{url,snapshotId:'bound'}});
  const job=await f.poll();
  assert.equal(job.method,'jobfillResidentId');
  assert.equal(job.tabId,42);
  assert.deepEqual(job.params,{...params,number:basic.idNumber});
  await f.reply(job,{result:{matched:true,changed:true,value:basic.idNumber}});
  const report=await done;
  assert.equal(report.items[0].readback,'matched');
  assert.equal(JSON.stringify(report).includes(basic.idNumber),false);
});

test('普通客户端等待人工协助时，独立线程可用同一 MCP 进程，取消不会结束其他对话', {timeout:9000},async t=>{
  const f=await fixture(t,{pollMs:1500});
  await f.poll({probe:true});
  const child=spawn(process.execPath,[fileURLToPath(new URL('../src/mcp.mjs',import.meta.url))],{
    env:{...process.env,PBS_HOME:f.home,PBS_CLIENT:'codex',PBS_NATIVE_CONNECT:'off',PBS_CODEX_APP_SERVER:''},
    windowsHide:true,stdio:['pipe','pipe','ignore']});
  const end=once(child,'exit');
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const send=data=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...data})+'\n');
  const next=async()=>JSON.parse((await lines.next()).value);
  try{
    send({id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}});
    assert.equal((await next()).id,1);
    send({id:10,method:'tools/call',params:{name:'tabs',arguments:{action:'select',tabId:71,expectedUrl:'https://example.org/'}}});
    const selection=await f.poll();
    await f.reply(selection,{result:{tabId:71,ownershipVerified:true}});
    assert.equal((await next()).id,10);
    send({id:2,method:'tools/call',params:{name:'ask',arguments:{prompt:'测试等待',focus:false}}});
    const question=await f.poll();
    assert.equal(question.params.action,'start');
    await f.reply(question,{result:{state:'pending',id:'one',tabId:71}});
    send({id:3,method:'tools/call',params:{_meta:{threadId:randomUUID()},name:'tabs',arguments:{action:'list'}}});
    const other=await f.poll();
    assert.equal(other.params.action,'list');
    assert.notEqual(other.sessionId,question.sessionId);
    await f.reply(other,{result:{tabs:[]}});
    assert.equal((await next()).id,3);
    send({method:'notifications/cancelled',params:{requestId:2}});
    const closed=await f.poll();
    assert.equal(closed.params.action,'close');
    assert.equal(closed.tabId,71);
    assert.equal(closed.params.cancelled,true);
    await f.reply(closed,{result:{state:'cancelled'}});
  }finally{child.stdin.end();await end;}
});

test('popup status checks account for live clients without marking an idle bridge online',async t=>{
  const f=await fixture(t,{staleMs:250});
  const status=async()=>await (await f.post('/extension/status',{})).json();
  assert.equal((await f.post('/extension/status',{})).status,409);
  await f.post('/extension/poll',{probe:true});
  const diagnostic=await new BridgeClient({client:'doctor'}).connect();
  try {
    assert.deepEqual(await status(),{online:true,clientConnected:false,clientDisconnected:false});
    const mcp=await new BridgeClient({client:'codex',label:'MCP'}).connect();
    assert.equal((await status()).clientConnected,true);
    mcp.close();
    await delay(20);
    assert.deepEqual(await status(),{online:true,clientConnected:false,clientDisconnected:true});
    for (let i=0;i<4;i++) {
      await delay(80);
      await status();
    }
    assert.equal((await status()).online,false);
    assert.equal((await f.post('/extension/status',{}, {'x-pbs-instance':randomUUID()})).status,409);
    assert.equal((await f.post('/extension/status',{}, {authorization:'Bearer '+f.clientToken})).status,401);
  } finally {diagnostic.close();}
});

test('only an initial handshake with a rotated local token is repeated',async t=>{
  const f = await fixture(t);
  const path = join(f.home,'client.json');
  const current = await readFile(path,'utf8');
  const previous = {...JSON.parse(current),clientToken:'x'.repeat(43)};
  const probe = f.client('startup');
  const request = probe.request.bind(probe);
  const calls = [];
  // 模拟读出配置后、握手前刚好发生同端口重启。首次认证由真实中继拒绝。
  await writeFile(path,JSON.stringify(previous));
  probe.request = async (route,body)=>{
    calls.push(route);
    if(calls.length===1)await writeFile(path,current);
    return request(route,body);
  };
  await probe.connect();
  assert.deepEqual(calls,['/client/connect','/client/connect']);
  probe.close();
  await writeFile(path,JSON.stringify(previous));
  await assert.rejects(probe.connect(),{code:'UNAUTHORIZED'});
  assert.equal(calls.length,3);
});

test('offline, pairing, session collision, returned extension data and automatic release', async t => {
  const f = await fixture(t);
  const first = f.client('reader');
  await first.connect();
  assert.equal(first.sessionId, 'reader');
  assert.equal(first.ws.readyState, 1);
  assert.equal(first.extensionOnline, false);
  await assert.rejects(first.call('tabs', { action: 'list' }), { code: 'EXTENSION_OFFLINE' });
  await assert.rejects(f.client('reader').connect(), { code: 'SESSION_CONFLICT' });
  assert.equal(await f.poll(), null);
  const pending = first.call('tabs', { action: 'select', tabId: 8, expectedUrl: 'https://example.org/' });
  const selected = await f.poll();
  assert.equal(selected.params.expectedUrl, 'https://example.org/');
  assert.equal(selected.method, 'tabs');
  await f.reply(selected, { result: { selected: 8 } });
  assert.deepEqual(await pending, { selected: 8 });
  const failed = assert.rejects(first.call('snapshot', {}, { tabId: 8 }), { code: 'USER_REVOKED' });
  const snapshot = await f.poll();
  assert.equal(snapshot.tabId, 8);
  await f.reply(snapshot, { error: { code: 'USER_REVOKED', message: 'Revoked in browser' } });
  await failed;
  first.close();
  const released = await f.poll();
  assert.equal(released.params.action, 'release');
  assert.equal(released.sessionId, selected.sessionId);
  await f.reply(released, { result: {} });
  const next = f.client('reader');
  await next.connect();
  const listing = next.call('tabs', { action: 'list' });
  const list = await f.poll();
  assert.notEqual(list.sessionId, selected.sessionId);
  await f.reply(list, { result: [] });
  assert.deepEqual(await listing, []);
});

test('closing a session that only opened a tab releases its own binding, even before the reply', async t => {
  const f = await fixture(t);
  await f.poll();
  for (const closeEarly of [false, true]) {
    const opener = await f.client('opener').connect();
    const opening = opener.call('tabs', {action:'new', url:'https://example.org/'});
    const job = await f.poll();
    assert.equal(job.params.action, 'new');
    if (closeEarly) {
      const interrupted = assert.rejects(opening, {code:'CLIENT_CLOSED'});
      opener.close();
      await interrupted;
    }
    await f.reply(job, {result:{tabId:5, ownershipVerified:true}});
    if (!closeEarly) {
      await opening;
      opener.close();
    }
    const release = await f.poll();
    assert.equal(release?.params.action, 'release');
    assert.equal(release.sessionId, job.sessionId);
    await f.reply(release, {result:{released:1}});
  }
});

test('first poll confirms connection without holding the normal long poll', {timeout:3000}, async t => {
  const f = await fixture(t, {pollMs:8000});
  const response = await f.post('/extension/poll', {probe:true});
  assert.deepEqual(await response.json(), {job:null});
  const client = await f.client('online').connect();
  assert.equal(client.extensionOnline,true);
  const idle = f.poll();
  await delay(25);
  assert.equal((await f.post('/extension/wake',{})).status,200);
  assert.equal(await idle,null);
  const work = client.call('tabs',{action:'list'});
  const job = await f.poll();
  assert.equal(job.params.action,'list');
  assert.equal((await f.post('/extension/wake',{})).status,200);
  await f.reply(job,{result:{tabs:[]}});
  await work;
});

test('independent tabs can finish in reverse order while a conflicting selection waits',async t=>{
  const f=await fixture(t,{pollMs:250});
  await f.post('/extension/poll',{probe:true});
  const a=await f.client('mail').connect();
  const b=await f.client('same-tab').connect();
  const c=await f.client('form').connect();
  const saving=a.call('fill',{},{tabId:7});
  const first=await f.poll({parallel:true});
  const conflict=b.call('tabs',{action:'select',tabId:7});
  assert.equal(await f.poll({parallel:true}),null);
  const probe=await f.client('parallel-check').connect();
  assert.equal(probe.connectionHistory.lastPollLimit,4);
  const entering=c.call('type',{text:'fixture'},{tabId:9});
  const second=await f.poll({parallel:true});
  assert.equal(second.tabId,9);
  await f.reply(second,{result:{field:'form'}});
  assert.equal((await entering).field,'form');
  assert.equal((await f.post('/extension/reply',{id:second.id,result:{}})).status,409);
  await f.reply(first,{result:{field:'mail'}});
  assert.equal((await saving).field,'mail');
  const deferred=await f.poll({parallel:true});
  assert.equal(deferred.params.tabId,7);
  await f.reply(deferred,{result:{ownershipVerified:false}});
  await conflict;
});

test('the selected concurrency limit controls dispatch and invalid limits are refused',async t=>{
  const f=await fixture(t,{pollMs:100});
  await f.post('/extension/poll',{parallel:true,limit:1,probe:true});
  const a=await f.client('slow').connect();
  const b=await f.client('fast').connect();
  const one=a.call('query',{selector:'h1'},{tabId:1});
  const first=await f.poll({parallel:true,limit:1});
  const two=b.call('query',{selector:'h1'},{tabId:2});
  assert.equal(await f.poll({parallel:true,limit:1}),null);
  const raised=await f.post('/extension/poll',{parallel:true,limit:16});
  const {job,limit}=await raised.json();
  assert.equal(limit,16);
  assert.equal(job.tabId,2);
  await f.reply(job,{result:2});
  assert.equal(await two,2);
  await f.reply(first,{result:1});
  assert.equal(await one,1);
  for(const value of [0,-1,1.5,17,'8',null]){
    const response=await f.post('/extension/poll',{parallel:true,limit:value,probe:true});
    assert.equal((await response.json()).error.code,'INVALID_LIMIT');
  }
});

test('parallel work is bounded and a free slot takes the next independent page',async t=>{
  const f=await fixture(t,{pollMs:100});
  await f.post('/extension/poll',{probe:true});
  const jobs=[],calls=[];
  for(let tabId=1;tabId<=5;tabId++){
    const client=await f.client('session-'+tabId).connect();
    calls.push(client.call('query',{selector:'h1'},{tabId}));
    if(tabId<=4)jobs.push(await f.poll({parallel:true}));
  }
  assert.equal(await f.poll({parallel:true}),null);
  await f.reply(jobs[2],{result:3});
  jobs.push(await f.poll({parallel:true}));
  assert.equal(jobs[4].tabId,5);
  for(const index of [4,1,3,0])await f.reply(jobs[index],{result:jobs[index].tabId});
  assert.deepEqual(await Promise.all(calls),[1,2,3,4,5]);
});

test('an unfinished page creation holds its own release but does not block a different session',async t=>{
  const f=await fixture(t,{pollMs:100});
  await f.post('/extension/poll',{probe:true});
  const creator=await f.client('creator').connect();
  const caller=await f.client('second').connect();
  const opening=assert.rejects(creator.call('tabs',{action:'new',url:'https://example.org/'},{tabId:3}),{code:'CLIENT_CLOSED'});
  const first=await f.poll({parallel:true});
  creator.close();
  await opening;
  assert.equal(await f.poll({parallel:true}),null);
  const reading=caller.call('snapshot',{},{tabId:3});
  assert.equal(await f.poll(),null,'旧扩展只领取一个任务');
  const second=await f.poll({parallel:true});
  assert.equal(second.method,'snapshot');
  await f.reply(second,{result:{}});
  await reading;
  await f.reply(first,{result:{tabId:9,ownershipVerified:true}});
  const release=await f.poll({parallel:true});
  assert.equal(release.params.action,'release');
  assert.equal(release.sessionId,first.sessionId);
  await f.reply(release,{result:{released:1}});
});

test('a pending page check lets another client through and ignores stale probe results', async t => {
  const f = await fixture(t, {pollMs:500});
  await f.post('/extension/poll',{probe:true});
  const reader = await f.client('reader').connect();
  const other = await f.client('other').connect();
  const waiting = reader.call('wait',{for:'selector',value:'#ready',timeout:1200},{tabId:5});
  const first = await f.poll();
  assert.equal(first.params.timeout,0);
  const listing = other.call('tabs',{action:'list'});
  await f.reply(first,{error:{code:'WAIT_TIMEOUT',message:'pending'}});
  const list = await f.poll();
  assert.equal(list.method,'tabs');
  await f.reply(list,{result:{tabs:[]}});
  await listing;
  const again = await f.poll();
  assert.equal(again.sessionId,first.sessionId);
  assert.notEqual(again.id,first.id);
  assert.equal((await f.post('/extension/reply',{id:first.id,result:{matched:true}})).status,409);
  await f.reply(again,{result:{matched:true}});
  assert.equal((await waiting).matched,true);
});

test('a waiting session can time out while the next session is still busy', {timeout:2500},async t=>{
  const f = await fixture(t,{pollMs:500});
  await f.post('/extension/poll',{probe:true});
  const waiting = await f.client('waiting').connect();
  const second = await f.client('second').connect();
  const timedOut = assert.rejects(waiting.call('wait',{for:'text',value:'missing',timeout:250}),{code:'WAIT_TIMEOUT'});
  const first = await f.poll();
  const navigate = second.call('navigate',{url:'https://example.org/'},{tabId:7});
  await f.reply(first,{error:{code:'WAIT_TIMEOUT',message:'pending'}});
  const next = await f.poll();
  assert.equal(next.method,'navigate');
  await timedOut;
  await f.reply(next,{result:{ownershipVerified:true}});
  assert.equal((await navigate).ownershipVerified,true);
});

test('waiting stops on a revoked page without retrying, and zero timeout probes only once',async t=>{
  const f = await fixture(t);
  await f.post('/extension/poll',{probe:true});
  const reader = await f.client('reader').connect();
  for (const [timeout,code] of [[500,'NOT_AUTHORIZED'],[0,'WAIT_TIMEOUT']]) {
    const failed = assert.rejects(reader.call('wait',{for:'text',value:'ready',timeout},{tabId:7}),{code});
    const job = await f.poll();
    await f.reply(job,{error:{code,message:'stopped'}});
    await failed;
    assert.equal(await f.poll(),null);
  }
});

test('separate credentials, loopback Host, extension Origin, pinned instance and home ownership', async t => {
  const f = await fixture(t);
  const auth = { authorization: 'Bearer ' + f.clientToken };
  const poll = headers => f.post('/extension/poll', {}, headers);
  assert.equal((await poll(auth)).status, 401);
  assert.equal((await f.post('/client/connect', {})).status, 401);
  assert.equal((await poll({ origin: 'https://example.org' })).status, 403);
  const { request } = await import('node:http');
  const wrongHost = await new Promise((accept, reject) => {
    const req = request(f.relay.endpoint + '/extension/poll', { method: 'POST', headers: { host: 'example.org' } },
      res => { res.resume(); accept(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(wrongHost, 403);
  const origin = 'chrome-extension://' + 'a'.repeat(32);
  const paired = await poll({ origin });
  assert.equal(paired.status, 200);
  assert.equal(paired.headers.get('access-control-allow-origin'), origin);
  assert.equal((await poll({ 'x-pbs-instance': randomUUID() })).status, 409);
  assert.equal((await f.post('/extension/wake',{},auth)).status,401);
  assert.equal((await f.post('/extension/wake',{}, {'x-pbs-instance':randomUUID()})).status,409);
  assert.equal((await f.post('/client/connect', {}, { ...auth, origin })).status, 403);
  await assert.rejects(startRelay({ home: f.home, port: 0 }), { code: 'EADDRINUSE' });
  const stale = await f.post('/client/call', { method: 'tabs', params: {} }, auth);
  assert.equal((await stale.json()).error.code, 'STALE_SESSION');
});

async function recoveryFixture(t, options) {
  const f=await fixture(t,options);
  await f.poll({probe:true});
  const readOwner=async()=> (await readFile(join(f.home,'extension.owner'),'utf8')).trim();
  const original=await readOwner();
  const sign=(instance,issuedAt=Date.now())=>({
    issuedAt,proof:createHmac('sha256',f.clientToken)
      .update(JSON.stringify(['pbs-rebind',original,instance,issuedAt])).digest('base64url')
  });
  const recover=(instance,recovery=sign(instance),mode='native')=>
    f.post('/extension/poll',{probe:true,recovery},{'x-pbs-instance':instance,'x-pbs-connection':mode});
  return {...f,original,sign,recover,readOwner};
}

test('换绑需要有效的本机证明，原实例恢复会取消接管，并发重装只有一个赢家',async t=>{
  const f=await recoveryFixture(t,{staleMs:150});
  const a=randomUUID(),b=randomUUID();
  const first=f.sign(a);
  const early=await f.recover(a,first);
  assert.equal((await early.json()).error.code,'OWNER_GRACE');
  await delay(10);
  await f.poll({probe:true});
  await delay(180);
  for (const response of [
    await f.recover(a,first), await f.recover(a,f.sign(a),'manual'),
    await f.recover(b,f.sign(a)), await f.recover(a,f.sign(a,Date.now()-31000)),
    await f.recover(a,{issuedAt:Date.now(),proof:'x'.repeat(43)})
  ]) assert.equal((await response.json()).error.code,'INSTANCE_CONFLICT');
  assert.equal(await f.readOwner(),f.original);
  const outcomes=await Promise.all([f.recover(a),f.recover(b)]);
  assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,409]);
  assert.equal(await f.readOwner(),outcomes[0].ok?a:b);
  assert.equal((await f.post('/extension/poll',{probe:true})).status,409);
  assert.equal((await f.post('/extension/status',{})).status,409);
});

test('重装不能打断长轮询、转移排队或在途的写操作，换绑后旧会话失效',async t=>{
  const f=await recoveryFixture(t,{staleMs:100,pollMs:2000});
  const next=randomUUID();
  const client=await f.client('draft').connect();
  const held=f.poll();
  await delay(140);
  assert.equal((await (await f.recover(next)).json()).error.code,'INSTANCE_CONFLICT');
  const write=client.call('fill',{fields:[]},{tabId:8});
  const job=await held;
  assert.equal(job.method,'fill');
  await delay(130);
  assert.equal((await (await f.recover(next)).json()).error.code,'INSTANCE_CONFLICT');
  await f.reply(job,{result:'original'});
  assert.equal(await write,'original');
  const queued=client.call('snapshot',{},{tabId:8});
  await delay(130);
  assert.equal((await (await f.recover(next)).json()).error.code,'INSTANCE_CONFLICT');
  const read=await f.poll();
  await f.reply(read,{result:'old tab'});
  assert.equal(await queued,'old tab');
  await delay(130);
  assert.equal((await f.recover(next)).status,200);
  await delay(25);
  assert.equal(client.ws.readyState,3);
  assert.equal((await (await f.recover(next)).json()).job,null);
});

test('delivered fill times out with unknown outcome and is never redelivered', async t => {
  const f = await fixture(t, { jobMs: 300, pollMs: 40, staleMs: 80 });
  await f.poll();
  const client = await f.client('editor').connect();
  const result = assert.rejects(client.call('fill', { text: 'value' }, { tabId: 17 }), { code: 'OUTCOME_UNKNOWN' });
  const fill = await f.poll();
  assert.equal(fill.method, 'fill');
  assert.equal(await f.poll(), null);
  await result;
  assert.equal((await f.post('/extension/reply', { id: fill.id, result: 'late' })).status, 409);
  assert.equal(await f.poll(), null);
  await delay(130);
  await assert.rejects(client.call('tabs', { action: 'list' }), { code: 'EXTENSION_OFFLINE' });
});

test('idle client retains its socket and selected session through the next operation', async t => {
  const f = await fixture(t, { pollMs: 30 });
  await f.poll();
  const bridge = await f.client('idle-owner').connect();
  const selection = bridge.call('tabs', { action: 'select', tabId: 11 });
  const selected = await f.poll();
  await f.reply(selected, { result: true });
  await selection;
  // 可拉长为一次真实的人工阅读间隔，常规测试保持快速。
  await delay(Number(process.env.PBS_TEST_IDLE_MS || 100));
  assert.equal(bridge.ws.readyState, 1);
  await f.poll();
  const snapshot = bridge.call('snapshot', {}, { tabId: 11 });
  const job = await f.poll();
  assert.equal(job.method, 'snapshot');
  assert.equal(job.sessionId, selected.sessionId);
  await f.reply(job, { result: { title: 'Still owned' } });
  assert.deepEqual(await snapshot, { title: 'Still owned' });
});
