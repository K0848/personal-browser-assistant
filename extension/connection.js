import {parallelLimitOrDefault} from './parallel-limit.js';

const defaultRelay='http://127.0.0.1:19441';
const nativeHost = 'com.pbs_independent.connect';
let running;
let activeRequest;
let livePairing;
let pollingWith;
let refreshPairing = false;
let stoppingForReload = false;
let resumeRetry;
let parallelLimit;
let resumeCapacity;
let liveStatus = {online:false,checking:true,message:'正在确认本机连接…'};
const views = new Set();
const busyPages = new Map();

function sendActivity(port) {
  if (port.name !== 'popup-status') return;
  try { port.postMessage({type:'activity',pages:[...busyPages.values()]}); }
  catch { views.delete(port); } // 弹窗已关，Chrome 可能稍后才发断开事件。
}

export async function trackPageOperation(grant,method,operate) {
  // 只在目标页已核验并开始执行后标记。排队、选择标签、更新状态均不算页面操作。
  const {tabId,owner}=grant;
  busyPages.set(tabId,{tabId,owner,method});
  views.forEach(sendActivity);
  try { return await operate(); }
  finally {
    busyPages.delete(tabId);
    views.forEach(sendActivity);
  }
}

// 后台被 Chrome 终止时端口随即断开，视图不能沿用上一个后台留下的绿色状态。
export function observeConnection(port) {
  views.add(port);
  port.onDisconnect.addListener(() => views.delete(port));
  port.postMessage(liveStatus);
  sendActivity(port);
}
async function post(route, payload, pairing, signal) {
  const url=(pairing.endpoint || defaultRelay)+'/extension/'+route;
  const request={method:'POST',headers:{
    'Content-Type':'application/json',Authorization:'Bearer '+pairing.token,'X-PBS-Instance':pairing.instance,
    'X-PBS-Version':chrome.runtime.getManifest().version,'X-PBS-Connection':pairing.mode || 'manual',
    'X-PBS-Edition':chrome.runtime.getManifest().permissions.includes('debugger')?'enhanced':'standard'
  },body:JSON.stringify(payload),credentials:'omit',cache:'no-store',redirect:'error',
    signal:AbortSignal.any([signal,AbortSignal.timeout(route==='status' ? 2000 : 12000)])};
  let res;
  try {
    res=await fetch(url,request);
    if(res.ok)return await res.json();
  }
  catch(error){
    if(request.signal.reason?.name==='TimeoutError')throw Object.assign(new Error('本机桥接响应超时'),{code:'NETWORK_ERROR'});
    if(!(error instanceof TypeError))throw error;
    throw Object.assign(new Error('暂时无法访问本机 PBS'),{code:'NETWORK_ERROR'});
  }
  let detail;
  try { detail=(await res.json())?.error; }
  catch(error){
    // 非 JSON 的 HTTP 错误仍可按响应状态归因。
    if(signal.aborted || !(error instanceof SyntaxError || error instanceof TypeError))throw error;
  }
  throw Object.assign(new Error(typeof detail?.message==='string'?detail.message:'本机服务 HTTP '+res.status),{
    code:typeof detail?.code==='string'?detail.code:undefined,status:res.status,retryAfterMs:detail?.retryAfterMs
  });
}

export async function checkLink() {
  const pairing = livePairing;
  const controller = activeRequest;
  if (!liveStatus.online) return liveStatus;
  if (!pairing || !controller || controller.signal.aborted) return {online:false};
  const link = await post('status',{},pairing,controller.signal);
  if (controller !== activeRequest || controller.signal.aborted || pairing !== livePairing || !liveStatus.online)
    return {online:false,checking:true};
  return link;
}

async function setStatus(online,message,code) {
  if (!online) livePairing=undefined;
  liveStatus={online,message,...(code?{code}:{}),...(code==='CONNECTING'?{checking:true}:{})};
  for(const port of views){
    try { port.postMessage(liveStatus); }
    catch { views.delete(port); } // 已关闭的弹窗可能尚未送达 onDisconnect。
  }
  await chrome.storage.session.set({connection:liveStatus});
}

function retryDelay(ms,signal) {
  return new Promise(resolve=>{
    if(signal.aborted || refreshPairing){resolve();return;}
    function finish(){
      clearTimeout(timer);
      signal.removeEventListener('abort',finish);
      resumeRetry=undefined;
      resolve();
    }
    const timer=setTimeout(finish,ms);
    resumeRetry=finish;
    signal.addEventListener('abort',finish,{once:true});
  });
}

async function localConnection(recoverFor) {
  const reply=await chrome.runtime.sendNativeMessage(nativeHost,{type:'extension-pairing',version:1,recoverFor})
    .catch(cause=>{throw Object.assign(new Error('本机连接程序暂不可用',{cause}),{code:'NATIVE_UNAVAILABLE'});});
  if(!reply?.ok)throw Object.assign(new Error('本机 PBS 尚未就绪'),{code:'NATIVE_UNAVAILABLE'});
  if(typeof reply.token!=='string' || !/^[\w-]{43}$/.test(reply.token))throw new Error('本机配对信息无效');
  const endpoint=new URL(reply.endpoint);
  if(endpoint.protocol!=='http:' || endpoint.hostname!=='127.0.0.1' || !endpoint.port ||
      endpoint.username || endpoint.password || endpoint.pathname!=='/' || endpoint.search || endpoint.hash)throw new Error('本机连接地址无效');
  return {endpoint:endpoint.origin,token:reply.token,recovery:recoverFor && reply.recovery};
}

// 回执绑定领取时的地址和配对信息。只发送一次，网络异常时由调用方核对实际页面。
async function executeAndReply(job,runJob,pairing,signal) {
  let reply;
  try {
    reply={result:await runJob(job)};
  } catch(error) {
    reply={error:{code:typeof error.code==='string'?error.code:'EXTENSION_ERROR',message:error.message}};
  }
  // 发送回执后到 Chrome 实际重载之间仍可能有闹钟或弹窗唤醒，旧后台须停止领新任务。
  if(job.method==='reload' && reply.result?.reloadRequested)stoppingForReload=true;
  if(!signal.aborted)await post('reply',{id:job.id,...reply},pairing,signal);
  return reply.result;
}

// 冲突会跨服务工作线程休眠保留，手动重连或重新配对才恢复本次浏览器会话的尝试。
export function connectBackground(runJob,{retryConflict=false}={}) {
  if(running || stoppingForReload)return running;
  const controller=new AbortController();activeRequest=controller;
  const active = new Set();
  running=(async()=>{
    try{
      await chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
      const settings=await chrome.storage.local.get(['pairing','connectionPaused','instanceId','parallelLimit','pendingNativeInstall']);
      parallelLimit ??= parallelLimitOrDefault(settings.parallelLimit);
      if(controller.signal.aborted)return;
      if(settings.connectionPaused){await setStatus(false,'已断开');return;}
      if(!retryConflict){
        const {connection}=await chrome.storage.session.get('connection');
        if(connection?.code==='INSTANCE_CONFLICT'){await setStatus(false,connection.message,connection.code);return;}
      }
      const instance=settings.instanceId || settings.pairing?.instance || crypto.randomUUID();
      // 只有首次安装或用户明确重连才可申请恢复。普通后台唤醒不能来回争抢绑定。
      let firstInstall=!settings.pairing && (!settings.instanceId || settings.pendingNativeInstall===true);
      if(!settings.instanceId)await chrome.storage.local.set({instanceId:instance,pendingNativeInstall:firstInstall});
      let allowRecovery=firstInstall || retryConflict;
      let waitedForOwner=false;
      const manual=settings.pairing && {...settings.pairing,instance,mode:'manual'};
      // 用户明确选择手动连接时直接使用保存的配对码，存量配对仍可作为本机通道的后备。
      let pairing=settings.pairing?.mode==='manual'?manual:undefined;
      let failures=0;
      let refreshedNative=false;
      while(!controller.signal.aborted){
        try {
          // 手动重连在两次领任务之间刷新配对，保留已领取任务的执行和回执。
          if(refreshPairing){
            await Promise.all(active);
            if(controller.signal.aborted)break;
            refreshPairing=false;
            allowRecovery=true;
            waitedForOwner=false;
            await setStatus(false,'正在重新连接本机 PBS…','CONNECTING');
            pairing=settings.pairing?.mode==='manual'?manual:undefined;
            failures=0;
            refreshedNative=false;
          }
          if(!pairing){
            try { pairing={...await localConnection(allowRecovery ? instance : undefined),instance,mode:'native'}; }
            catch(error){if(!manual)throw error;pairing=manual;}
          }
          if(controller.signal.aborted)break;
          // 调低额度时等待已领取任务自然完成，调高时即使原额度已满也能继续领任务。
          if (active.size >= parallelLimit) {
            await new Promise(resolve=>{resumeCapacity=resolve;});
            resumeCapacity=undefined;
            continue;
          }
          // 首次握手和重连时请求立即回执。在线后仍使用长轮询，空闲时不忙等。
          pollingWith=pairing;
          let job,limit;
          try {
            const request = {parallel:true,limit:parallelLimit};
            if (!liveStatus.online) request.probe=true;
            if (request.probe && pairing.mode==='native' && pairing.recovery) request.recovery=pairing.recovery;
            ({job,limit}=await post('poll',request,pairing,controller.signal));
          } finally {
            pollingWith=undefined;
          }
          failures=0;
          refreshedNative=false;
          allowRecovery=false;
          delete pairing.recovery;
          if(firstInstall){
            firstInstall=false;
            await chrome.storage.local.remove('pendingNativeInstall').catch(()=>console.warn('未能清除首次安装标记'));
          }
          // 唤醒旧轮询得到的空回执只用于结束等待，不能作为新配对成功的证据。
          if(!refreshPairing && (!liveStatus.online || !job)){
            livePairing=pairing;
            try {
              await setStatus(true,'已连接 · 等待本机任务');
            } catch(error) {
              // 首次轮询可能已领到任务。显示状态写入失败不能吞掉该任务及其回执。
              if(!job)throw error;
              console.warn('暂时无法保存本机连接状态',error.message);
            }
          }
          if(!job || controller.signal.aborted)continue;
          // 旧中继不返回并发额度。重载回执发出后等待 Chrome 重建后台，不再接收新作业。
          if(!Number.isInteger(limit) || limit<1 || job.method==='reload'){
            await Promise.all(active);
            const result=await executeAndReply(job,runJob,pairing,controller.signal);
            if(job.method==='reload' && result?.reloadRequested)return;
            continue;
          }
          const task=executeAndReply(job,runJob,pairing,controller.signal)
            .catch(error=>{
              if(!controller.signal.aborted && error.code!=='STALE_REPLY')
                console.warn('浏览器操作回执未确认',error.code || error.name);
            })
            .finally(()=>{
              active.delete(task);
              resumeCapacity?.();
            });
          active.add(task);
        }
        catch(error){
          if(stoppingForReload)return;
          if(controller.signal.aborted || error.code==='INSTANCE_CONFLICT')throw error;
          if(error.code==='OWNER_GRACE' && pairing?.recovery && !waitedForOwner &&
             Number.isInteger(error.retryAfterMs) && error.retryAfterMs>0 && error.retryAfterMs<=30000){
            waitedForOwner=true;
            await setStatus(false,'正在确认原扩展已离线…','CONNECTING');
            await retryDelay(error.retryAfterMs,controller.signal);
            continue;
          }
          if(error.code==='STALE_REPLY')continue;
          if((error.code==='UNAUTHORIZED' || error.status===401) && pairing?.mode==='native' && !refreshedNative){
            refreshedNative=true;
            pairing=undefined;
            await setStatus(false,'正在更新本机配对信息…');
            continue;
          }
          const transient=['POLL_IN_PROGRESS','NETWORK_ERROR','NATIVE_UNAVAILABLE'].includes(error.code) || [502,503,504].includes(error.status);
          if(!transient || ++failures>=6)throw error;
          await setStatus(false,'等待重连 · '+error.message,error.code);
          await retryDelay(Math.min(4000,250*2**failures),controller.signal);
        }
      }
    } catch(error){
      if(controller.signal.aborted)return;
      if(error.code==='INSTANCE_CONFLICT'){
        controller.abort();
        await chrome.storage.local.remove('pendingNativeInstall').catch(()=>console.warn('未能清除首次安装标记'));
        await setStatus(false,'另一个扩展实例仍有绑定。请先关闭原扩展，再手动重连。',error.code);
      }else{
        await setStatus(false,'等待重连 · '+error.message,error.code);
      }
    } finally {
      await Promise.all(active);
    }
  })().catch(error=>console.warn('连接状态异常',error.message)).finally(()=>{
    activeRequest=undefined;
    livePairing=undefined;
    running=undefined;
  });
  return running;
}

export async function pair(token,runJob) {
  if(typeof token!=='string'||!token.trim())throw new Error('请输入本机配对码');
  await chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
  const {instanceId=crypto.randomUUID()}=await chrome.storage.local.get('instanceId');
  activeRequest?.abort();if(running)await running;
  await chrome.storage.local.set({instanceId,connectionPaused:false,pairing:{instance:instanceId,token:token.trim(),mode:'manual'}});
  await setStatus(false,'连接中…');
  connectBackground(runJob,{retryConflict:true});
}
export async function disconnect(){
  await chrome.storage.local.set({connectionPaused:true});
  activeRequest?.abort();
  await chrome.storage.local.remove('pairing');
  if(running)await running;
  await setStatus(false,'已断开');
}

export async function reconnect(runJob){
  await chrome.storage.local.set({connectionPaused:false});
  if(activeRequest?.signal.aborted && running)await running;
  refreshPairing=Boolean(running);
  resumeRetry?.();
  connectBackground(runJob,{retryConflict:true});
  await wakePoll();
}

export async function updateParallelLimit(value) {
  const next=parallelLimitOrDefault(value);
  if (next===parallelLimit) return;
  parallelLimit=next;
  resumeCapacity?.();
  // 旧轮询带有旧额度。结束空闲请求后，下一个领取请求会使用最新设置。
  await wakePoll();
}

async function wakePoll() {
  // 让中继结束空闲轮询。直接 abort 可能丢掉已经派发、尚未到达扩展的任务。
  if(pollingWith){
    try { await post('wake',{},pollingWith,activeRequest.signal); }
    catch(error){
      // 旧中继没有唤醒入口，原轮询结束后仍会按 refreshPairing 重连。
      if(![403,404].includes(error.status))throw error;
    }
  }
}
