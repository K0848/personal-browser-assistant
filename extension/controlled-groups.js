import {sessionColor} from './indicator.js';
import {matchesSiteDocument,readTopDocument} from './site-tabs.js';
import {siteAccess} from './access-policy.js';

const recordKey = id => 'pbsGroupId:' + id;

// 只认本次浏览器会话里由 PBS 创建、且未被用户改名或改色的组。
async function managedGroup(id,windowId) {
  if (id === -1) return null;
  const key = recordKey(id);
  const saved = (await chrome.storage.session.get(key))[key];
  if (!saved || saved.windowId !== windowId) return null;
  const group = await chrome.tabGroups.get(id);
  if (group.windowId !== windowId || group.title !== saved.title || group.color !== saved.color) return null;
  return saved;
}

async function placement(tab) {
  const tabs = await chrome.tabs.query({windowId:tab.windowId});
  const current = tabs.find(item=>item.id===tab.id);
  if (!current || current.pinned || current.pendingUrl || current.url!==tab.url ||
      current.index!==tab.index || current.groupId!==tab.groupId || current.status!=='complete') return null;
  const before = tabs.find(item=>item.index===tab.index-1);
  const after = tabs.find(item=>item.index===tab.index+1);
  return {left:before?.groupId ?? -1,right:after?.groupId ?? -1};
}

// 在授权表的串行队列中调用。只将已认领的单个标签交给 Chrome，绝不移动整个组。
export async function groupControlledTab(page) {
  if (!page?.owner || !page.binding || !page.documentId || !page.sessionNumber) return;
  if ((await chrome.storage.local.get('groupTabs')).groupTabs !== true ||
      !await chrome.permissions.contains({permissions:['tabGroups']})) return;
  const {tabId,owner,sessionNumber} = page;
  const tab = await chrome.tabs.get(tabId);
  if (tab.pinned || tab.pendingUrl || tab.url!==page.url || tab.status!=='complete') return;
  const position = await placement(tab);
  if (!position) return;
  const {left,right} = position;
  const title = 'PBS ' + sessionNumber;
  const [color] = sessionColor(sessionNumber);
  if (tab.groupId !== -1) {
    const old = await managedGroup(tab.groupId,tab.windowId);
    // 从组中间抽出标签会让其余成员移位。仅允许组尾受控页在重新认领后就地换组。
    if (!old || right===tab.groupId || (old.owner===owner && old.title===title)) return;
  }

  // 远处的组会挤动中间的普通标签。只合并相邻同会话组，否则在原位新建。
  let destination;
  for (const id of [left,right]) {
    if (id===-1 || id===tab.groupId) continue;
    const group = await managedGroup(id,tab.windowId);
    if (group?.owner===owner && group.title===title) {
      destination=id;
      break;
    }
  }
  const pauseKey = 'skipSite:'+tabId;
  const siteKey = 'siteAccess:'+new URL(page.url).origin;
  const [session,settings,documentState,access,current] = await Promise.all([
    chrome.storage.session.get(['grants',pauseKey]),
    chrome.storage.local.get(['groupTabs',siteKey]),
    readTopDocument(tabId),
    page.siteGranted ? siteAccess(page.url) : true,
    placement(tab)
  ]);
  const live = session.grants?.[tabId];
  if (settings.groupTabs!==true || settings[siteKey]?.blocked || !access || session[pauseKey] ||
      live?.owner!==owner || live.binding!==page.binding || live.sessionNumber!==sessionNumber ||
      live.documentId!==page.documentId || live.url!==page.url || !matchesSiteDocument(documentState,live)) return;
  if (!current || current.left!==left || current.right!==right) return;
  if (destination!==undefined) {
    await chrome.tabs.group({tabIds:[tabId],groupId:destination});
    return;
  }
  const id = await chrome.tabs.group({tabIds:[tabId],createProperties:{windowId:tab.windowId}});
  await chrome.tabGroups.update(id,{title,color});
  await chrome.storage.session.set({[recordKey(id)]:{owner,windowId:tab.windowId,title,color}});
}
