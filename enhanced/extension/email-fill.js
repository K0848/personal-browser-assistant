import {parseSiteUrl,siteAccess} from './access-policy.js';
import {readTopDocument,matchesSiteDocument} from './site-tabs.js';

export const mailOrigin = 'https://mail.163.com';

export function canReceiveEmailCode(source, target) {
  const url = parseSiteUrl(target?.url);
  return Boolean(target?.owner && target.binding && url?.protocol === 'https:' &&
    url.origin !== mailOrigin && (!source?.owner || source.owner === target.owner));
}

// 只读取用户当下选中的数字。邮件正文可能在同源内嵌文档中。
function selectedDigits(origin) {
  if (location.origin !== origin) return null;
  let doc = document;
  while (doc.activeElement?.localName === 'iframe') {
    doc = doc.activeElement.contentDocument;
    if (!doc) return null;
  }
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const value = selection.toString().trim();
  return /^\d{4,8}$/.test(value) ? value : null;
}

function fillEmailField(url, digits) {
  if (location.href !== url) return '页面已跳转，请重新选择。';
  const candidates = [...document.querySelectorAll('input')].filter(input=>{
    if (!['text','tel','number'].includes(input.type) || input.matches(':disabled,[readonly]') ||
        input.closest('[hidden],[inert],[aria-hidden=true],[aria-disabled=true]') ||
        !input.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
    const label = [...input.labels || []].map(item=>item.innerText).join(' ');
    const metadata = [label,input.placeholder,input.getAttribute('aria-label'),input.name,input.id].join(' ');
    if (/短信|手机|电话|支付|银行卡|密码|重置|sms|phone|mobile|payment|reset|password/i.test(metadata)) return false;
    return /(?:邮箱|邮件|电邮).{0,10}(?:验证码|校验码|动态码)|(?:验证码|校验码).{0,10}(?:邮箱|邮件)|e[-_ ]?mail.{0,18}(?:code|otp)/i.test(metadata);
  });
  if (candidates.length !== 1) return '请确认目标页只有一个明确标为邮箱验证码的输入框。';
  const input = candidates[0];
  if (input.value) return '验证码框已有内容，请在目标页核对。';
  if (input.maxLength >= 0 && input.maxLength < digits.length) return '验证码长度与输入框不符。';
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,digits);
  input.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
  if (input.isConnected && location.href === url) input.dispatchEvent(new Event('change',{bubbles:true}));
  return input.isConnected && location.href === url && input.value === digits ? '已填入，请在目标页核对。' :
    '页面已变化，请到目标页核对填写结果。';
}

export async function fillSelectedEmailCode({sourceId,tabId,binding}) {
  const [active] = await chrome.tabs.query({active:true,lastFocusedWindow:true});
  if (active?.id !== sourceId || parseSiteUrl(active.url)?.origin !== mailOrigin || active.pendingUrl)
    throw new Error('请在 163 邮箱页面选中验证码。');
  const source = await readTopDocument(sourceId);
  if (!source?.complete || source.url !== active.url || !await siteAccess(source.url))
    throw new Error('请核对邮箱页面及网站权限。');
  const state = await chrome.storage.session.get(['grants','skipSite:'+sourceId,'skipSite:'+tabId]);
  const target = state.grants?.[tabId];
  if (state['skipSite:'+sourceId] || state['skipSite:'+tabId] || !canReceiveEmailCode(state.grants?.[sourceId],target) ||
      target.binding !== binding || !await siteAccess(target.url) ||
      !matchesSiteDocument(await readTopDocument(tabId),target)) throw new Error('请重新核对目标页面和所属会话。');
  // 仅由工具栏操作发起。两个文档都按 documentId 绑定，消息回执只有状态文字。
  const [selection] = await chrome.scripting.executeScript({
    target:{tabId:sourceId,documentIds:[source.documentId]},func:selectedDigits,args:[mailOrigin]
  });
  if (!selection?.result) throw new Error('请在邮件中只选中 4 至 8 位数字。');
  const [receipt] = await chrome.scripting.executeScript({
    target:{tabId,documentIds:[target.documentId]},func:fillEmailField,args:[target.url,selection.result]
  });
  return {message:receipt?.result || '请在目标页核对填写结果。'};
}
