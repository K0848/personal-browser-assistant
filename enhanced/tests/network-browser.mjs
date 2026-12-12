// 可选真实浏览器检查。仅使用调用者指定的测试 Chromium 和 Playwright，不注册真实扩展。
import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rmdir, unlink} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {dispatchDataTool} from '../src/data-tools.mjs';
import {checkDataTools,serveDataFixture} from './network-scenarios.mjs';
import {isolatedExtension} from './fixtures/isolated-extension.mjs';

const {chromium}=await import(process.env.PBS_PLAYWRIGHT_MODULE?pathToFileURL(resolve(process.env.PBS_PLAYWRIGHT_MODULE)).href:'playwright');
const fixture=await mkdtemp(join(tmpdir(),'pbs-network-test-'));
const server=createServer((req,res)=>{if(serveDataFixture(req,res))return;res.end('<title>Local test page</title>');});
let context, isolated;
try {
  await new Promise(accept=>server.listen(0,'127.0.0.1',accept));
  const targetUrl='http://127.0.0.1:'+server.address().port+'/';
  isolated=await isolatedExtension({endpoint:new URL(targetUrl).origin});
  const ext=isolated.extensionPath;
  // 增强版安装时声明浏览器权限，打开哪个站点的下载能力由用户在设置页另行勾选。
  const manifestPath=join(ext,'manifest.json'), manifest=JSON.parse(await readFile(manifestPath,'utf8'));
  assert.ok(manifest.permissions.includes('downloads'));
  context=await chromium.launchPersistentContext('',{headless:true,
    executablePath:process.env.PBS_CHROMIUM_PATH || chromium.executablePath(),
    ignoreDefaultArgs:['--disable-extensions'],args:['--enable-unsafe-extension-debugging']});
  const driver=await context.browser().newBrowserCDPSession();
  const {id}=await driver.send('Extensions.loadUnpacked',{path:ext});
  const target=context.pages()[0];await target.goto(targetUrl);
  const options=await context.newPage();
  await options.goto('chrome-extension://'+id+'/options.html');
  // 测试直接驱动页面执行器；停止后台重连，避免覆盖测试维护的连接状态。
  await options.evaluate(async()=>{
    const reply=await chrome.runtime.sendMessage({type:'disconnect'});
    if(reply.error)throw new Error(reply.error.message);
  });
  await options.goto('chrome-extension://'+id+'/site-access.html');
  await options.locator('#url').fill(targetUrl);
  const grant=await options.evaluate(async url=>{
    const [tab]=await chrome.tabs.query({url:url+'*'});
    const [doc]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>location.href});
    const grant={url,tabId:tab.id,documentId:doc.documentId,owner:'fixture-session',binding:crypto.randomUUID()};
    await chrome.storage.session.set({grants:{[tab.id]:grant},connection:{online:true}});
    return grant;
  },targetUrl);
  const call=(name,args)=>dispatchDataTool(name,args,(method,params)=>options.evaluate(async({method,params,grant})=>{
    const {handleNetworkTool}=await import('./network-tools.js');
    const {siteAccess}=await import('./access-policy.js');
    const flags=await siteAccess(grant.url);
    const inject=async(g,func,...args)=>{
      const [result]=await chrome.scripting.executeScript({target:{tabId:g.tabId,documentIds:[g.documentId]},func,args});
      if(result?.documentId!==g.documentId || result.result===undefined)throw new Error('Document execution failed');
      return result.result;
    };
    return handleNetworkTool({method,params,sessionId:'fixture-session'},grant,flags,inject);
  },{method,params,grant}));
  const configure=async updates=>{
    for(const [ability,enabled] of Object.entries(updates))await options.locator('#'+ability).setChecked(enabled);
    await options.locator('#allow').click();
    await options.waitForFunction(async({origin,updates})=>{
      const key='siteAccess:'+origin;
      const record=(await chrome.storage.local.get(key))[key];
      return Object.entries(updates).every(([name,value])=>record?.[name]===value);
    },{origin:new URL(targetUrl).origin,updates},{timeout:5500});
  };
  const network=params=>call('network',{tabId:grant.tabId,...params});
  const fetchData=params=>call('fetch',{tabId:grant.tabId,...params});
  assert.equal((await fetchData({url:'/pbs-api'})).ok,true);
  const initial=await network({});
  assert.equal(initial.observation.active,false);
  assert.deepEqual(initial.requests,[]);
  await assert.rejects(network({body:'/pbs-api'}),/network observation/);
  await assert.rejects(fetchData({url:'/pbs-post',init:{method:'POST',headers:{'content-type':'application/json'},body:'{}'}}),/POST requests/);
  await configure({network:true,post:true,downloads:true});
  const checks=await checkDataTools({call,target,context,tabId:grant.tabId,runtime:fixture,targetUrl,
    setPost:enabled=>configure({post:enabled}),testDeadline:true});
  await options.evaluate(async grant=>{
    const {borrowNetworkDebugger}=await import('./network-tools.js');
    if(borrowNetworkDebugger(grant,'another-owner')!==null)throw new Error('Wrong owner borrowed debugger');
    const release=borrowNetworkDebugger(grant,grant.owner);
    if(!release)throw new Error('Authorized scope could not borrow debugger');
    const capture=await chrome.debugger.sendCommand({tabId:grant.tabId},'Page.captureScreenshot',{format:'png'});
    release();
    if(!capture.data)throw new Error('No screenshot from shared debugger');
    await chrome.storage.session.set({grants:{[grant.tabId]:{...grant,owner:null}}});
  },grant);
  await assert.rejects(call('network',{tabId:grant.tabId,body:'/pbs-late-network'}));
  grant.binding='fresh-'+grant.binding;
  await options.evaluate(async grant=>chrome.storage.session.set({grants:{[grant.tabId]:grant}}),grant);
  await assert.rejects(call('network',{tabId:grant.tabId,body:'/pbs-late-network'}),/No response observed/);
  await options.evaluate(()=>chrome.storage.session.set({connection:{online:false}}));
  await assert.rejects(call('network',{tabId:grant.tabId,body:'/pbs-late-network'}),/live document/);
  await options.evaluate(()=>chrome.storage.session.set({connection:{online:true}}));
  const resumed=await call('network',{tabId:grant.tabId});
  assert.equal(resumed.observation.active,true);
  await target.evaluate(async()=>{await (await fetch('/pbs-observed-api')).json();});
  assert.equal((await network({body:'/pbs-observed-api'})).source,'observed-request');
  await configure({network:false});
  assert.equal((await network({})).observation.active,false);
  await assert.rejects(network({body:'/pbs-observed-api'}),/network observation/);
  await configure({network:true});
  await assert.rejects(network({body:'/pbs-observed-api'}),/No response observed/);
  await target.reload();
  await assert.rejects(call('network',{tabId:grant.tabId,body:'/pbs-late-network'}));
  checks.push('same-owner debugger loan, disconnect and release purge history, regrant and navigation isolate prior document');
  checks.push('ordinary site defaults allow GET and metadata; POST and observing or retaining response bodies require site permission');
  console.log(JSON.stringify({browser:context.browser().version(),checks}));
} catch(error) {
  console.error(error.message);
  throw error;
} finally {
  if(context)await context.close();
  if(isolated)await isolated.close();
  await new Promise(accept=>server.close(accept));
  for(const remaining of await readdir(fixture)){
    assert.match(remaining,/^[a-f0-9-]{36}$/i);
    assert.ok((await readFile(join(fixture,remaining))).equals(Buffer.alloc(1700000,0x37)));
    await unlink(join(fixture,remaining));
  }
  await rmdir(fixture);
}
