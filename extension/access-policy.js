export function parseSiteUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  // 扩展商店页面受 Chrome 保护，即使有通配主机权限也不能注入。
  if (url.hostname === 'chromewebstore.google.com' ||
      (url.hostname === 'chrome.google.com' && /^\/webstore(?:\/|$)/.test(url.pathname))) return null;
  return url;
}

export function siteFlags(record, allSites = true) {
  if (record?.blocked || (!record && !allSites)) return null;
  return {
    scripts: record?.scripts ?? allSites,
    debug: record?.debug ?? allSites,
    // 历史站点设置曾将网络观察与 debug、POST 与 scripts 合并。新默认仅开放页面操作。
    network: record?.network ?? record?.debug ?? false,
    post: record?.post ?? record?.scripts ?? false,
    downloads: record?.downloads === true,
    frames: record?.frames === true,
    frameGrantId: record?.frameGrantId
  };
}

export async function siteAccess(value) {
  const url = parseSiteUrl(value);
  if (!url) return null;
  const key = 'siteAccess:' + url.origin;
  const settings = await chrome.storage.local.get([key, 'allSites']);
  const flags = siteFlags(settings[key], settings.allSites);
  if (!flags || !await chrome.permissions.contains({origins:[url.protocol + '//' + url.hostname + '/*']})) return null;
  return flags;
}
