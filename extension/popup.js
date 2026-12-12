import {watchConnection,bindPageSettings} from './connection-view.js';
import {pageSwitch,sessionNumber} from './page-switch.js';
import {sessionColor} from './indicator.js';
import {listControlledTabs} from './site-tabs.js';
import {parseSiteUrl, siteFlags} from './access-policy.js';
import {canReceiveEmailCode,mailOrigin} from './email-fill.js';

const toggle = document.querySelector('#toggle');
const status = document.querySelector('#status');
const reconnect = document.querySelector('#reconnect');
const connection = document.querySelector('#connection');
const detail = document.querySelector('#connection-detail');
let tab;
let linkGeneration = 0;
let healthTimer;
let activity = new Map();
let pageRows = [];
let generation = 0;
bindPageSettings();

function renderEmailTargets(sourceId,targets) {
  document.querySelector('#email-fill').hidden = !targets.length;
  const result = document.querySelector('#email-result');
  const list = document.querySelector('#email-targets');
  list.replaceChildren(...targets.map(target=>{
    const button = document.createElement('button');
    button.type='button';
    button.textContent = '填入 ' + new URL(target.url).host;
    const title = document.createElement('span');
    title.textContent = target.title || target.label || '标签页 ' + target.tabId;
    button.append(title);
    button.addEventListener('click',async event=>{
      if (!event.isTrusted) return;
      button.disabled=true;
      result.hidden=false;
      result.textContent='正在核对目标页面…';
      try {
        const reply=await chrome.runtime.sendMessage({type:'fillSelectedEmailCode',sourceId,
          tabId:target.tabId,binding:target.binding});
        result.textContent=reply.error?.message || reply.result.message;
      } catch {
        result.textContent='未收到回执，请在目标页核对。';
      } finally { button.disabled=false; }
    });
    return button;
  }));
}

function renderLink(mode, message = '') {
  const labels = {checking:'检查中',online:'已连接',waiting:'已就绪',offline:'连接失效',retry:'重连中'};
  if (connection.className === mode && detail.textContent === message) return;
  connection.className = mode;
  connection.textContent = labels[mode];
  connection.parentElement.dataset.mode = mode;
  reconnect.hidden = mode !== 'offline';
  detail.textContent = message;
  detail.hidden = !message;
  updateActivity();
}

// 只在弹窗打开且后台已连上时检查客户端，过期回执不能覆盖断线或新一轮重连。
async function checkLink(generation) {
  try {
    const reply = await chrome.runtime.sendMessage({type:'checkLink'});
    if (generation !== linkGeneration) return;
    const link = reply.result;
    if (link?.checking) renderLink('checking');
    else if (!link?.online) renderLink('offline',link?.message || '本机桥接未响应。');
    else if (link.clientConnected) renderLink('online');
    else if (link.clientDisconnected) renderLink('offline','客户端已断开，请在 Codex 中再次调用 PBS。');
    else renderLink('waiting');
  } catch {
    if (generation === linkGeneration) renderLink('offline','暂时无法联系扩展后台。');
  }
  if (generation === linkGeneration) healthTimer = setTimeout(()=>checkLink(generation),2000);
}

function updateActivity() {
  for (const {page,button,badge} of pageRows) {
    const job = activity.get(page.tabId);
    const busy = !page.help && connection.classList.contains('online') && job?.owner === page.owner;
    button.classList.toggle('busy',busy);
    button.classList.toggle('needs-help',Boolean(page.help));
    if(page.help)badge.textContent={ask:'待协助',login:'待登录',register:'待注册',password:'待输入密码',reply:'已回复',handling:'自行处理中',paused:'任务已暂停'}[page.help];
    else if (busy) badge.textContent = job.method === 'wait' ? '等待网页' : '操作中';
    else badge.textContent = page.selected ? '已选中' : '';
  }
}

watchConnection(state => {
  clearTimeout(healthTimer);
  const generation = ++linkGeneration;
  if (state.online) checkLink(generation);
  else if (state.checking) renderLink('checking');
  else renderLink('offline',state.message === '已断开' ? '' : state.message);
}, jobs => {
  activity = new Map(jobs.map(job=>[job.tabId,job]));
  updateActivity();
});

function controlledRow(page,number) {
  const item = document.createElement('li');
  const button = pageSwitch(page,showError);
  const title = document.createElement('span');
  title.className = 'page-title';
  title.textContent = button.textContent;
  const meta = document.createElement('small');
  const session = document.createElement('span');
  session.className = 'session';
  session.style.setProperty('--session-color',sessionColor(number)[1]);
  session.textContent = 'PBS ' + number;
  const site = document.createElement('span');
  site.className = 'site';
  site.textContent = new URL(page.url).hostname;
  const badge = document.createElement('span');
  badge.className = 'operation';
  meta.append(session,site,badge);
  button.replaceChildren(title,meta);
  item.append(button);
  pageRows.push({page,button,badge});
  return item;
}

async function refresh() {
  const current = ++generation;
  const [[active], session] = await Promise.all([
    chrome.tabs.query({active:true,currentWindow:true}),
    chrome.storage.session.get(null)
  ]);
  const url = parseSiteUrl(active?.url);
  const pauseKey = 'skipSite:' + active?.id;
  const siteKey = 'siteAccess:' + url?.origin;
  const grants = session.grants || {};
  const [settings,hostAllowed,pages] = await Promise.all([
    chrome.storage.local.get([siteKey, 'allSites']),
    url && chrome.permissions.contains({origins:[url.protocol+'//'+url.hostname+'/*']}),
    listControlledTabs(grants,session)
  ]);
  // 区分用户关闭 PBS 全站默认和 Chrome 收回站点访问，两者可用的工具栏操作不同。
  const flags = hostAllowed && siteFlags(settings[siteKey],settings.allSites);
  if (current !== generation) return;
  tab = active;
  const grant = grants[tab?.id];
  const paused = session[pauseKey] === true;
  const panel = document.querySelector('#controlled');
  for(const page of pages){
    const help=session['help:'+page.tabId];
    if(help && help.binding===page.binding)page.help=help.kind;
  }
  pages.sort((a,b)=>Number(Boolean(b.help))-Number(Boolean(a.help)));
  renderEmailTargets(tab?.id,url?.origin===mailOrigin && flags && !paused ?
    pages.filter(target=>canReceiveEmailCode(grant,target)) : []);
  document.querySelector('#no-owner').hidden = pages.length > 0;
  pageRows = [];
  panel.querySelector('ul').replaceChildren(...pages.map(page=>controlledRow(page,sessionNumber(page,pages))));
  updateActivity();

  // 仅在需要恢复或临时授权时保留入口。暂停由控制台管理。
  const canGrant = hostAllowed && !settings[siteKey]?.blocked && !tab.pendingUrl && tab.status==='complete';
  toggle.hidden = !canGrant || (!paused && Boolean(flags || grant));
  toggle.textContent = toggle.hidden ? '' : paused ? '恢复此页' : '允许此页';
}

function showError(error) {
  status.textContent = error.message;
  status.hidden = false;
}
toggle.addEventListener('click', async () => {
  if (toggle.hidden) return;
  toggle.disabled = true;
  status.hidden = true;
  try {
    const reply = await chrome.runtime.sendMessage({type:'grant', tabId:tab.id, url:tab.url});
    await refresh();
    if (reply.error) showError(reply.error);
  } catch (error) { showError(error); }
  finally { toggle.disabled = false; }
});
reconnect.addEventListener('click', async () => {
  if (reconnect.hidden) return;
  clearTimeout(healthTimer);
  const generation = ++linkGeneration;
  renderLink('retry');
  try {
    const reply = await chrome.runtime.sendMessage({type:'reconnect'});
    if (reply.error) throw new Error(reply.error.message);
    if (generation === linkGeneration) healthTimer = setTimeout(()=>checkLink(generation),2000);
  } catch (error) {
    if (generation === linkGeneration) renderLink('offline',error.message);
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  const relevant = area === 'session' ? changes.grants || Object.keys(changes).some(key => key.startsWith('skipSite:') || key.startsWith('help:')) :
    area === 'local' && Object.keys(changes).some(key => key === 'allSites' || key.startsWith('siteAccess:'));
  if (relevant) refresh().catch(showError);
});
refresh().catch(showError);

chrome.tabs.onRemoved.addListener(() => refresh().catch(showError));
chrome.tabs.onUpdated.addListener((_,change) => {
  if (change.status === 'complete' || change.title || change.url) refresh().catch(showError);
});
