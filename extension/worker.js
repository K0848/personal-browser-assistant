import {connectBackground,pair,disconnect,reconnect,observeConnection,updateParallelLimit,checkLink,trackPageOperation} from './connection.js';
import {observeIdle} from './network-idle.js';
import {showIndicator,showPageMarks} from './indicator.js';
import {groupControlledTab} from './controlled-groups.js';
import {listAccessibleTabs,bindSiteDocument,readTopDocument,matchesSiteDocument,navigationFailure,tabWasClosed} from './site-tabs.js';
import {runPageJob} from "./frames.js";
import {handleExtra} from "./browser-extra.js";
import {parseSiteUrl, siteAccess, siteFlags} from "./access-policy.js";
import {fillSelectedEmailCode} from './email-fill.js';
import {assistanceOnPage} from './assistance.js';
import {assistBudgetMs} from './assist-policy.js';

const popup = chrome.runtime.getURL("popup.html");
const consolePage = chrome.runtime.getURL("options.html");
// 会话控制操作顺序，标签队列保护实际文档。共享授权表只在短事务内读改写。
const queues = new Map();
function enqueue(key,operation) {
  const previous = queues.get(key) || Promise.resolve();
  const result = previous.then(operation);
  function complete() {
    if (queues.get(key) === tail) queues.delete(key);
  }
  const tail = result.then(complete,complete);
  queues.set(key,tail);
  return result;
}
function runOrdered(operation) {
  return enqueue('grants',operation);
}
const opening = new Set();
function reject(code, message) { throw Object.assign(new Error(message), {code}); }
async function readGrants() { return (await chrome.storage.session.get("grants")).grants || {}; }
async function save(grants) {
  // 只在会话持有网页期间保留编号。释放其他会话不会让仍在使用的页面换色。
  const pages = Object.values(grants);
  const numbers = new Map(pages.filter(p => p.owner && p.sessionNumber).map(p => [p.owner,p.sessionNumber]));
  const used = new Set(numbers.values());
  let next = 1;
  for (const page of pages) {
    if (!page.owner) { delete page.sessionNumber; continue; }
    if (!numbers.has(page.owner)) {
      while (used.has(next)) next++;
      numbers.set(page.owner,next);
      used.add(next);
    }
    page.sessionNumber = numbers.get(page.owner);
  }
  await chrome.storage.session.set({grants});
}
// 同一会话可以持有多个页面；最近一次成功选页单独标记，切换浏览器前台不改变它。
function markSelected(grants,grant) {
  for (const page of Object.values(grants)) {
    if (page.owner === grant.owner) page.selected = page.tabId === grant.tabId;
  }
}
async function badge(tabId, grant) {
  const key='help:'+tabId;
  const help=(await chrome.storage.session.get(key))[key];
  const pending=grant?.owner && help?.binding===grant.binding;
  await chrome.action.setBadgeText({tabId,text:pending?'求助':grant?(grant.owner?'使用':'已授'):null});
  await showIndicator(tabId,grant).catch(e=>console.warn('显示状态失败',e.message));
}
async function updateHelp(tabId, grant, kind, requestId) {
  const key='help:'+tabId;
  if(kind) await chrome.storage.session.set({[key]:{binding:grant.binding,kind,requestId}});
  else await chrome.storage.session.remove(key);
  const state=await chrome.storage.session.get(null);
  const count=Object.values(state.grants||{}).filter(g=>g.owner && state['help:'+g.tabId]?.binding===g.binding).length;
  await chrome.action.setBadgeText({text:count?'!':''});
  if(grant?.owner)await chrome.action.setBadgeText({tabId,text:kind?'求助':'使用'});
}

// 求助只跟随已认领的文档。关闭、导航、移交和暂停时撤销原卡片，旧文档消息不能污染新会话。
function syncHelp(old={},next={}) {
  for(const id of new Set([...Object.keys(old),...Object.keys(next)])){
    const a=old[id],b=next[id];
    if ((!a?.owner && !b?.owner) || (a?.owner===b?.owner && a?.binding===b?.binding && a?.documentId===b?.documentId))continue;
    const tabId=Number(id);
    eventTask(async()=>{
      const live=(await readGrants())[id];
      if(live?.binding!==b?.binding || live?.owner!==b?.owner || live?.documentId!==b?.documentId)return;
      if(a?.owner) {
        await updateHelp(tabId,null,null);
        await chrome.scripting.executeScript({target:{tabId,documentIds:[a.documentId]},
          func:binding=>{const monitor=globalThis.__pbsAssistance;if(monitor?.binding===binding)monitor.dispose();},
          args:[a.binding]}).catch(error=>{
            // 关闭或导航后原文档已销毁，仅对仍在的文档记录清理失败。
            if(!tabWasClosed(error) && !/No (frame|document)|Frame .*removed/i.test(error.message))console.warn('清理协助卡片失败');
          });
      }
      if(live?.owner)await chrome.scripting.executeScript({target:{tabId,documentIds:[live.documentId]},
        func:assistanceOnPage,args:[live.binding,live.url,null,assistBudgetMs]});
    },tabId);
  }
}

async function receiveHelp(message,sender) {
  const tabId=sender.tab?.id;
  if(sender.id!==chrome.runtime.id || sender.frameId!==0 || !Number.isInteger(tabId))return false;
  return runOrdered(async()=>{
    const grant=(await readGrants())[tabId];
    if(!grant?.owner || grant.binding!==message.binding || grant.url!==sender.url ||
       grant.documentId!==sender.documentId || !matchesSiteDocument(await readTopDocument(tabId),grant))return false;
    if(message.type==='assistCheck'){
      const state=await chrome.storage.session.get(['skipSite:'+tabId,'help:'+tabId]);
      if(state['skipSite:'+tabId] || state['help:'+tabId]?.binding!==grant.binding)return false;
      if(grant.siteGranted)return Boolean(await siteAccess(grant.url));
      const key='siteAccess:'+new URL(grant.url).origin;
      return !(await chrome.storage.local.get(key))[key]?.blocked;
    }
    if(![null,'ask','login','register','password','reply','handling','paused'].includes(message.kind))return false;
    if(message.kind && !/^[a-f0-9-]{36}$/.test(message.requestId))return false;
    await updateHelp(tabId,grant,message.kind,message.requestId);
    return true;
  });
}
async function groupClaim(page,isNew=false) {
  try { await groupControlledTab(page,isNew); }
  catch (error) {
    // 标签可能在分组前被关闭或拖动。分组失败不影响已经核验的认领，也不重试移动。
    if (!tabWasClosed(error)) console.warn('受控页分组失败',error.message);
  }
}
async function revoke(tabId, tabClosed = false) {
  const grants = await readGrants();
  if (tabClosed) {
    await chrome.storage.session.remove("skipSite:"+tabId);
    const {created = {}} = await chrome.storage.session.get("created");
    if (Object.hasOwn(created, tabId)) {
      delete created[tabId];
      await chrome.storage.session.set({created});
    }
  }
  if (!Object.hasOwn(grants, tabId)) return;
  delete grants[tabId];
  await save(grants);
  if (!tabClosed) await badge(tabId, null);
}
function eventTask(operation, tabId) {
  const work = tabId == null ? runOrdered(operation) : enqueue('tab:'+tabId,()=>runOrdered(operation));
  work.catch(e => console.warn("更新网页授权失败", e.message));
}
chrome.tabs.onRemoved.addListener(tabId => eventTask(() => revoke(tabId, true),tabId));
chrome.tabs.onReplaced.addListener((_, oldId) => eventTask(() => revoke(oldId, true),oldId));
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='session' && changes.grants)syncHelp(changes.grants.oldValue,changes.grants.newValue);
  if (area==='local' && changes.groupTabs?.newValue===true) {
    eventTask(async()=>{
      for (const page of Object.values(await readGrants())) {
        if (page.owner) await groupClaim(page);
      }
    });
  }
  if (area==='local' && changes.showMarks) {
    // 由后台响应已落库的开关，弹窗关闭后也能更新各页，切换标记不会重排标签组。
    eventTask(async()=>{
      const pages=Object.values(await readGrants()).filter(page=>page.owner);
      const enabled=changes.showMarks.newValue!==false;
      await Promise.all(pages.map(page=>showPageMarks(page.tabId,page,enabled)));
    });
  }
  if (area==='local' && changes.parallelLimit) {
    updateParallelLimit(changes.parallelLimit.newValue)
      .catch(error=>console.warn('并发设置将在下一次轮询时生效',error.message));
  }
  if(area!=='local' || !Object.keys(changes).some(k=>k==='allSites'||k.startsWith('siteAccess:')))return;
  eventTask(async()=>{
    const grants=Object.values(await readGrants());
    if(!grants.length)return;
    const settings=await chrome.storage.local.get(['allSites',...new Set(grants.map(g=>'siteAccess:'+new URL(g.url).origin))]);
    for(const g of grants){
      const key='siteAccess:'+new URL(g.url).origin;
      if(!changes.allSites && !changes[key])continue;
      if(settings[key]?.blocked || (g.siteGranted && !siteFlags(settings[key],settings.allSites)))await revoke(g.tabId);
    }
  });
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading" || change.url !== undefined) eventTask(async () => {
    const grant=(await readGrants())[tabId];
    if(!grant)return;
    // 后台新页加载中的通知可能排在绑定完成之后。只保留可证明属于当前文档的绑定。
    if(grant.siteGranted){
      if(matchesSiteDocument(await readTopDocument(tabId),grant))return;
    }
    await revoke(tabId);
  },tabId);
});

async function grantTab(tabId, expectedUrl) {
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  const url=parseSiteUrl(expectedUrl);
  if (!tab || tab.id !== tabId || !url || tab.url !== expectedUrl ||
      tab.pendingUrl || tab.status !== "complete") reject("TAB_CHANGED", "请在目标网页加载完成后重新打开弹窗。");
  const key='siteAccess:'+url.origin;
  if ((await chrome.storage.local.get(key))[key]?.blocked) reject('PERMISSION_DENIED','此网站已停用');
  const [entry] = await chrome.scripting.executeScript({target: {tabId}, func: () => ({url: location.href, title: document.title})});
  if (!entry?.documentId || entry.result?.url !== expectedUrl) reject("TAB_CHANGED", "授权期间网页发生变化。");
  const grants = await readGrants();
  await chrome.storage.session.remove("skipSite:"+tabId);
  if (grants[tabId]?.documentId === entry.documentId) return;
  const {created = {}} = await chrome.storage.session.get("created");
  const createdBy = created[tabId]?.owner ?? null;
  grants[tabId] = {tabId, documentId: entry.documentId, url: expectedUrl, title: entry.result.title, owner: null, createdBy,
    siteGranted:Boolean(await siteAccess(expectedUrl))};
  await save(grants);
  await badge(tabId, grants[tabId]);
}
async function checkTab(grant, expectedUrl) {
  if (!grant) reject("NOT_AUTHORIZED", "标签页未授权或授权已失效。");
  if (typeof expectedUrl !== "string" || expectedUrl !== grant.url) reject("URL_MISMATCH", "预期地址与已授权网页不符。");
  let tab;
  try { tab = await chrome.tabs.get(grant.tabId); }
  catch { reject("NOT_AUTHORIZED", "标签页已关闭。"); }
  if (tab.status !== "complete" || tab.pendingUrl || tab.url !== expectedUrl) reject("TAB_CHANGED", "网页已打开其他地址或正在导航。");
}
function clearNavigationGrant(previous, tabClosed = false) {
  if (!previous) return;
  return runOrdered(async()=>{
    const {tabId} = previous;
    const grants = await readGrants();
    if (grants[tabId]?.binding !== previous.binding || grants[tabId]?.owner !== previous.owner) return;
    delete grants[tabId];
    await save(grants);
    if (!tabClosed) {
      await chrome.action.setBadgeText({tabId,text:''}).catch(error => {
        if (!tabWasClosed(error)) console.warn('清除导航标签状态失败',error.message);
      });
    }
  });
}
async function finishNavigation(job, result, options) {
  const {tabId} = result;
  const {requestedUrl} = options;
  let binding = options.previous;
  async function failed(receipt) {
    await clearNavigationGrant(binding,receipt.navigationStatus === 'target_closed');
    return {...result,...receipt};
  }

  try {
    const {grant,...receipt} = await bindSiteDocument(tabId,requestedUrl,{...options,timeout:10000});
    if (!grant) return failed(receipt);
    await runOrdered(async()=>{
      // 页面加载期间其他标签可能已认领或释放；只合并当前页，暂停、撤销和新绑定优先。
      const pause = 'skipSite:'+tabId;
      const {grants={},[pause]:paused} = await chrome.storage.session.get(['grants',pause]);
      const live = grants[tabId];
      if (paused || (binding ? live?.binding !== binding.binding || live?.owner !== binding.owner : Boolean(live)))
        reject('TAB_CHANGED','导航期间页面认领已更改。');
      if (live) {
        grant.sessionNumber = live.sessionNumber;
        grant.selected = live.selected === true;
      }
      grants[tabId] = grant;
      await save(grants);
      binding = grant;
    });
    let snapshot, operationError;
    try {
      if (job.method === 'navigate') snapshot = await runPageJob({...job,method:'snapshot',params:{}},grant,grant.url);
      await badge(tabId,grant);
    } catch (error) { operationError = error; }

    // 快照和状态回执都必须对应这一份主文档。被后续导航替换时，移除本次绑定及尚未返回的快照。
    const state = await readTopDocument(tabId);
    if (!state) return failed(navigationFailure('target_closed',state,requestedUrl));
    if (!matchesSiteDocument(state,grant)) return failed(navigationFailure('target_changed',state,requestedUrl));
    if (!await siteAccess(state.url)) return failed(navigationFailure('authorization_required',state,requestedUrl));
    if (operationError) throw operationError;
    await runOrdered(async()=>{
      const grants=await readGrants();
      if(grants[tabId]?.binding !== grant.binding || grants[tabId]?.owner !== job.sessionId)
        reject('NOT_OWNER','核验期间页面已交还。');
      if(job.method === 'tabs') {
        markSelected(grants,grant);
        await save(grants);
        await groupClaim(grant,opening.has(tabId));
      }
    });
    return {...result,...snapshot,url:grant.url,ownershipVerified:true};
  } catch (error) {
    await clearNavigationGrant(binding);
    throw error;
  }
}
async function handleJob(job) {
  const {sessionId, method, params = {}} = job;
  // 仅供当前 MCP 连接查询，不枚举其他页面，不传递回复原文或网站内容。
  if(method==='tabs' && params.action==='assistState'){
    const grants=await readGrants();
    const own=Object.values(grants).filter(g=>g.owner===sessionId);
    const data=await chrome.storage.session.get(own.map(g=>'help:'+g.tabId));
    return {pages:own.map(g=>{
      const h=data['help:'+g.tabId];
      return {tabId:g.tabId,binding:g.binding,...(h?.binding===g.binding && h?.requestId ?
        {kind:h.kind,requestId:h.requestId}:{})};
    })};
  }
  if (typeof sessionId !== "string" || !sessionId || !params || typeof params !== "object") reject("INVALID_PARAMS", "会话或参数无效。");
  if (method === "tabs" && params.action === "list") {
    const session = await chrome.storage.session.get(null);
    const tabs=await listAccessibleTabs(session.grants || {},session,sessionId);
    for(const tab of tabs){
      const grant=session.grants?.[tab.tabId],help=session['help:'+tab.tabId];
      if(help && grant?.owner===sessionId && grant.binding===help.binding)tab.assistance=help.kind;
    }
    return {tabs};
  }
  if (method === "tabs" && params.action === "new") {
    let url;
    try { url = new URL(params.url); } catch { reject("INVALID_PARAMS", "无效的网址。"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) reject("INVALID_PARAMS", "需要普通 HTTP(S) 网址。");
    // Chrome 分配 ID 后立即预留新页，慢加载在该标签自己的队列里完成。
    const create = () => runOrdered(async()=>{
      checkDeadline(job);
      const createdTab = await chrome.tabs.create({url:url.href,active:params.focus===true});
      const {created = {}} = await chrome.storage.session.get('created');
      created[createdTab.id] = {url:url.href,owner:sessionId};
      await chrome.storage.session.set({created});
      opening.add(createdTab.id);
      return createdTab;
    });
    const tab = params.focus ? await enqueue('focus',create) : await create();
    try {
      return await enqueue('tab:'+tab.id,()=>finishNavigation(job,{tabId:tab.id},{requestedUrl:url.href,
        owner:sessionId,createdBy:sessionId,label:String(params.label||'').slice(0,80)}));
    } finally { opening.delete(tab.id); }
  }
  const requestedTab = job.tabId ?? params.tabId;
  const session = await chrome.storage.session.get(requestedTab ? ['grants','skipSite:'+requestedTab,'help:'+requestedTab] : ['grants']);
  const grants = session.grants || {};
  if (method === "tabs" && params.action === "release") {
    const owned = Object.values(grants).filter(g => g.owner === sessionId);
    for (const grant of owned) {
      grant.owner = null;
      delete grant.selected;
      delete grant.label;
      delete grant.intent;
    }
    if (owned.length) {
      await save(grants);
      await Promise.all(owned.map(grant => badge(grant.tabId, grant)));
    }
    return {released: owned.length};
  }
  if(method==='reload') { setTimeout(()=>chrome.runtime.reload(),800); return {reloadRequested:true}; }
  if(method==='status' && !job.tabId && !Object.values(grants).some(g=>g.owner===sessionId)){
    await chrome.action.setTitle({title:String(params.text||'PBS').slice(0,80)});
    return {text:params.text};
  }
  // 会话可能持有多页。当前页关闭后，隐式写入不能落到持有列表的第一项。
  const tabId = requestedTab ?? Object.values(grants).find(g=>g.owner===sessionId && g.selected)?.tabId;
  if (!Number.isInteger(tabId) || (params.tabId != null && params.tabId !== tabId)) reject("INVALID_PARAMS", "需要一致的 tabId。");
  let grant = grants[tabId];
  const pauseKey='skipSite:'+tabId;
  const tabSession=requestedTab ? session : await chrome.storage.session.get(pauseKey);
  if (tabSession[pauseKey]) reject('NOT_AUTHORIZED','此标签页已暂停');
  const selecting = method === 'tabs' && params.action === 'select';
  if (selecting && opening.has(tabId)) reject('TAB_OCCUPIED','新网页正在由创建会话绑定。');
  if (!grant && selecting) {
    const {created} = await chrome.storage.session.get('created');
    // 重定向后，明确重新选择真实地址可以认领该文档；标签本身的创建者仍取自创建记录。
    if(params.expectedUrl)({grant} = await bindSiteDocument(tabId,params.expectedUrl,{createdBy:created?.[tabId]?.owner ?? null}));
  }
  const expectedUrl = selecting ? params.expectedUrl : (params.expectedUrl ?? grant?.url);
  if (method !== 'navigate' || !grant || expectedUrl !== grant.url) await checkTab(grant, expectedUrl);
  const key='siteAccess:'+new URL(grant.url).origin;
  const access = grant.siteGranted ? await siteAccess(grant.url) : undefined;
  if (grant.siteGranted ? !access : (await chrome.storage.local.get(key))[key]?.blocked)
    reject("PERMISSION_DENIED","此网站的访问已停用");
  if (grant.owner && grant.owner !== sessionId) reject("TAB_OCCUPIED", "该网页正由其他会话使用。");
  checkDeadline(job);
  function updateGrant(next,select) {
    return runOrdered(async()=>{
      checkDeadline(job);
      const state=await chrome.storage.session.get(['grants',pauseKey]);
      const latest=state.grants || {};
      const old=grants[tabId], live=latest[tabId];
      if (state[pauseKey] || opening.has(tabId) || live?.documentId!==old?.documentId ||
          live?.owner!==old?.owner || live?.binding!==old?.binding)
        reject('TAB_CHANGED','页面或认领在操作期间发生变化。');
      latest[tabId]=next;
      if(select)markSelected(latest,next);
      await save(latest);
    });
  }
  if (selecting) {
    // 只有原授权的主文档仍存在时才能认领；同 URL 重新加载会创建新的 documentId。
    const [probe] = await chrome.scripting.executeScript({target: {tabId, documentIds: [grant.documentId]}, func: () => location.href});
    if (probe?.result !== params.expectedUrl) reject("TAB_CHANGED", "核对网页文档失败。");
    const label = params.label ? String(params.label).slice(0,80) : grant.label;
    const newClaim = grant.owner !== sessionId || !grant.binding;
    const changed = newClaim || !grant.selected || label !== grant.label;
    if (changed) {
      const binding=grant.owner===sessionId && grant.binding ? grant.binding : crypto.randomUUID();
      grant={...grant,owner:sessionId,binding,label};
      await updateGrant(grant,true);
    }
    if(params.focus===true){await chrome.tabs.update(tabId,{active:true});const t=await chrome.tabs.get(tabId);await chrome.windows.update(t.windowId,{focused:true});}
    if (changed) await badge(tabId, grant);
    if (newClaim) await runOrdered(()=>groupClaim(grant));
    return {tabId, ownershipVerified: true};
  }
  if (grant.owner !== sessionId) reject("NOT_OWNER", "请先在当前会话认领该网页。");
  if(method==='tabs' && params.action==='releaseTab'){
    if(params.tabId!==tabId || !params.expectedUrl || params.expectedUrl!==grant.url)
      reject('INVALID_PARAMS','释放单页需要明确的标签编号和当前网址。');
    // 只解除会话绑定，保留原文档授权与创建者。接手的会话重新生成 binding。
    const next={...grant,owner:null};
    for(const key of ['selected','label','intent','binding']) delete next[key];
    await updateGrant(next,false);
    await badge(tabId,next);
    return {tabId,released:true};
  }
  if(method==='tabs' && params.action==='assistDelivery'){
    const help=session['help:'+tabId];
    if(!help || help.kind!=='reply' || help.binding!==grant.binding || params.binding!==grant.binding ||
       help.requestId!==params.requestId)return {current:false};
    const [entry]=await chrome.scripting.executeScript({
      target:{tabId,documentIds:[grant.documentId]},
      func:(binding,id,stage)=>{
        const m=globalThis.__pbsAssistance;
        return m?.binding===binding && m.delivery(id,stage);
      },args:[grant.binding,params.requestId,params.stage]
    });
    return {current:entry?.result===true};
  }
  if(method==='status'){
    grant={...grant,intent:String(params.text||'PBS').slice(0,80)};
    await updateGrant(grant,false);
    await badge(tabId,grant);
    return {tabId,text:grant.intent};
  }
  const help=session['help:'+tabId];
  const waiting=help?.kind==='reply' && help.binding===grant.binding;
  const paused=help?.kind==='paused' && help.binding===grant.binding;
  const finishing=method==='ask' && ['poll','close'].includes(params.action);
  // 仅在取到原文档的新快照后解除暂停。重新选页、收起卡片都不能代替这一步。
  if(paused && !finishing && !['snapshot','read_text','query','screenshot'].includes(method))
    reject('TASK_PAUSED','任务已暂停。收到用户继续指令后，先对原标签调用 snapshot 核对当前页面。');
  // 用户可能已要求改走另一条路径。禁止旧指令继续写入，先让原会话读取当前页面和回复。
  if(waiting && !['ask','snapshot','query','read_text','screenshot'].includes(method))
    reject('USER_REPLIED','用户已回复，请先对当前标签调用 snapshot 或 ask，核对页面后再继续。');
  if (method==='tabs') return executePageJob(job,grant,expectedUrl,access);
  const result=await trackPageOperation(grant,method,()=>executePageJob(job,grant,expectedUrl,access));
  if(paused && method==='snapshot'){
    const [entry]=await chrome.scripting.executeScript({
      target:{tabId,documentIds:[grant.documentId]},
      func:(binding,id)=>{
        const monitor=globalThis.__pbsAssistance;
        return monitor?.binding===binding ? monitor.review(id) : null;
      },args:[grant.binding,help.requestId]
    });
    if(!entry?.result)reject('TAB_CHANGED','网页已变化，请重新确认原任务。');
    result.assistance={...entry.result,tabId};
  }
  if(waiting && method==='snapshot'){
    const [reply]=await chrome.scripting.executeScript({target:{tabId,documentIds:[grant.documentId]},
      func:binding=>{
        const monitor=globalThis.__pbsAssistance;
        return monitor?.binding===binding ? monitor.takeReply() : null;
      },args:[grant.binding]});
    if(reply?.result?.reply){
      result.userReply=reply.result.reply;
      result.assistanceId=reply.result.requestId;
    }
  }
  return result;
}

// 动态表单的效果检查在后台计时，避免隐藏页的定时器和动画帧暂停。只有一次派发机会。
async function clickAndObserve(job,grant,expectedUrl,access) {
  const {expect,...params}=job.params;
  const visible=Object.hasOwn(expect,'visible');
  const selector=visible?expect.visible:expect.hidden;
  if(Object.keys(expect).length!==1 || typeof selector!=='string' || !selector.trim() ||
     params.ref?.includes('@f') || params.dragTo || params.submit || params.submitRef)
    reject('INVALID_PARAMS','请指定一个主文档效果选择器 visible 或 hidden。');
  const observe=async()=>{
    const result=await runPageJob({...job,method:'wait',params:{for:'selector',value:selector}},grant,expectedUrl,access);
    return result.matched===visible;
  };
  if(await observe())return {tabId:grant.tabId,dispatched:false,alreadySatisfied:true,verification:{passed:true}};
  checkDeadline(job);
  const result=await executePageJob({...job,params},grant,expectedUrl,access);
  const deadline=Math.min(Date.now()+2400,job.expiresAt??Infinity);
  do {
    try {
      if(await observe())return {...result,verification:{passed:true}};
    }catch{
      reject('READBACK_FAILED','点击已发出，原文档无法继续核对。请先读取最新页面，不要重复点击。');
    }
    if(Date.now()+100>deadline)break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }while(Date.now()<deadline);
  reject('EXPECTATION_FAILED','点击已发出，未观察到预期的显示变化。请先核对页面和保存结果，不要重复点击。');
}

async function executePageJob(job,grant,expectedUrl,access) {
  const {sessionId,method,params={}}=job;
  const {tabId}=grant;
  if(method==='wait' && params.for==='idle')return observeIdle(job,grant);
  if(method==='click' && params.expect && (Object.hasOwn(params.expect,'visible') || Object.hasOwn(params.expect,'hidden')))
    return clickAndObserve(job,grant,expectedUrl,access);
  if(method==='navigate'){
    const requestedUrl = params.url ? new URL(params.url).href : params.action === 'reload' ? grant.url : undefined;
    const live = await readTopDocument(tabId);
    if (!matchesSiteDocument(live,grant)) {
      await clearNavigationGrant(grant,!live);
      return {tabId,navigationRequested:false,...navigationFailure(live ? 'target_changed' : 'target_closed',live,requestedUrl)};
    }
    // 前进和后退没有预期 URL。绑定要求 Chrome 标记当前页面来自历史遍历，同一文档内的锚点变化也可核对。
    let commit;
    function rememberCommit(event) {
      if (event.tabId === tabId && event.frameId === 0) commit = event;
    }
    const history = !requestedUrl && ['back','forward'].includes(params.action);
    const navigation = chrome.webNavigation;
    const historyEvents = history ? [navigation.onCommitted,navigation.onHistoryStateUpdated,navigation.onReferenceFragmentUpdated] : [];
    for (const event of historyEvents) event.addListener(rememberCommit);
    function historyFailure(state) {
      if (commit?.documentId !== state.documentId || commit.url !== state.url) return 'target_changed';
      const qualifiers = commit.transitionQualifiers ?? [];
      if (qualifiers.includes('server_redirect') || qualifiers.includes('client_redirect')) return 'redirected';
      if (!qualifiers.includes('forward_back')) return 'target_changed';
    }
    try {
      let result;
      try { result = await handleExtra(job,grant); }
      catch (error) {
        if (!tabWasClosed(error)) throw error;
        await clearNavigationGrant(grant,true);
        return {tabId,navigationRequested:false,...navigationFailure('target_closed',null,requestedUrl)};
      }
      return await finishNavigation(job,result,{requestedUrl,previous:grant,owner:sessionId,createdBy:grant.createdBy,
        label:grant.label,historyFailure:history ? historyFailure : undefined});
    } finally {
      for (const event of historyEvents) event.removeListener(rememberCommit);
    }
  }
  // 坐标、自定义下拉和组合键沿用专用入口。文本输入及带预期的控件点击共用焦点检查和读回。
  const customInput = params.real === true && (method === 'key' || (method === 'click' && !params.expect));
  if (["eval","screenshot","network","fetch","upload","download","ask"].includes(method) || customInput) {
    return handleExtra(job,grant);
  }
  if (method === "tabs" && params.action === "close") {
    if (grant.createdBy !== sessionId) reject("CLOSE_BLOCKED", "只能关闭由本会话创建并授权的网页。");
    const [probe] = await chrome.scripting.executeScript({target: {tabId, documentIds: [grant.documentId]}, func: () => location.href});
    if (probe?.result !== expectedUrl) reject("TAB_CHANGED", "待关闭网页已变化。");
    await chrome.tabs.remove(tabId);
    return {tabId, closed: true};
  }
  if (!["snapshot", "fill", "jobfillResidentId", "type", "select", "click", "query", "read_text", "scroll", "wait", "key"].includes(method)) {
    reject("UNSUPPORTED_METHOD", "此方法未提供受授权文档约束的实现。");
  }
  return runPageJob(job,grant,expectedUrl,access);
}
async function dispatch(message, sender) {
  if (sender.id !== chrome.runtime.id || (sender.url !== popup && sender.url !== consolePage)) reject("FORBIDDEN", "无效的扩展页面。");
  switch (message.type) {
    case 'checkLink': return checkLink();
    case "reconnect": await reconnect(runJob);return {};
    case 'fillSelectedEmailCode':
      if (sender.url !== popup || !Number.isInteger(message.tabId) || !Number.isInteger(message.sourceId))
        reject('FORBIDDEN','请使用邮箱页工具栏中的回填按钮。');
      return enqueue('tab:'+message.tabId,()=>runOrdered(()=>fillSelectedEmailCode(message)));
    case "pair": if(sender.url!==consolePage)reject("FORBIDDEN","请从控制台配对");await pair(message.token,runJob);return {};
    case "disconnect": if(sender.url!==consolePage)reject("FORBIDDEN","请从控制台断开");await disconnect();return {};
    case "grant":
      if (sender.url !== popup) reject("FORBIDDEN", "请在目标网页的工具栏弹窗中授权。");
      await grantTab(message.tabId, message.url); return {};
    case "revoke":
      await chrome.storage.session.set({["skipSite:"+message.tabId]:true});
      await revoke(message.tabId); return {};
    case "job":
      if (sender.url === consolePage) return runJob(message.job);
      break;
    case "instance": {
      const stored = await chrome.storage.local.get("instanceId");
      if (stored.instanceId) return stored.instanceId;
      const instanceId = crypto.randomUUID();
      await chrome.storage.local.set({instanceId});
      return instanceId;
    }
  }
  reject("UNSUPPORTED_METHOD", "未知的扩展请求。");
}
function checkDeadline(job) {
  if (job.expiresAt && Date.now() >= job.expiresAt && !(job.method==='tabs' && job.params?.action==='release'))
    reject('QUEUE_TIMEOUT','操作在排队期间已过期。');
}

async function runStep(job) {
  const {method,params={}}=job;
  const action=method==='tabs' ? params.action : null;
  const execute=async()=>{
    checkDeadline(job);
    // 在出队时核对本机设置。只限制助手发来的前台请求，不影响用户手动切页。
    if(params.focus!==true)return handleJob(job);
    const {backgroundMode}=await chrome.storage.local.get('backgroundMode');
    checkDeadline(job);
    if(backgroundMode===false)return handleJob(job);
    const result=await handleJob({...job,params:{...params,focus:false}});
    return {...result,focusSuppressed:true};
  };
  if (action==='new' || action==='list' || action==='assistState' || method==='reload') return execute();
  if (action==='release') return runOrdered(execute);
  let tabId=job.tabId ?? params.tabId;
  if (tabId == null) {
    const grants=Object.values(await readGrants());
    tabId=grants.find(page=>page.owner===job.sessionId && page.selected)?.tabId;
    if (tabId == null) {
      if (method==='status') return runOrdered(execute);
      reject('NOT_OWNER','请先选中要操作的网页。');
    }
    job={...job,tabId};
  }
  // 普通截图会读取窗口当前页；切前台、用户提示和截图不能相互抢占焦点。
  const useFocus=method==='screenshot' || action==='close' || (action==='select' && params.focus) ||
    (method==='ask' && params.action==='start' && params.focus===true);
  return enqueue('tab:'+tabId,()=>useFocus ? enqueue('focus',execute) : execute());
}

async function runSessionJob(job) {
  if(job.method!=='wait')return runStep(job);
  const timeout=job.params?.timeout??10000;
  if(!Number.isFinite(timeout)||timeout<0||timeout>15000)reject('INVALID_PARAMS','等待时限须在 0 到 15000 毫秒之间');
  const deadline=Date.now()+timeout;
  do {
    const result=await runStep(job);
    if(result.matched)return result;
    if(Date.now()>=deadline)break;
    await new Promise(resolve=>setTimeout(resolve,Math.min(150,deadline-Date.now())));
  }while(Date.now()<=deadline);
  reject('WAIT_TIMEOUT','等待超时，尚未观察到目标条件');
}
function runJob(job) {
  // 中继超时后，后台仍可能有已执行但未回执的命令。交还页面须等本会话真正结束。
  return enqueue('session:'+job.sessionId,()=>runSessionJob(job));
}
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(['assistStatus','assistCheck'].includes(message?.type)){
    receiveHelp(message,sender).then(result=>respond({result}),()=>respond({result:false}));
    return true;
  }
  // 连接设置不进入页面作业队列，断开时可等待当前作业自然结束。
  const send=()=>dispatch(message,sender);
  let work;
  if (['grant','revoke'].includes(message?.type)) {
    // 暂停回执须等同一标签已开始的操作结束。其他标签的任务仍可正常进行。
    work=enqueue('tab:'+message.tabId,()=>runOrdered(send));
  } else if (['pair','disconnect','reconnect','job','fillSelectedEmailCode','checkLink'].includes(message?.type)) {
    work=send();
  } else {
    work=runOrdered(send);
  }
  work.then(result=>respond({result}),e=>respond({error:{code:e.code||'EXTENSION_ERROR',message:e.message}}));return true;
});
chrome.runtime.onConnect.addListener(port=>{
  if(['connection-status','popup-status'].includes(port.name) && port.sender?.id===chrome.runtime.id &&
     [popup,consolePage].includes(port.sender.url)) {
    observeConnection(port);
    wake();
  }
});
const wake=()=>connectBackground(runJob);
chrome.runtime.onStartup.addListener(wake);
chrome.runtime.onInstalled.addListener(wake);
chrome.alarms.onAlarm.addListener(alarm=>{if(alarm.name==='relay-connection')wake();});
// 无弹窗时由 Chrome 唤醒后台；半分钟是支持版本允许的最短周期。
chrome.alarms.create('relay-connection',{periodInMinutes:0.5});
wake();
