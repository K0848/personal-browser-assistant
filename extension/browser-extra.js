import {handleNetworkTool} from './network-tools.js';
import {handleAttachment} from './attach.js';
import {captureOrInput} from './interactive.js';
import {askOnPage} from './assistance.js';
import {siteAccess} from './access-policy.js';
function refuse(code, message) { throw Object.assign(new Error(message), {code}); }
const target = grant => ({tabId:grant.tabId, documentIds:[grant.documentId]});
async function inject(grant, func, ...args) {
  const [result] = await chrome.scripting.executeScript({target:target(grant),func,args:args.map(value=>value===undefined?null:value)});
  if (result?.documentId !== grant.documentId) refuse('TARGET_CLOSED','授权文档已经改变');
  return result.result;
}
export async function handleExtra(job, grant) {
  const {method,params:p} = job;
  switch (method) {
    case 'screenshot': case 'click': case 'key':
      return captureOrInput(job,grant,await siteAccess(grant.url),inject);
    case 'ask': return askOnPage(grant,p,inject);
    case 'upload':return handleAttachment(grant,p,inject);
    case 'eval': {
      const flags = await siteAccess(grant.url);
      if (!flags?.scripts) refuse('PERMISSION_DENIED','此网站的页面脚本已关闭');
      if (!chrome.userScripts?.execute) refuse('PERMISSION_DENIED','请在 Chrome 扩展详情中启用“允许用户脚本”');
      if (typeof p.expr !== 'string' || !p.expr.trim()) refuse('INVALID_PARAMS','缺少页面表达式');
      const [r] = await chrome.userScripts.execute({target:target(grant),world:'USER_SCRIPT',worldId:'pbs-local-tools',js:[{code:'(\n' + p.expr + '\n)'}]});
      if (r?.documentId !== grant.documentId || r.error) refuse('SCRIPT_ERROR',r?.error || '网页已改变');
      return {value:r.result,text:JSON.stringify(r.result) ?? 'undefined'};
    }
    case 'navigate': {
      if (p.url) {
        const url = new URL(p.url);
        if (!['http:','https:'].includes(url.protocol) || url.username || url.password) refuse('INVALID_URL','只支持普通网页');
        await chrome.tabs.update(grant.tabId,{url:url.href});
      } else if (p.action === 'back') await chrome.tabs.goBack(grant.tabId);
      else if (p.action === 'forward') await chrome.tabs.goForward(grant.tabId);
      else if (p.action === 'reload') await chrome.tabs.reload(grant.tabId);
      else refuse('INVALID_PARAMS','缺少导航指令');
      return {tabId:grant.tabId,navigationRequested:true};
    }
    case 'fetch': case 'network': case 'download': return handleNetworkTool(job,grant,await siteAccess(grant.url),inject);
    case 'status': {
      await chrome.action.setTitle({tabId:grant.tabId,title:String(p.text || '').slice(0,80)});
      return {tabId:grant.tabId,text:p.text};
    }
    default: refuse('UNSUPPORTED_METHOD','未实现的浏览器操作');
  }
}
