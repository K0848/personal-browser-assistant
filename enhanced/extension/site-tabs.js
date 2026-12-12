import {parseSiteUrl,siteAccess,siteFlags} from './access-policy.js';

export async function listControlledTabs(grants, excluded) {
  // 弹窗从会话认领记录出发，只核对这些标签的实时地址和标题。
  const owned = Object.values(grants).filter(page => page.owner && !excluded['skipSite:'+page.tabId]);
  if (!owned.length) return [];
  const tabs = await Promise.all(owned.map(async page => {
    try { return await chrome.tabs.get(page.tabId); }
    catch (error) {
      if (tabWasClosed(error)) return null;
      throw error;
    }
  }));
  const current = tabs.filter(tab => tab && tab.url && grants[tab.id]?.url === tab.url);
  const visible = await accessibleTabs(current,grants,excluded,null);
  return visible.map(tab => ({...grants[tab.tabId],title:tab.title}));
}

export async function listAccessibleTabs(grants, excluded, sessionId) {
  const tabs = await chrome.tabs.query({});
  // 自动化选页须等导航完成，用户仍可从弹窗切回正在加载的受控标签。
  return accessibleTabs(tabs.filter(tab => !tab.pendingUrl),grants,excluded,sessionId);
}

async function accessibleTabs(candidates, grants, excluded, sessionId) {
  const keys = new Set(['allSites']);
  for (const tab of candidates) {
    const url = parseSiteUrl(tab.url);
    if (url) keys.add('siteAccess:' + url.origin);
  }
  const settings = await chrome.storage.local.get([...keys]);
  const available = [];
  for (const tab of candidates) {
    const url = parseSiteUrl(tab.url);
    if (!url || excluded['skipSite:'+tab.id]) continue;
    const record = settings['siteAccess:' + url.origin];
    const grant = grants[tab.id]?.url === tab.url ? grants[tab.id] : null;
    const manual = grant && !grant.siteGranted;
    // 无 tabs 权限时，Chrome 仅为可访问的标签返回 URL。以实时清单为准，避免泄露已撤销的缓存标题。
    if (record?.blocked || (!manual && !siteFlags(record,settings.allSites))) continue;
    available.push({tabId:tab.id,url:tab.url,title:tab.title || '',
      ...(grant?.label ? {label:grant.label} : {}),occupiedByAnotherSession:Boolean(grant?.owner && grant.owner!==sessionId)});
  }
  return available;
}

export function tabWasClosed(error) {
  return /^No tab with id:/i.test(error?.message);
}

export async function readTopDocument(tabId) {
  try {
    // tabs.get 可能因缺少主机权限省略 URL。仅在已明确选定的标签上读取主框架，获取实际提交地址。
    const frame = await chrome.webNavigation.getFrame({tabId,frameId:0}).catch(error => {
      if (tabWasClosed(error) || /^No frame with id\b/i.test(error.message)) return null;
      throw error;
    });
    const tab = await chrome.tabs.get(tabId);
    const url = tab.url || frame?.url || null;
    const complete = tab.status === 'complete' && !tab.pendingUrl && frame?.documentLifecycle === 'active' &&
      (frame.url === url || frame.errorOccurred);
    return {url,complete,documentId:frame?.documentId,errorOccurred:frame?.errorOccurred};
  } catch (error) {
    if (tabWasClosed(error)) return null;
    throw error;
  }
}

export function matchesSiteDocument(state, document) {
  return Boolean(state?.complete && !state.errorOccurred && state.documentId &&
    state.documentId === document.documentId && state.url === document.url);
}

async function probeSiteDocument(tabId, document) {
  const [doc] = await chrome.scripting.executeScript({
    target:{tabId,documentIds:[document.documentId]}, func:()=>({url:location.href,title:document.title})
  });
  return doc?.documentId === document.documentId && doc.result?.url === document.url ? doc.result : null;
}

export function navigationFailure(navigationStatus, state, requestedUrl) {
  return {
    ownershipVerified:false,
    navigationStatus,
    url:state?.url ?? null,
    ...(requestedUrl ? {requestedUrl} : {}),
    ...(navigationStatus === 'authorization_required' ? {requiresAuthorization:true} : {})
  };
}

// Chrome 常在首次读取之后就完成加载。事件只负责提前唤醒检查，授权仍以重新读取的主文档为准。
function waitForTabChange(tabId, timeout) {
  return new Promise(resolve => {
    function finish(id) {
      if (id !== tabId) return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(finish);
      resolve();
    }
    function updated(id, change) {
      if (change.status === 'complete' || change.url) finish(id);
    }
    // 同文档跳转或订阅前刚结束的加载可能没有后续事件。
    const timer = setTimeout(finish, Math.min(100,timeout), tabId);
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(finish);
  });
}

export async function bindSiteDocument(tabId, requestedUrl, {owner = null, createdBy = null, label, previous, historyFailure, timeout = 0} = {}) {
  const deadline = Date.now() + timeout;
  let state;
  do {
    state = await readTopDocument(tabId);
    if (!state) return navigationFailure('target_closed',state,requestedUrl);
    if (timeout && Date.now() >= deadline) break;
    const unchanged = previous && state.documentId === previous.documentId && state.url === previous.url;
    if (state.complete && state.documentId && (previous || state.url !== 'about:blank') && !unchanged) {
      if (state.errorOccurred) return navigationFailure('navigation_failed',state,requestedUrl);
      if (requestedUrl && state.url !== requestedUrl) return navigationFailure('redirected',state,requestedUrl);
      const failure = historyFailure?.(state);
      if (failure) return navigationFailure(failure,state,requestedUrl);
      if (!await siteAccess(state.url)) return navigationFailure('authorization_required',state,requestedUrl);

      let doc, probeError;
      try { doc = await probeSiteDocument(tabId,state); }
      catch (error) { probeError = error; }
      const live = await readTopDocument(tabId);
      if (!live) return navigationFailure('target_closed',live,requestedUrl);
      if (!matchesSiteDocument(live,state)) return navigationFailure('target_changed',live,requestedUrl);
      if (timeout && Date.now() >= deadline) return navigationFailure('load_timeout',live,requestedUrl);
      if (!await siteAccess(live.url)) return navigationFailure('authorization_required',live,requestedUrl);
      if (probeError) throw probeError;
      if (!doc) return navigationFailure('target_changed',live,requestedUrl);
      return {grant:{tabId,documentId:live.documentId,url:live.url,title:doc.title,owner,createdBy,label,
        binding:crypto.randomUUID(),siteGranted:true}};
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await waitForTabChange(tabId, remaining);
  } while (true);
  return navigationFailure('load_timeout',state,requestedUrl);
}
