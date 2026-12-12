import {siteAccess,siteFlags} from './access-policy.js';

const active = new Map();
const closing = new Map();
const observationMs = 30000;
const bodyBytes=new WeakMap();
export function retainNetworkRecord(records,row) {
  bodyBytes.set(row,typeof row.body==='string' ? new Blob([row.body]).size : 0);
  records.push(row);
  let bytes=records.reduce((n,item)=>n+(bodyBytes.get(item)||0),0);
  while(records.length>24 || bytes>1024*1024)bytes-=bodyBytes.get(records.shift())||0;
}
const unchanged = (stored, grant, owner) => stored?.owner === owner && stored.url === grant.url &&
  stored.documentId === grant.documentId && stored.binding === grant.binding;

function fail(code, message) { return Object.assign(new Error(message), {code}); }

async function stop(state, erase, detached = false) {
  if (erase) state.records.length = 0;
  if (active.get(state.grant.tabId) !== state) return;
  active.delete(state.grant.tabId);
  clearTimeout(state.timer);
  for (const [event, listener] of state.listeners) event.removeListener(listener);
  state.pending.clear();
  if (!detached && state.attached) {
    // 同一标签在旧 detach 完成前不能被新的操作接管。
    const done = chrome.debugger.detach(state.target).catch(() => undefined);
    closing.set(state.grant.tabId, done);
    await done;
    if (closing.get(state.grant.tabId) === done) closing.delete(state.grant.tabId);
  }
}

export function endNetworkObservation(tabId, owner) {
  const state=active.get(tabId);
  return state && (owner===undefined || state.owner===owner) ? stop(state,true) : Promise.resolve();
}

export function borrowNetworkDebugger(grant, owner) {
  const state=active.get(grant.tabId);
  if (!state?.ready || !unchanged(grant,state.grant,owner) || state.owner!==owner) return null;
  state.borrowed++;
  let returned=false;
  return () => {
    if(returned)return;
    returned=true;
    state.borrowed--;
    if(state.borrowed===0 && Date.now()>=state.deadline)void stop(state,false);
  };
}

function describe(state) {
  return {active:active.get(state.grant.tabId)===state, until:new Date(state.deadline).toISOString(),
    pending:state.pending.size, retained:state.records.filter(row=>row.source==='observed-request').length};
}

export async function observe(grant,owner,inject,records,limit,{scrubUrl,printable}) {
  const tabId=grant.tabId, origin=new URL(grant.url).origin, siteKey='siteAccess:'+origin;
  await closing.get(tabId);
  const previous=active.get(tabId);
  if(previous?.ready && previous.owner===owner && unchanged(grant,previous.grant,owner)){
    await Promise.allSettled([...previous.reads]);
    return describe(previous);
  }
  if(previous)await stop(previous,true);
  const state={grant:{...grant},owner,target:{tabId},records,listeners:[],pending:new Map(),reads:new Set(),
    deadline:Date.now()+observationMs,borrowed:0,ready:false,attached:false};
  const live=()=>active.get(tabId)===state;
  const send=(method,params={})=>chrome.debugger.sendCommand(state.target,method,params);
  const on=(event,listener)=>{event.addListener(listener);state.listeners.push([event,listener]);};
  const revoke=()=>void stop(state,true);
  active.set(tabId,state);
  try {
    // 安装监听后重新读取授权，覆盖「读取旧值→订阅」之间撤销权限的竞态。
    on(chrome.storage.onChanged,(changes,area)=>{
      if(area==='session' && (changes['skipSite:'+tabId]?.newValue || (changes.grants && !unchanged(changes.grants.newValue?.[tabId],grant,owner)) ||
          (changes.connection && !changes.connection.newValue?.online))) revoke();
      if(area==='local' && (changes.pairing || (changes[siteKey] && !siteFlags(changes[siteKey].newValue)?.network)))revoke();
    });
    on(chrome.tabs.onUpdated,(id,change)=>{
      if(id===tabId && (change.status==='loading' || (change.url!==undefined && change.url!==grant.url)))revoke();
    });
    on(chrome.tabs.onRemoved,id=>{if(id===tabId)revoke();});
    on(chrome.tabs.onReplaced,(_,removed)=>{if(removed===tabId)revoke();});
    on(chrome.permissions.onRemoved,change=>{
      if(change.permissions?.includes('debugger') || change.origins?.length)revoke();
    });
    on(chrome.debugger.onDetach,source=>{if(source.tabId===tabId)void stop(state,true,true);});
    const [session,flags] = await Promise.all([
      chrome.storage.session.get(['grants','connection','skipSite:'+tabId]),siteAccess(grant.url)
    ]);
    if(!live() || session['skipSite:'+tabId] || !unchanged(session.grants?.[tabId],grant,owner) || !session.connection?.online || !flags?.network)
      throw fail('PERMISSION_DENIED','A live document, owner and site network observation permission are required');
    try {await chrome.debugger.attach(state.target,'1.3');}
    catch {throw fail('DEBUGGER_UNAVAILABLE','Another debugger may hold this tab');}
    state.attached=true;
    if(!live()){await chrome.debugger.detach(state.target);throw fail('TARGET_CHANGED','Authorization changed');}
    const frame=(await send('Page.getFrameTree')).frameTree.frame;
    if(frame.url!==grant.url || await inject(grant,()=>location.href)!==grant.url || !live())
      throw fail('TARGET_CHANGED','Authorized document changed');
    on(chrome.debugger.onEvent,(source,method,p)=>{
      if(!live() || source.tabId!==tabId || source.sessionId || Date.now()>=state.deadline) return;
      if(method==='Network.requestWillBeSent'){
        state.pending.delete(p.requestId);
        if(state.pending.size>=24 || p.redirectResponse || !['XHR','Fetch'].includes(p.type) ||
            p.frameId!==frame.id || p.loaderId!==frame.loaderId || p.documentURL!==grant.url ||
            new URL(p.request.url).origin!==origin)return;
        state.pending.set(p.requestId,{url:scrubUrl(p.request.url),method:p.request.method,source:'observed-request',bodyAvailable:false});
      }
      const row=state.pending.get(p.requestId);
      if(!row)return;
      if(method==='Network.responseReceived'){
        if(p.frameId!==frame.id || p.loaderId!==frame.loaderId || new URL(p.response.url).origin!==origin){
          state.pending.delete(p.requestId);return;
        }
        row.status=p.response.status;row.type=p.response.mimeType;
      }
      if(method==='Network.loadingFailed'){state.pending.delete(p.requestId);return;}
      if(method!=='Network.loadingFinished'||!row.status)return;
      state.pending.delete(p.requestId);
      row.bytes=p.encodedDataLength;
      const read=(async()=>{
        if(state.reads.size<8 && /(?:^|[+/])json$/i.test(row.type) && row.bytes<=256000){
          try {
            const body=await send('Network.getResponseBody',{requestId:p.requestId});
            if(!body.base64Encoded && body.body.length<=256000)Object.assign(row,printable(row.url,body.body,row.type,limit));
          } catch {row.reason='BODY_EVICTED';}
        }
        if(!live())return;
        retainNetworkRecord(records,row);
      })();
      state.reads.add(read);void read.finally(()=>state.reads.delete(read));
    });
    await send('Network.enable',{maxTotalBufferSize:1500000,maxResourceBufferSize:256000,maxPostDataSize:0});
    if(!live())throw fail('TARGET_CHANGED','Authorization changed');
    state.ready=true;
    state.timer=setTimeout(()=>{if(!state.borrowed)void stop(state,false);},Math.max(0,state.deadline-Date.now()));
    // 首次调用可立即带回已经发生的响应；调用结束后继续观察至固定截止时间。
    await new Promise(resolve=>setTimeout(resolve,300));
    return describe(state);
  } catch(error) {
    await stop(state,true);
    throw error;
  }
}
