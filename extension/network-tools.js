import {observe,retainNetworkRecord} from './network-observer.js';
import {siteFlags} from './access-policy.js';
export {borrowNetworkDebugger, endNetworkObservation} from './network-observer.js';
const error = (code, text) => Object.assign(new Error(text), {code});
const originOf = url => new URL(url).origin;
const hiddenKey = /password|passwd|secret|token|cookie|credential|authorization|session|csrf|api.?key|signature|email|phone|mobile|address|fullname|first.?name|last.?name|real.?name|user.?name|surname|passport|id.?card|identity|account|bank|credit|salary|birth|social.?security|medical|patient|emergency.?contact|tax.?id|private.?key|身份证|电话|手机|邮箱|地址|密码|姓名|银行卡/i;
const abstractValue = /(?:[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b1[3-9]\d{9}\b|\b\d{17}[0-9x]\b|\b\d{13,19}\b|\beyJ[\w-]+\.[\w-]+\.|\bBearer\s+|-----BEGIN .*KEY|\b[A-Za-z\d_-]{32,}\b)/i;
const scrubUrl = raw => {
  const parsed = new URL(raw);
  parsed.username = ''; parsed.password = ''; parsed.search = ''; parsed.hash = '';
  parsed.pathname = parsed.pathname.split('/').map(part => {
    let decoded;
    try { decoded = decodeURIComponent(part); } catch { return '[redacted]'; }
    return abstractValue.test(decoded) || hiddenKey.test(decoded) ? '[redacted]' : part;
  }).join('/');
  return parsed.href;
};

function clean(value, depth = 0) {
  if (depth > 12) return '[depth limit]';
  if (Array.isArray(value)) return value.slice(0, 1000).map(x => clean(x, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 500)
    .map(([key,item]) => [abstractValue.test(key) ? '[redacted key]' : key,
      hiddenKey.test(key) || key.toLowerCase() === 'name' ? '[redacted]' : clean(item, depth + 1)]));
  if (typeof value === 'string') {
    if (abstractValue.test(value)) return '[redacted]';
    if (/^https?:\/\//i.test(value)) {
      try { return scrubUrl(value); } catch { return '[redacted]'; }
    }
  }
  return value;
}

function printable(url, text, type, limit) {
  if (!/(?:^|[+/])json(?:;|$)/i.test(type)) return {body:null, bodyAvailable:false, reason:'ONLY_JSON_BODY'};
  let data;
  try { data = JSON.parse(text); } catch { return {body:null, bodyAvailable:false, reason:'INCOMPLETE_JSON'}; }
  const safe = JSON.stringify(clean(data));
  return {url:scrubUrl(url), body:safe.slice(0, limit), bodyAvailable:true, truncated:safe.length > limit};
}

function hrefFor(grant, input) {
  const url = new URL(input, grant.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== originOf(grant.url) || url.username || url.password)
    throw error('SITE_NOT_ALLOWED', 'Network reads require the authorized origin');
  url.hash = '';
  return url.href;
}

function checkOptions(init = {}) {
  if (Object.keys(init).some(k => !['method','headers','body'].includes(k))) throw error('UNSUPPORTED_INIT','Unexpected request option');
  const method = (init.method || 'GET').toUpperCase();
  if (!['GET','HEAD','POST'].includes(method)) throw error('UNSUPPORTED_METHOD','Expected GET, HEAD or POST');
  const headers = {};
  for (const [name,value] of Object.entries(init.headers || {})) {
    const normalized=name.toLowerCase();
    if (!['accept','accept-language',...(method==='POST'?['content-type']:[])].includes(normalized) || typeof value !== 'string' || /[\r\n]/.test(value))
      throw error('UNSUPPORTED_HEADER','Unexpected request header');
    headers[normalized] = value;
  }
  if(method==='POST'){
    if(typeof init.body!=='string' || init.body.length>64000)throw error('INVALID_BODY','POST requires an explicitly encoded body up to 64k characters');
    const type=headers['content-type']?.split(';')[0].trim().toLowerCase();
    if(type==='application/json')JSON.parse(init.body);
    else if(type!=='application/x-www-form-urlencoded')throw error('INVALID_BODY','Choose JSON or application/x-www-form-urlencoded');
    return {method,headers,body:init.body};
  }
  if(Object.hasOwn(init,'body'))throw error('INVALID_BODY','GET and HEAD have no request body');
  return {method,headers};
}

// 同一实现分别在已授权网页隔离上下文或扩展上下文运行。一次调用只发一个请求。
async function fetchJson(url,options,documentUrl,fromExtension) {
  if(new URL(url).origin!==new URL(documentUrl).origin || (!fromExtension && location.href!==documentUrl))
    throw new Error('Origin or document changed');
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),12000);
  try {
    const response=await fetch(url,{...options,redirect:'error',credentials:fromExtension?'include':'same-origin',signal:controller.signal});
    if(new URL(response.url).origin!==new URL(documentUrl).origin)throw new Error('Origin changed');
    const type=response.headers.get('content-type')||'';
    const base={status:response.status,ok:response.ok,type};
    if(options.method==='HEAD'||!response.body)return {...base,text:''};
    if(!/(?:^|[+/])json(?:;|$)/i.test(type)){controller.abort();return base;}
    const reader=response.body.getReader(),decoder=new TextDecoder();
    let text='',size=0;
    for(;;){
      const {value,done}=await reader.read();if(done)break;
      size+=value.length;
      if(size>1024*1024){controller.abort();return {...base,overLimit:true};}
      text+=decoder.decode(value,{stream:true});
    }
    return {...base,text:text+decoder.decode()};
  } finally {clearTimeout(timer);}
}

// 此函数由 Chrome 复制到已授权 documentId 的隔离环境中。下载流只在该文档和会话内有效。
async function inDocument(action, p) {
  if (location.href !== p.documentUrl) throw new Error('Authorized document changed');
  const transfers = globalThis.__pbsNetworkStreams ??= new Map();
  for (const [id,item] of transfers) if (Date.now() - item.seen > 30000) {
    transfers.delete(id);
    item.controller.abort();
  }
  if (action === 'read' || action === 'abort') {
    const transfer = transfers.get(p.id);
    if (!transfer || transfer.owner !== p.owner) throw new Error('Download stream expired');
    transfer.seen = Date.now();
    clearTimeout(transfer.idle);
    if (action === 'abort') { transfers.delete(p.id); transfer.controller.abort(); return {aborted:true}; }
    transfer.idle=setTimeout(()=>{transfer.controller.abort();transfers.delete(p.id);},30000);
    const limit = 192 * 1024;
    let bytes = '';
    const timer = setTimeout(() => transfer.controller.abort(), 10000);
    try {
      while (bytes.length < limit) {
        if (!transfer.remainder?.length) {
          // 只合并已经缓冲的分块。若下一个 read 仍在等待网络，保留同一个 Promise 给下一轮。
          transfer.next ??= transfer.reader.read();
          const block = bytes.length ? await Promise.race([transfer.next,null]) : await transfer.next;
          if (!block) break;
          transfer.next = null;
          if (block.done) break;
          transfer.remainder = block.value;
        }
        const chunk = transfer.remainder.subarray(0,limit - bytes.length);
        transfer.remainder = transfer.remainder.subarray(chunk.length);
        for (let offset = 0; offset < chunk.length; offset += 8192) {
          bytes += String.fromCharCode(...chunk.subarray(offset, offset+8192));
        }
      }
    } finally { clearTimeout(timer); }
    if (!bytes.length) { clearTimeout(transfer.idle); transfers.delete(p.id); return {done:true}; }
    return {done:false, data:btoa(bytes), length:bytes.length};
  }
  if (action === 'resources') return performance.getEntriesByType('resource')
    .filter(item => { try { return (new URL(item.name)).origin === location.origin; } catch { return false; } })
    .slice(-200).map(item => ({url:item.name, kind:item.initiatorType, duration:item.duration, bytes:item.encodedBodySize}));
  if (action === 'revokeBlob') { URL.revokeObjectURL(p.url); return true; }
  const url = new URL(p.url);
  if (url.origin !== location.origin || url.username || url.password) throw new Error('Origin mismatch');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(url.href, { ...p.options, redirect:'error',credentials:'same-origin',signal:controller.signal });
    if (new URL(response.url).origin !== location.origin) throw new Error('Origin changed');
    const type = response.headers.get('content-type') || '';
    if (action === 'stream' || action === 'blob') {
      if (!response.ok || !response.body) throw new Error('Download returned HTTP ' + response.status);
      if (action === 'stream') {
        const id = crypto.randomUUID();
        const idle=setTimeout(()=>{controller.abort();transfers.delete(id);},30000);
        transfers.set(id,{owner:p.owner,reader:response.body.getReader(),controller,idle,seen:Date.now()});
        return {id};
      }
      const chunks=[], reader=response.body.getReader(); let size = 0;
      for (;;) {
        const part=await reader.read(); if(part.done) break;
        size += part.value.length;
        if(size > 32*1024*1024) {controller.abort();throw new Error('For files over 32 MiB specify an absolute savePath');}
        chunks.push(part.value);
      }
      const blob = new Blob(chunks,{type});
      const blobUrl=URL.createObjectURL(blob);
      setTimeout(()=>URL.revokeObjectURL(blobUrl),120000);
      return {url:blobUrl,size};
    }
    throw new Error('Unknown download operation');
  } finally {clearTimeout(timer);}
}

const savedDownloads = new Map();
const observations = new Map();
let cacheEventsReady=false;
function discardCache(test) {
  for(const [key,entry] of observations)if(test(entry)){
    entry.records.length=0;
    observations.delete(key);
  }
}
function cacheFor(grant, owner) {
  if(!cacheEventsReady){
    // 观察器会在时限到达时自行断开；其已经脱敏的历史也必须响应后续的撤销。
    chrome.storage.onChanged.addListener((changes,area)=>{
      if(area==='session' && changes.connection && !changes.connection.newValue?.online || area==='local' && changes.pairing)
        discardCache(()=>true);
      if(area==='session' && changes.grants)discardCache(entry=>{
        const current=changes.grants.newValue?.[entry.tabId];
        return current?.owner!==entry.owner || current.documentId!==entry.documentId || current.binding!==entry.binding;
      });
      if(area==='session')discardCache(entry=>changes['skipSite:'+entry.tabId]?.newValue);
      if(area==='local')discardCache(entry=>{
        const change=changes['siteAccess:'+entry.origin];
        return change && !siteFlags(change.newValue)?.network;
      });
    });
    chrome.permissions.onRemoved.addListener(()=>discardCache(()=>true));
    chrome.tabs.onRemoved.addListener(tabId=>discardCache(entry=>entry.tabId===tabId));
    chrome.tabs.onUpdated.addListener((tabId,change)=>{
      if(change.status==='loading'||change.url!==undefined)discardCache(entry=>entry.tabId===tabId);
    });
    cacheEventsReady=true;
  }
  for (const [id, state] of observations) if (Date.now() - state.seen > 120000) observations.delete(id);
  const key = JSON.stringify([grant.tabId,grant.documentId,grant.binding,owner]);
  if (!observations.has(key)) observations.set(key,{tabId:grant.tabId,documentId:grant.documentId,binding:grant.binding,
    owner,origin:new URL(grant.url).origin,seen:Date.now(),records:[]});
  const state=observations.get(key);state.seen=Date.now();
  return state.records;
}

export async function handleNetworkTool(job, grant, flags, inject) {
  const p = job.params, owner = job.sessionId;
  const run = (action, data = {}) => inject(grant, inDocument, action, {...data, owner,documentUrl:grant.url});
  const maxBody = Math.min(256000,Math.max(1,Number(p.maxBody) || 120000));
  if (job.method === 'network') {
    if (p.reload) throw error('DOCUMENT_REGRANT_REQUIRED','Reload changes the authorized document. Reload explicitly and reselect the page.');
    const resources = (await run('resources')).map(item => ({...item,url:scrubUrl(item.url)}))
      .filter(item => !p.match || item.url.includes(p.match));
    if(!flags?.network && p.body!==undefined)
      throw error('PERMISSION_DENIED','Enable network observation for this site to read response history');
    const records = flags?.network ? cacheFor(grant,owner) : [];
    const canObserve=!!flags?.network && await chrome.permissions.contains({permissions:['debugger']});
    const observation=canObserve ? await observe(grant,owner,inject,records,maxBody,{scrubUrl,printable}) : {active:false};
    if (p.body !== undefined) {
      if (typeof p.body !== 'string' || !p.body || !Number.isInteger(p.index ?? 0) || (p.index ?? 0) < 0)
        throw error('INVALID_PARAMS','Specify a URL fragment and a nonnegative index');
      const row = records.filter(x => x.url.includes(p.body)).at(-1-(p.index ?? 0));
      if (!row) throw error('BODY_UNAVAILABLE','No response observed for this document and session');
      return {...row};
    }
    return {observation,resources, requests:records.filter(x => !p.match || x.url.includes(p.match)).map(({body,...meta})=>meta)};
  }
  if (!flags) throw error('PERMISSION_DENIED','Site access is unavailable');
  if (job.method === 'fetch') {
    if (p.binary || (p.via && !['page','extension'].includes(p.via)) || p.pages) throw error('UNSUPPORTED_MODE','File and paging operations require the local dispatcher');
    const url = hrefFor(grant,p.url), options = checkOptions(p.init);
    if(options.method==='POST' && (!flags.post || !await chrome.permissions.contains({permissions:['userScripts']})))
      throw error('PERMISSION_DENIED','Enable POST requests for this site');
    // 请求期间若撤销授权，监听器会移除整个缓存；迟到的响应不能重新建立历史。
    const records = flags.network ? cacheFor(grant,owner) : null;
    let result;
    if(p.via==='extension'){
      const origin=new URL(url);
      if(!await chrome.permissions.contains({origins:[origin.protocol+'//'+origin.hostname+'/*']}))
        throw error('PERMISSION_DENIED','Missing host permission');
      if(await inject(grant,()=>location.href)!==grant.url)throw error('TARGET_CHANGED','Document changed');
    }
    try {
      if(p.via==='extension'){
        result=await fetchJson(url,options,grant.url,true);
        if(await inject(grant,()=>location.href)!==grant.url)throw error('TARGET_CHANGED','Document changed during request');
      } else result=await inject(grant,fetchJson,url,options,grant.url,false);
      if(!result || !Number.isInteger(result.status))throw error('FETCH_FAILED','No HTTP response received');
    } catch(cause) {
      if(options.method==='POST')throw error('OUTCOME_UNKNOWN','POST was attempted once. The server outcome could not be confirmed.');
      throw cause;
    }
    const safe = result.overLimit ? {body:null,bodyAvailable:false,reason:'JSON_OVER_1_MIB'} : printable(url,result.text,result.type,maxBody);
    const row = {url:scrubUrl(url),via:p.via??'page',method:options.method,status:result.status,ok:result.ok,source:'explicit-fetch',...safe};
    if(records)retainNetworkRecord(records,row);
    if (p.cursorPath && result.text) {
      const keys = p.cursorPath.split('.');
      if (keys.some(k=> !/^[a-z0-9_-]+$/i.test(k) || ['__proto__','constructor','prototype'].includes(k) || hiddenKey.test(k))) throw error('INVALID_PARAMS','Invalid cursor field');
      let value=JSON.parse(result.text);
      for (const key of keys) value=value && Object.hasOwn(value,key) ? value[key] : null;
      if (['string','number'].includes(typeof value) && String(value).length<=160 && !abstractValue.test(String(value))) return {...row,nextCursor:value};
    }
    return row;
  }
  if (!flags.downloads || !await chrome.permissions.contains({permissions:['downloads']})) throw error('PERMISSION_DENIED','Grant downloads for this origin');
  if (p.action === 'read' || p.action === 'abort') return run(p.action,{id:p.id});
  if (p.action === 'status') {
    const info=savedDownloads.get(p.id);
    if(!info || info.owner!==owner || info.doc!==grant.documentId) throw error('DOWNLOAD_UNKNOWN','Download is not owned by this session');
    const [item]=await chrome.downloads.search({id:p.id});
    if(!item || item.url!==info.blobUrl || (item.finalUrl && item.finalUrl!==info.blobUrl)) throw error('DOWNLOAD_UNKNOWN','Download identity changed');
    if(item.state==='in_progress')return {done:false,id:p.id};
    savedDownloads.delete(p.id);
    await run('revokeBlob',{url:info.blobUrl});
    if(item.state!=='complete' || !item.exists || item.bytesReceived!==info.size) throw error('DOWNLOAD_INCOMPLETE','Browser did not verify a complete local file');
    return {done:true,saved:true,downloadId:p.id,savePath:item.filename,bytes:item.bytesReceived};
  }
  const url=hrefFor(grant,p.url);
  if(p.action==='stream')return run('stream',{url,options:{method:'GET'}});
  const blob=await run('blob',{url,options:{method:'GET'}});
  let filename;
  try { filename=decodeURIComponent(new URL(url).pathname.split('/').pop() || 'download'); } catch { filename='download'; }
  filename=filename.replace(/[^\p{L}\p{N}._-]/gu,'_').slice(0,100).replace(/^[. ]+|[. ]+$/g,'') || 'download';
  try {
    const id=await chrome.downloads.download({url:blob.url,filename,conflictAction:'uniquify',saveAs:false});
    savedDownloads.set(id,{owner,doc:grant.documentId,blobUrl:blob.url,size:blob.size});
    return {id,started:true};
  } catch(error) {await run('revokeBlob',{url:blob.url});throw error;}
}
