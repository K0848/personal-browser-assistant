import {parseSiteUrl, siteFlags} from './access-policy.js';

const form = document.querySelector('#site');
const feedback = document.querySelector('#feedback');
const allSites = document.querySelector('#allSites');
const address = document.querySelector('#url');
const abilityNames = {
  scripts: '页面脚本', debug: '真实输入和截图', network: '网络观察',
  post: '同源 POST', downloads: '下载', frames: '嵌入页表单'
};
const prefix = 'siteAccess:';
let records = {};
let loaded = false;
let shownOrigin;

function editSite(force = false) {
  const origin = parseSiteUrl(address.value)?.origin;
  if (!force && shownOrigin === origin) return;
  shownOrigin = origin;
  const record = origin && records[prefix + origin];
  const flags = siteFlags(record, allSites.checked) || {};
  for (const name of Object.keys(abilityNames)) document.getElementById(name).checked = Boolean(flags[name]);
  const disabled = !loaded || !origin;
  document.querySelector('#abilities').disabled = disabled;
  document.querySelector('#allow').disabled = disabled;
  document.querySelector('#block').disabled = disabled || record?.blocked === true;
  document.querySelector('#reset').disabled = disabled || !record;
}

async function resetSite(origin) {
  await chrome.storage.local.remove(prefix + origin);
  await refresh();
  feedback.textContent = origin + ' 已恢复默认设置。';
}

function renderList() {
  const list = document.querySelector('#sites');
  list.replaceChildren();
  for (const [name, record] of Object.entries(records)) {
    if (!name.startsWith(prefix)) continue;
    const origin = name.slice(prefix.length);
    const item = document.createElement('li');
    const flags = siteFlags(record, allSites.checked);
    const abilities = Object.keys(abilityNames).filter(k => flags?.[k]).map(k => abilityNames[k]);
    item.textContent = origin + ' · ' + (flags ? ['基本操作', ...abilities].join('、') : '已停用');
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.textContent = '编辑';
    edit.onclick = () => { address.value = origin; editSite(true); address.focus(); };
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'secondary';
    reset.textContent = '恢复默认设置';
    reset.onclick = () => resetSite(origin).catch(showError);
    item.append(edit, reset);
    list.append(item);
  }
}

async function refresh() {
  records = await chrome.storage.local.get(null);
  allSites.checked = records.allSites !== false;
  loaded = true;
  allSites.disabled = false;
  editSite(true);
  renderList();
}

function showError(error) { feedback.textContent = error.message; }

address.addEventListener('input', () => editSite());
allSites.addEventListener('change', async () => {
  allSites.disabled = true;
  try {
    await chrome.storage.local.set({allSites: allSites.checked});
    feedback.textContent = allSites.checked ? '已启用普通网站的默认操作。' : '已关闭普通网站的默认操作。';
  } catch (error) { showError(error); }
  await refresh().catch(showError);
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  const origin = parseSiteUrl(address.value)?.origin;
  if (!origin) return;
  try {
    const flags = Object.fromEntries(Object.keys(abilityNames).map(name => [name, document.getElementById(name).checked]));
    // 保留连续授权的嵌入页绑定，撤销后重新启用时生成新标记。
    if (flags.frames) flags.frameGrantId = records[prefix + origin]?.frameGrantId || crypto.randomUUID();
    await chrome.storage.local.set({[prefix + origin]: flags});
    await refresh();
    feedback.textContent = '已保存 ' + origin + ' 的设置。';
  } catch (error) { showError(error); }
});
document.querySelector('#block').onclick = async () => {
  const origin = parseSiteUrl(address.value)?.origin;
  if (!origin) return;
  try {
    await chrome.storage.local.set({[prefix + origin]: {blocked: true}});
    await refresh();
    feedback.textContent = '已停用 ' + origin + '。';
  } catch (error) { showError(error); }
};
document.querySelector('#reset').onclick = () => {
  const origin = parseSiteUrl(address.value)?.origin;
  if (origin) resetSite(origin).catch(showError);
};
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some(key => key === 'allSites' || key.startsWith(prefix))) {
    refresh().catch(showError);
  }
});
refresh().catch(showError);
