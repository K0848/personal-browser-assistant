import {borrowNetworkDebugger} from './network-tools.js';
import {siteAccess} from './access-policy.js';

// 每次等待只记录请求编号和活跃时间。请求头、正文和地址均不进入等待状态。
const waits=new Map();
export async function observeIdle(job,grant) {
  const key=job.id;
  const existing=waits.get(key);
  if(existing){
    if(existing.owner!==job.sessionId||existing.doc!==grant.documentId)throw new Error('等待中的文档已失效');
    const matched=!existing.requests.size && Date.now()-existing.last>=500;
    if(matched)await existing.finish();
    return {matched,observed:'network',quietMs:500};
  }
  const access=await siteAccess(grant.url);
  if(!access?.debug||!await chrome.permissions.contains({permissions:['debugger']}))throw Object.assign(new Error('观察网络空闲需要本站增强版调试权限；也可以等待指定文字或控件'),{code:'PERMISSION_DENIED'});
  const target={tabId:grant.tabId};
  const release=borrowNetworkDebugger(grant,job.sessionId);
  if(!release)await chrome.debugger.attach(target,'1.3');
  const state={owner:job.sessionId,doc:grant.documentId,requests:new Set(),last:Date.now()};
  const event=(source,name,params)=>{
    if(source.tabId!==grant.tabId)return;
    if(name==='Network.requestWillBeSent')state.requests.add(params.requestId);
    else if(name==='Network.loadingFinished'||name==='Network.loadingFailed')state.requests.delete(params.requestId);
    else return;
    state.last=Date.now();
  };
  let timer;
  state.finish=async()=>{
    if(waits.get(key)!==state)return;
    waits.delete(key);clearTimeout(timer);
    chrome.debugger.onEvent.removeListener(event);
    if(release)release();else await chrome.debugger.detach(target).catch(()=>undefined);
  };
  waits.set(key,state);
  timer=setTimeout(()=>state.finish(),(job.params.timeout??10000)+150);
  chrome.debugger.onEvent.addListener(event);
  try{
    await chrome.debugger.sendCommand(target,'Network.enable');
    const [doc]=await chrome.scripting.executeScript({target:{tabId:grant.tabId,documentIds:[grant.documentId]},func:()=>location.href});
    if(doc?.result!==grant.url)throw new Error('网页已导航');
  }catch(error){await state.finish();throw error;}
  return {matched:false,observed:'network',quietMs:500};
}
