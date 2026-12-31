import assert from 'node:assert/strict';
import {beforeEach,test} from 'node:test';
import {bindSiteDocument} from '../extension/site-tabs.js';
import {groupControlledTab} from '../extension/controlled-groups.js';

const tabId = 17;
const sessionId = 'tab-test';
const initial = 'https://careers.example.org/start';
const requested = 'https://careers.example.org/apply';
const other = 'https://accounts.example.org/login';
let state;

function event() {
  const listeners = new Set();
  return {addListener: listener => listeners.add(listener),removeListener: listener => listeners.delete(listener),
    emit: (...args) => { for (const listener of listeners) listener(...args); }};
}
function storage(getValues) {
  return {
    get: async keys => {
      const values = getValues();
      return structuredClone(keys == null ? values : Object.fromEntries([keys].flat().map(key => [key,values[key]])));
    },
    set: async values => Object.assign(getValues(),structuredClone(values)),
    remove: async key => { delete getValues()[key]; },
    setAccessLevel: async () => {}
  };
}
function document(url,documentId) {
  return {url,documentId,documentLifecycle:'active'};
}
function commit(url,documentId) {
  state.frame = document(url,documentId);
  state.tab = {id:tabId,url,status:'complete'};
  chrome.tabs.onUpdated.emit(tabId,{status:'loading',url});
}

globalThis.chrome = {
  runtime: {id:'tab-test',getURL:path => 'chrome-extension://tab-test/' + path,onMessage:event(),onConnect:event(),onStartup:event(),onInstalled:event()},
  alarms: {onAlarm:event(),create() {}},
  storage: {local:storage(() => state.local),session:storage(() => state.session),onChanged:event()},
  permissions: {contains:async () => state.authorized},
  action: {setBadgeText:async () => {}},
  tabs: {
    onRemoved:event(),onReplaced:event(),onUpdated:event(),
    async get(id) {
      if (!state.tab || id !== tabId) throw new Error('No tab with id: ' + id);
      if (state.beforeRead) await state.beforeRead();
      return {...state.tab};
    },
    async create(options) {
      state.created.push(options);
      state.start(options.url);
      return {id:tabId};
    },
    async update(id,options) {
      assert.equal(id,tabId);
      state.navigated.push(options.url);
      state.start(options.url);
    },
    async goBack(id) {
      assert.equal(id,tabId);
      state.navigated.push('back');
      state.start('back');
    }
  },
  webNavigation: {getFrame:async () => state.frame && {...state.frame},onCommitted:event(),
    onHistoryStateUpdated:event(),onReferenceFragmentUpdated:event()},
  scripting: {
    async executeScript({target,func,args}) {
      assert.equal(target.tabId,tabId);
      // 标记清除允许在旧文档已离开时执行，不属于文档绑定探测。
      if (func.name === 'draw') return [];
      assert.deepEqual(target.documentIds,[state.frame.documentId]);
      const {url,documentId} = state.frame;
      state.probes.push({documentId,func:func.name});
      if (func.name === 'registerFrames') {
        return [{documentId,result:{result:{count:1,origins:[],unavailable:0}}}];
      }
      if (func.name === 'operateOnPage') {
        state.beforeSnapshotReply?.();
        return [{documentId,result:{result:{url,title:'合成表单',snapshotId:args[4],fields:[],elements:[]}}}];
      }
      state.beforeProbeReply?.();
      return [{documentId,result:{url,title:'合成表单'}}];
    }
  }
};

function reset() {
  state = {
    created:[],navigated:[],probes:[],authorized:true,
    session:{},local:{connectionPaused:true},
    start:url => commit(url,'new-document')
  };
}

reset();
await import('../extension/worker.js');
beforeEach(reset);

async function request(method,params) {
  const result = await new Promise(resolve => chrome.runtime.onMessage.emit({type:'job',job:{sessionId,method,params}},
    {id:chrome.runtime.id,url:chrome.runtime.getURL('options.html')},resolve));
  assert.equal(result.error,undefined,result.error?.message);
  return result.result;
}

function ownInitialTab() {
  commit(initial,'old-document');
  state.session.grants = {[tabId]:{tabId,url:initial,documentId:'old-document',siteGranted:true,
    owner:sessionId,createdBy:sessionId,binding:'before',label:'招聘'}};
}

test('grouping skips stale claims, pauses, pinned tabs, user groups and intervening layout changes',async t=>{
  const page={tabId,url:initial,documentId:'doc',owner:sessionId,binding:'current',siteGranted:true,sessionNumber:1};
  const calls=[];
  const base={id:tabId,url:initial,groupId:-1,windowId:1,index:1,status:'complete'};
  const original=chrome.tabs;
  t.after(()=>{chrome.tabs=original;delete chrome.tabGroups;});
  chrome.tabs={...original,query:async()=>{
    const tab={...state.tab};
    state.afterLayout?.();
    return [tab];
  },group:async request=>{calls.push(request);return 123;}};
  chrome.tabGroups={get:async()=>({title:'用户自建组',color:'cyan',windowId:1}),update:async()=>{}};
  for (const change of [
    ()=>{state.session.grants[tabId].owner=null;},
    ()=>{state.session.grants[tabId].binding='reclaimed';},
    ()=>{state.session['skipSite:'+tabId]=true;},
    ()=>{state.tab.pinned=true;},
    ()=>{state.tab.groupId=45;},
    ()=>{state.tab.groupId=46;state.session['pbsGroupId:46']={title:'PBS 4',color:'cyan',windowId:1};},
    ()=>{state.frame.documentId='different-document';},
    ()=>{state.authorized=false;},
    ()=>{state.local.groupTabs=false;},
    ()=>{state.local['siteAccess:'+new URL(initial).origin]={blocked:true};},
    ()=>{state.afterLayout=()=>{state.tab.index++;};}
  ]) {
    reset();
    state.local.groupTabs=true;
    state.session.grants={[tabId]:{...page}};
    state.tab={...base};
    state.frame=document(initial,'doc');
    change();
    await groupControlledTab(page);
    assert.deepEqual(calls,[],String(change));
  }
  state.afterLayout=null;
  state.tab={...base};
  await groupControlledTab(page);
  assert.deepEqual(calls,[{tabIds:[tabId],createProperties:{windowId:1}}]);
});

test('pause is acknowledged after the current action and excludes the next write',async()=>{
  ownInitialTab();
  const started=Promise.withResolvers();
  const release=Promise.withResolvers();
  const events=[];
  state.beforeRead=async()=>{
    started.resolve();
    await release.promise;
  };
  state.beforeSnapshotReply=()=>events.push('write');
  const write=request('fill',{tabId,fields:[{selector:'#note',value:'once'}]});
  await started.promise;
  const pause=new Promise(resolve=>chrome.runtime.onMessage.emit({type:'revoke',tabId},
    {id:chrome.runtime.id,url:chrome.runtime.getURL('popup.html')},reply=>{
      events.push('pause');
      resolve(reply);
    }));
  await new Promise(resolve=>setImmediate(resolve));
  release.resolve();
  await write;
  assert.deepEqual(await pause,{result:{}});
  assert.deepEqual(events,['write','pause']);
  assert.equal(state.session['skipSite:'+tabId],true);
  assert.equal(state.session.grants[tabId],undefined);
  const denied=await new Promise(resolve=>chrome.runtime.onMessage.emit({
    type:'job',job:{sessionId,method:'fill',params:{tabId,fields:[{selector:'#note',value:'again'}]}}
  },{id:chrome.runtime.id,url:chrome.runtime.getURL('options.html')},resolve));
  assert.equal(denied.error.code,'NOT_AUTHORIZED');
  assert.deepEqual(events,['write','pause']);
});

test('a stalled page selection does not lock the grant table for a different tab',async t=>{
  const slow=Promise.withResolvers();
  const entered=Promise.withResolvers();
  const secondId=tabId+1;
  state.session.grants={
    [tabId]:{tabId,url:initial,documentId:'one',owner:null,siteGranted:true},
    [secondId]:{tabId:secondId,url:requested,documentId:'two',owner:null,siteGranted:true}
  };
  t.mock.method(chrome.tabs,'get',async id=>({id,url:id===tabId?initial:requested,status:'complete',groupId:-1}));
  t.mock.method(chrome.scripting,'executeScript',async({target})=>{
    if(target.tabId===tabId){entered.resolve();await slow.promise;}
    return [{result:target.tabId===tabId?initial:requested}];
  });
  const select=(id,url)=>new Promise(resolve=>chrome.runtime.onMessage.emit({
    type:'job',job:{sessionId:'session-'+id,method:'tabs',params:{tabId:id,action:'select',expectedUrl:url}}
  },{id:chrome.runtime.id,url:chrome.runtime.getURL('options.html')},resolve));
  const first=select(tabId,initial);
  await entered.promise;
  let timer;
  try {
    const second=await Promise.race([select(secondId,requested),new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('第二页认领被第一页面阻塞')),1000);
    })]);
    assert.equal(second.result?.ownershipVerified,true);
  } finally {
    clearTimeout(timer);
    slow.resolve();
  }
  assert.equal((await first).result.ownershipVerified,true);
  const grants=state.session.grants;
  assert.equal(grants[tabId].owner,'session-'+tabId);
  assert.equal(grants[secondId].owner,'session-'+secondId);
  assert.notEqual(grants[tabId].sessionNumber,grants[secondId].sessionNumber);
});

test('new performs one background create and binds the exact loaded document',async () => {
  assert.deepEqual(await request('tabs',{action:'new',url:requested,label:'招聘'}),{tabId,url:requested,ownershipVerified:true});
  assert.deepEqual(state.created,[{url:requested,active:false}]);
  assert.deepEqual(state.navigated,[]);
  const grant = state.session.grants[tabId];
  assert.equal(grant.documentId,'new-document');
  assert.equal(grant.owner,sessionId);
  assert.equal(grant.createdBy,sessionId);
  assert.equal(grant.label,'招聘');
});

test('new reports the committed redirect URL without claiming or navigating again',async () => {
  state.start = () => commit(other,'redirect');
  assert.deepEqual(await request('tabs',{action:'new',url:requested}),{tabId,url:other,requestedUrl:requested,
    ownershipVerified:false,navigationStatus:'redirected'});
  assert.equal(state.created.length,1);
  assert.deepEqual(state.navigated,[]);
  assert.deepEqual(state.probes,[]);
  assert.equal(state.session.grants?.[tabId],undefined);
});

test('only a loaded target with unavailable permission requests authorization',async () => {
  state.authorized = false;
  state.start = () => {
    commit(requested,'new-document');
    delete state.tab.url;
  };
  assert.deepEqual(await request('tabs',{action:'new',url:requested}),{tabId,url:requested,requestedUrl:requested,
    ownershipVerified:false,navigationStatus:'authorization_required',requiresAuthorization:true});
  assert.deepEqual(state.probes,[]);
});

test('a pending target without a committed URL reports timeout and a removed tab reports closure',async () => {
  state.authorized = false;
  state.tab = {id:tabId,status:'loading',pendingUrl:requested};
  assert.deepEqual(await bindSiteDocument(tabId,requested),{url:null,requestedUrl:requested,
    ownershipVerified:false,navigationStatus:'load_timeout'});
  state.start = () => { state.tab = null; };
  assert.deepEqual(await request('tabs',{action:'new',url:requested}),{tabId,url:null,requestedUrl:requested,
    ownershipVerified:false,navigationStatus:'target_closed'});
  assert.equal(state.created.length,1);
});

test('navigate preserves the owned snapshot and creator when the document is verified',async () => {
  ownInitialTab();
  const receipt = await request('navigate',{url:requested,tabId});
  assert.equal(receipt.navigationRequested,true);
  assert.equal(receipt.ownershipVerified,true);
  assert.equal(receipt.url,requested);
  assert.ok(receipt.snapshotId && receipt.meta.includes(receipt.snapshotId));
  assert.equal(state.session.grants[tabId].owner,sessionId);
  assert.equal(state.session.grants[tabId].createdBy,sessionId);
  assert.notEqual(state.session.grants[tabId].binding,'before');
  assert.deepEqual(state.navigated,[requested]);
});

test('navigate drops the old owner on redirect and neither claims nor snapshots the other page',async () => {
  ownInitialTab();
  state.start = () => commit(other,'redirect');
  assert.deepEqual(await request('navigate',{url:requested,tabId}),{tabId,url:other,requestedUrl:requested,
    navigationRequested:true,ownershipVerified:false,navigationStatus:'redirected'});
  assert.equal(state.session.grants[tabId],undefined);
  assert.deepEqual(state.probes,[]);
  assert.deepEqual(state.navigated,[requested]);
});

test('a new document at the same URL during binding invalidates the receipt',async () => {
  state.beforeProbeReply = () => commit(requested,'replacement');
  assert.deepEqual(await request('tabs',{action:'new',url:requested}),{tabId,url:requested,requestedUrl:requested,
    ownershipVerified:false,navigationStatus:'target_changed'});
  assert.equal(state.session.grants?.[tabId],undefined);
  assert.equal(state.created.length,1);
});

test('navigation rechecks the target after snapshot and drops the snapshot when the user moves away',async () => {
  ownInitialTab();
  state.beforeSnapshotReply = () => commit(other,'user-document');
  assert.deepEqual(await request('navigate',{url:requested,tabId}),{tabId,url:other,requestedUrl:requested,
    navigationRequested:true,ownershipVerified:false,navigationStatus:'target_changed'});
  assert.equal(state.session.grants[tabId],undefined);
  assert.deepEqual(state.navigated,[requested]);
});

test('history navigation binds a Chrome-confirmed forward/back commit',async () => {
  ownInitialTab();
  state.start = () => {
    commit(requested,'history-document');
    chrome.webNavigation.onCommitted.emit({tabId,frameId:0,documentId:'history-document',url:requested,
      transitionQualifiers:['forward_back']});
  };
  const receipt = await request('navigate',{action:'back',tabId});
  assert.equal(receipt.ownershipVerified,true);
  assert.equal(receipt.url,requested);
  assert.deepEqual(state.navigated,['back']);
});

test('an unrelated commit while waiting on back cannot take ownership',async () => {
  ownInitialTab();
  state.start = () => {
    commit(other,'user-document');
    chrome.webNavigation.onCommitted.emit({tabId,frameId:0,documentId:'user-document',url:other,
      transitionQualifiers:['from_address_bar']});
  };
  assert.deepEqual(await request('navigate',{action:'back',tabId}),{tabId,url:other,
    navigationRequested:true,ownershipVerified:false,navigationStatus:'target_changed'});
  assert.equal(state.session.grants[tabId],undefined);
  assert.deepEqual(state.probes,[]);
  assert.deepEqual(state.navigated,['back']);
});
test('single-tab handoff verifies owner and URL, preserves siblings and permits fresh claim',async t=>{
  t.mock.method(chrome.scripting,'executeScript',async({target})=>{
    assert.deepEqual(target.documentIds,[state.frame.documentId]);
    return [{result:state.frame.url}];
  });
  ownInitialTab();
  const otherId=tabId+1;
  state.session.grants[otherId]={...state.session.grants[tabId],tabId:otherId,binding:'sibling'};
  const send=(owner,action,expectedUrl=initial)=>new Promise(resolve=>chrome.runtime.onMessage.emit(
    {type:'job',job:{sessionId:owner,method:'tabs',params:{action,tabId,expectedUrl}}},
    {id:chrome.runtime.id,url:chrome.runtime.getURL('options.html')},resolve));
  assert.equal((await send('second','select')).error.code,'TAB_OCCUPIED');
  assert.equal((await send('second','releaseTab')).error.code,'TAB_OCCUPIED');
  assert.ok((await send(sessionId,'releaseTab',other)).error);
  assert.equal(state.session.grants[tabId].owner,sessionId);
  assert.deepEqual((await send(sessionId,'releaseTab')).result,{tabId,released:true});
  assert.equal(state.session.grants[tabId].owner,null);
  assert.equal(state.session.grants[otherId].owner,sessionId);
  const reclaimed=await send('second','select'); assert.equal(reclaimed.error,undefined); assert.equal(reclaimed.result.ownershipVerified,true);
  const page=state.session.grants[tabId];
  assert.equal(page.owner,'second');
  assert.equal(page.createdBy,sessionId);
  assert.notEqual(page.binding,'before');
  state.session['skipSite:'+tabId]=true;
  assert.equal((await send('second','releaseTab')).error.code,'NOT_AUTHORIZED');
  assert.equal(state.session['skipSite:'+tabId],true);
});
