// 独立验收：外置 Playwright 和 Chrome for Testing，仅使用临时配置与回环地址。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, readFile, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkJobfill, syntheticFiles } from './jobfill-scenarios.mjs';
import { isolatedExtension } from './fixtures/isolated-extension.mjs';
import { startRelay } from '../src/relay.mjs';
import { checkAdvanced, checkCreatedTab, checkConcurrentTabs, checkEmailFill } from './advanced-smoke.mjs';
import { checkDataTools, serveDataFixture } from './network-scenarios.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const externalPlaywright = process.env.PBS_PLAYWRIGHT_MODULE;
const { chromium } = await import(externalPlaywright ? pathToFileURL(path.resolve(externalPlaywright)).href : 'playwright');
const tempRoot = await realpath(os.tmpdir());
const runtime = await mkdtemp(path.join(tempRoot, 'pbs-browser-smoke-'));
process.env.PBS_HOME = runtime;
process.env.PBS_PORT = '0';
process.env.PBS_NATIVE_CONNECT = 'off';
const jobfillRoot = process.env.JOBFILL_SKILL_ROOT;
if (jobfillRoot) process.env.PERSONAL_CHARMING_ROOT = project;

async function until(check, message, timeout = 12000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await sleep(100);
  } while (Date.now() < deadline);
  throw new Error(message);
}

async function cleanRuntime() {
  assert.equal(path.dirname(await realpath(runtime)), tempRoot);
  assert.ok(path.basename(runtime).startsWith('pbs-browser-smoke-'));
  const entries = await readdir(runtime);
  const subdirs = {
    sites: ['smoke.test.md'],
  };
  for (const entry of entries) {
    const name = path.join(runtime, entry);
    assert.equal(path.dirname(await realpath(name)), runtime);
    if (Object.hasOwn(subdirs, entry)) {
      assert.ok((await lstat(name)).isDirectory());
      for (const child of await readdir(name)) {
        assert.ok(subdirs[entry].includes(child));
        assert.ok((await lstat(path.join(name, child))).isFile());
        assert.equal(path.dirname(await realpath(path.join(name, child))), name);
      }
    } else {
      assert.ok(['client.json', 'extension.key', 'extension.owner', 'screen.png', 'synthetic.txt', ...syntheticFiles].includes(entry), '测试目录含预期以外的文件，已停止清理');
      assert.ok((await lstat(name)).isFile());
    }
  }
  for (const entry of entries) {
    const name = path.join(runtime, entry);
    if (Object.hasOwn(subdirs, entry)) {
      for (const child of await readdir(name)) await unlink(path.join(name, child));
      await rmdir(name);
    } else await unlink(name);
  }
  await rmdir(runtime);
}

let submitRequests = 0;
const html = await readFile(new URL('./fixtures/browser-form.html', import.meta.url));
const form = http.createServer((request, response) => {
  if (request.url === '/form?redirect-source') {
    response.writeHead(302,{Location:'/form?redirect-result'});
    response.end();
    return;
  }
  if (serveDataFixture(request, response)) return;
  if (request.url === '/submitted' || request.method === 'POST') submitRequests++;
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(html);
});
let browserContext, relay, extension, client, mcp, mcpExit;
let chromiumVersion;
try {
  await new Promise((resolve, reject) => form.once('error', reject).listen(0, '127.0.0.1', resolve));
  const targetUrl = 'http://127.0.0.1:' + form.address().port + '/form';
  relay = await startRelay({ home: runtime, port: 0 });
  extension = await isolatedExtension({ endpoint: relay.endpoint });
  // 空配置目录由 Playwright 在系统临时目录下创建、关闭时自动清理。
  browserContext = await chromium.launchPersistentContext('', {
    executablePath: process.env.PBS_CHROMIUM_PATH || chromium.executablePath(),
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging'],
  });
  const cdp = await browserContext.browser().newBrowserCDPSession();
  const target = browserContext.pages()[0];
  // 加载未打包扩展的正常安装流程要求开发者模式；否则 Chrome 会在重载时禁用它。
  await target.goto('chrome://extensions');
  const devMode = target.locator('#devMode');
  await devMode.waitFor();
  if (await devMode.getAttribute('aria-pressed') !== 'true') await devMode.click();
  await target.locator('#devMode[aria-pressed="true"]').waitFor();
  const { extensionPath } = extension;
  // 隔离副本预授分组权限，用真实 Chrome 标签组核对跨会话配色。
  const manifestPath = path.join(extensionPath,'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath,'utf8'));
  manifest.optional_permissions = manifest.optional_permissions.filter(p => p !== 'tabGroups');
  manifest.permissions.push('tabGroups');
  await writeFile(manifestPath,JSON.stringify(manifest));
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: extensionPath });
  await target.goto(targetUrl);
  const settings = await browserContext.newPage();
  await settings.goto('chrome-extension://' + id + '/options.html');
  await settings.locator('#manual summary').click();
  await settings.locator('#token').fill(relay.extensionKey);
  await settings.locator('#connect').click();
  await settings.locator('#status').filter({ hasText: '已连接' }).waitFor({ timeout: 16000 });

  const { BridgeClient } = await import('../src/lib/rpc.js');
  client = new BridgeClient({ client: 'browser-smoke', sessionId: 'smoke-observer', label: '占用核验' });
  await client.connect();
  mcp = spawn(process.execPath, [path.join(project, 'src', 'mcp.mjs')], {
    cwd: project, env: process.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  mcpExit = once(mcp, 'exit');
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let requestId = 0;
  async function rpc(method, params) {
    const id = ++requestId;
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    let timer;
    try {
      const { value, done } = await Promise.race([
        lines.next(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('MCP 请求超时 ' + method)), 35000); }),
      ]);
      assert.ok(!done, 'MCP 提前退出');
      const response = JSON.parse(value);
      assert.equal(response.id, id);
      assert.equal(response.error, undefined);
      return response.result;
    } finally { clearTimeout(timer); }
  }
  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const definitions = await rpc('tools/list', {});
  const toolNames = definitions.tools.map(t => t.name);
  const exercised = new Set();
  for (const name of ['fill', 'snapshot', 'tabs', ...(jobfillRoot && process.env.PBS_JOBFILL_ENTRY !== 'cli' ? ['jobfill_draft'] : [])]) {
    assert.ok(toolNames.includes(name), '未发现 ' + name);
  }
  async function call(name, args) {
    const result = await rpc('tools/call', { name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    exercised.add(name);
    return result.structuredContent;
  }
  const list = () => call('tabs', { action: 'list' });
  const select = (tabId, expectedUrl) => call('tabs', { action: 'select', tabId, expectedUrl });
  const tabs = (await list()).tabs;
  assert.deepEqual(tabs.map(tab => tab.url), [targetUrl]);
  const tabId = tabs[0].tabId;
  const activeTab = () => settings.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
  const layout = () => settings.evaluate(async () => (await chrome.tabs.query({currentWindow:true}))
    .map(({id,index,groupId})=>({id,index,groupId})).sort((a,b)=>a.index-b.index));
  const groupOf = id => settings.evaluate(async tabId => {
    const {groupId} = await chrome.tabs.get(tabId);
    return chrome.tabGroups.get(groupId);
  },id);
  const foreground = await activeTab();
  assert.notEqual(foreground, tabId);
  assert.equal((await select(tabId, targetUrl)).ownershipVerified, true);
  assert.equal(await activeTab(), foreground, '后台认领改变了前台标签');
  assert.equal(await settings.evaluate(() => chrome.permissions.contains({ origins: ['http://*/*', 'https://*/*'] })), true);
  // 两页共享地址时仍按标签 ID 切换；用户切页不会更改会话后台选中的目标。
  const second = await browserContext.newPage();
  await second.goto(targetUrl);
  const secondId = (await list()).tabs.find(tab => tab.tabId !== tabId && tab.url === targetUrl).tabId;
  await select(secondId,targetUrl);
  const requestFocus = () => call('tabs',{action:'select',tabId,expectedUrl:targetUrl,focus:true});
  await second.bringToFront();
  // 在另一个标签处于前台时，验证延迟出现的自定义标签、动态表单及保存读回。
  await target.evaluate(()=>{
    const panel=document.createElement('section');
    panel.id='delayed-test';
    panel.style.cssText='margin-top:1800px;padding:32px';
    panel.innerHTML='<div id="add-tag" hidden>自定义标签</div><div id="tag-form" hidden><input maxlength="6">'+
      '<button type="button" id="save-once">保存</button></div><button id="no-change" type="button">保存草稿</button>'+
      '<span class="duplicate">一</span><span class="duplicate">二</span><button id="blocked" type="button">确认投递</button>';
    document.body.append(panel);
    const add=panel.querySelector('#add-tag'),form=panel.querySelector('#tag-form');
    panel.dataset.calls='0';
    panel.onclick=()=>panel.dataset.calls=String(Number(panel.dataset.calls)+1);
    setTimeout(()=>{add.hidden=false;},180);
    add.onclick=()=>setTimeout(()=>{form.hidden=false;},520);
    panel.querySelector('#save-once').onclick=()=>setTimeout(()=>{form.hidden=true;},400);
  });
  assert.equal(await activeTab(),secondId);
  const openPanel={tabId,selector:'#add-tag',real:true,expect:{visible:'#tag-form input'}};
  assert.equal((await call('click',openPanel)).verification.passed,true);
  assert.equal((await call('click',openPanel)).dispatched,false);
  const savePanel={tabId,selector:'#save-once',expect:{hidden:'#tag-form'}};
  assert.equal((await call('click',savePanel)).verification.passed,true);
  assert.equal((await call('click',savePanel)).dispatched,false);
  await assert.rejects(call('click',{tabId,selector:'#no-change',real:true,expect:{visible:'#missing-toast'}}),/EXPECTATION_FAILED/);
  for(const [selector,reason] of [['#never',/TARGET_NOT_FOUND/],['#tag-form',/TARGET_HIDDEN/],['.duplicate',/TARGET_AMBIGUOUS/],
    ['#blocked',/ACTION_BLOCKED/],['[',/INVALID_SELECTOR/]]){
    await assert.rejects(call('click',{tabId,selector,real:true}),reason);
  }
  assert.equal(await target.locator('#delayed-test').getAttribute('data-calls'),'3');
  const probeSnapshot=await call('snapshot',{tabId});
  const oldButton=probeSnapshot.elements.find(item=>item.selector==='#no-change');
  assert.ok(oldButton);
  await target.evaluate(()=>{
    const old=document.querySelector('#no-change');
    old.replaceWith(old.cloneNode(true));
    const mask=document.createElement('div');
    mask.id='test-mask';
    mask.style.cssText='position:fixed;inset:0;z-index:999999;background:white';
    document.body.append(mask);
  });
  await assert.rejects(call('click',{tabId,ref:oldButton.ref,snapshotId:probeSnapshot.snapshotId,real:true}),/STALE_SNAPSHOT/);
  await assert.rejects(call('click',{tabId,selector:'#no-change',real:true}),/TARGET_OBSCURED/);
  assert.equal(await target.locator('#delayed-test').getAttribute('data-calls'),'3');
  await target.evaluate(()=>setTimeout(()=>document.querySelector('#test-mask').remove(),200));
  assert.equal((await call('click',{tabId,selector:'#no-change'})).dispatched,true);
  assert.equal(await target.locator('#delayed-test').getAttribute('data-calls'),'4');
  assert.equal(await activeTab(),secondId);
  await target.evaluate(()=>{document.querySelector('#delayed-test').remove();scrollTo(0,0);});
  console.log('PASS 后台延迟标签弹窗、表单关闭、无效果不重放、定位错误分类及前台不变');
  for(let i=0;i<3;i++){
    const receipt=await requestFocus();
    assert.equal(await activeTab(),secondId,'AI 反复请求 focus:true 抢走了前台');
    assert.equal(receipt.ownershipVerified,true);
    assert.equal(receipt.focusSuppressed,true);
  }
  await call('fill',{fields:[{selector:'#note',value:'后台编辑'}]});
  assert.equal(await target.locator('#note').inputValue(),'后台编辑');
  assert.equal(await activeTab(),secondId);
  await call('fill',{fields:[{selector:'#note',value:''}]});
  const extra=await call('tabs',{action:'new',url:targetUrl+'?background',focus:true});
  assert.equal(extra.focusSuppressed,true);
  assert.equal(await activeTab(),secondId);
  for(const mode of [{},{focus:true}]){
    const reply=await call('ask',{prompt:'检查后台页面',until:{selectorExists:'#note'},timeout:3500,...mode});
    assert.equal(reply.state,'completed');
    assert.equal(reply.focusSuppressed,mode.focus);
    assert.equal(await activeTab(),secondId);
  }
  const key='siteAccess:'+new URL(targetUrl).origin;
  await settings.evaluate(k=>chrome.storage.local.set({[k]:{debug:false}}),key);
  await assert.rejects(call('screenshot',{focus:true}),/后台截图需要网站调试权限/);
  assert.equal(await activeTab(),secondId);
  await settings.evaluate(k=>chrome.storage.local.remove(k),key);
  await call('tabs',{action:'close',tabId:extra.tabId});
  console.log('PASS 连续三次前台请求、后台填写、新建、协助与无调试截图均未抢占前台');
  await select(secondId,targetUrl);
  const beforeGrouping=await layout();
  assert.ok(beforeGrouping.every(tab=>tab.groupId===-1));
  await settings.bringToFront();
  const chosen = settings.locator('#grants li').filter({hasText:'会话选中'});
  assert.equal(await chosen.count(),1);
  await chosen.locator('.page-switch').click();
  assert.equal(await activeTab(),secondId);
  const popupPage = await browserContext.newPage();
  await popupPage.goto('chrome-extension://' + id + '/popup.html');
  await popupPage.locator('#connection.online').waitFor();
  assert.equal(await popupPage.title(), 'Personal Browser Assistant');
  assert.equal(await popupPage.locator('h1').textContent(), await popupPage.evaluate(() => chrome.runtime.getManifest().name));
  assert.equal(await popupPage.locator('body').evaluate(body => body.scrollWidth), 320);
  assert.equal(await popupPage.locator('#reconnect').isVisible(),false);
  assert.equal(await popupPage.locator('#toggle').isVisible(),false);
  assert.equal(await popupPage.locator('.current').count(),0);
  assert.equal(await popupPage.locator('#controlled li').count(),2);
  assert.equal(await popupPage.locator('#console').count(),0);
  const groupToggle=popupPage.getByRole('switch',{name:'自动分组'});
  const background=popupPage.getByRole('switch',{name:'后台运行'});
  await popupPage.locator('#backgroundMode:enabled').waitFor();
  assert.equal(await background.isChecked(),true);
  await background.uncheck();
  await until(async()=>!(await settings.locator('#backgroundMode').isChecked()),'后台设置未同步');
  await popupPage.reload();
  await popupPage.locator('#backgroundMode:enabled').waitFor();
  assert.equal(await background.isChecked(),false);
  await requestFocus();
  assert.equal(await activeTab(),tabId);
  await settings.locator('#backgroundMode').check();
  await until(()=>background.isChecked(),'控制台恢复后台运行未同步');
  await select(secondId,targetUrl);
  await popupPage.locator('#groupTabs:enabled').waitFor();
  assert.equal(await groupToggle.isChecked(),false);
  const originalLayout=await layout();
  await groupToggle.check();
  await until(async()=> (await layout()).filter(tab=>tab.groupId!==-1).length===2,
    '开启自动分组后，两个非相邻的受控页应分别就地入组',4000);
  assert.equal(await settings.locator('#groupTabs').isChecked(),true);
  const grouped=await layout();
  assert.deepEqual(grouped.map(t=>t.id),originalLayout.map(t=>t.id));
  const untouched=rows=>rows.filter(tab=>![tabId,secondId].includes(tab.id));
  assert.deepEqual(untouched(grouped),untouched(originalLayout));
  assert.notEqual((await groupOf(secondId)).id,(await groupOf(tabId)).id);
  assert.equal((await groupOf(secondId)).title,(await groupOf(tabId)).title);
  await groupToggle.uncheck();
  await until(async()=>!await settings.locator('#groupTabs').isChecked(),'关闭设置未同步');
  await call('status',{tabId,text:'核对分组'});
  assert.deepEqual(await layout(),grouped,'关闭分组和状态刷新不应移动已有标签');
  await groupToggle.check();
  await until(async()=>await settings.locator('#groupTabs').isChecked(),'重启分组未同步');
  const originalGroup = (await groupOf(tabId)).id;
  const appended = [];
  for (const suffix of ['one','two']) {
    const added = await call('tabs',{action:'new',url:targetUrl+'?append='+suffix});
    appended.push(added.tabId);
    assert.equal((await groupOf(added.tabId)).id,originalGroup);
  }
  const expected = grouped.map(tab=>tab.id);
  expected.splice(expected.indexOf(tabId)+1,0,...appended);
  assert.deepEqual((await layout()).map(tab=>tab.id),expected);
  for (const id of appended) await call('tabs',{action:'close',tabId:id});
  assert.deepEqual(await layout(),grouped);
  console.log('PASS 新页按创建顺序跨普通标签归入原组，已有同名组保留原位');
  // 测试页由 Chrome 创建，先观察未认领的状态，再让与相邻页面相同的会话选用。
  const extraUrl=targetUrl+'?neighbour';
  const neighbour=await settings.evaluate(async({secondId,extraUrl})=>{
    const tab=await chrome.tabs.get(secondId);
    return chrome.tabs.create({url:extraUrl,index:tab.index+1,active:false});
  },{secondId,extraUrl});
  try {
    await until(()=>settings.evaluate(async({id,url})=>{
      const tab=await chrome.tabs.get(id);
      return tab.status==='complete' && tab.url===url && !tab.pendingUrl;
    },{id:neighbour.id,url:extraUrl}),'新测试标签未加载');
    const free=await layout();
    assert.equal(free.find(item=>item.id===neighbour.id).groupId,-1);
    await select(neighbour.id,extraUrl);
    assert.equal((await groupOf(neighbour.id)).id,(await groupOf(secondId)).id);
    assert.deepEqual((await layout()).filter(tab=>tab.id!==neighbour.id),free.filter(tab=>tab.id!==neighbour.id));
    await select(secondId,targetUrl);
  } finally {
    await settings.evaluate(id=>chrome.tabs.remove(id),neighbour.id);
  }
  await until(async()=>await popupPage.locator('#controlled li').count()===2,'关闭临时标签后受控列表未更新');
  assert.deepEqual(await layout(),grouped,'整理同会话标签后普通标签位置或分组发生变化');
  console.log('PASS 弹窗直接开关自动分组；普通标签保留原位，关闭不退组');
  const limitSetting=settings.locator('#parallel-limit');
  const limitPopup=popupPage.locator('#parallel-limit');
  assert.equal(await limitSetting.inputValue(),'4');
  await limitPopup.selectOption('16');
  await until(async()=>await limitSetting.inputValue()==='16','控制台未同步弹窗设置');
  await settings.reload();
  await settings.locator('#parallel-limit:enabled').waitFor();
  assert.equal(await limitSetting.inputValue(),'16');
  await limitSetting.selectOption('1');
  await until(async()=>await limitPopup.inputValue()==='1','弹窗未同步控制台设置');
  // 弹窗先同步设置，桥接随后收到新轮询。等新轮询就绪再中断后台，才能验证断线回执。
  await until(async()=>{
    const probe=new BridgeClient({client:'doctor'});
    try {
      await probe.connect();
      return probe.extensionOnline && probe.connectionHistory.lastPollLimit===1;
    } finally { probe.close(); }
  },'桥接未收到并发上限为 1 的新轮询');
  const failureStart = Date.now();
  const control = await browserContext.newCDPSession(settings);
  await control.send('ServiceWorker.enable');
  await control.send('ServiceWorker.stopAllWorkers');
  await until(async () => {
    try { await list(); return false; }
    catch (error) { return /EXTENSION_OFFLINE/.test(error.message); }
  },'终止隔离后台后桥接没有报告离线');
  console.log('离线现场：桥接 EXTENSION_OFFLINE；弹窗 ' + await popupPage.locator('#connection').innerText() + '；距停止后台 ' + (Date.now()-failureStart) + 'ms');
  await popupPage.waitForFunction(() => !document.querySelector('#connection').classList.contains('online'),null,{timeout:4500});
  console.log('断开后弹窗状态：'+await popupPage.locator('#connection').innerText());
  await popupPage.locator('#connection.online').waitFor({timeout:20000});
  assert.ok((await list()).tabs.some(page=>page.tabId===tabId));
  const diagnostic = new BridgeClient({client:'recovery-check'});
  try {
    await diagnostic.connect();
    const h=diagnostic.connectionHistory;
    assert.equal(h.lastPollLimit,1,'后台恢复时应继续使用已保存的并发上限');
    assert.ok(h.lastPollClosedAt && h.firstPollAfterCloseAt>=h.lastPollClosedAt);
    console.log('PASS 自动恢复，断开到首个新轮询 '+(h.firstPollAfterCloseAt-h.lastPollClosedAt)+'ms；恢复后原 MCP 可列页');
  } finally { diagnostic.close(); }
  // 模拟已暂停连接的后台启动，保留隔离测试配对，验证仅在失效时出现的快捷重连。
  await settings.evaluate(()=>chrome.storage.local.set({connectionPaused:true}));
  await control.send('ServiceWorker.stopAllWorkers');
  await control.detach();
  await popupPage.waitForFunction(async()=> (await chrome.storage.session.get('connection')).connection?.message==='已断开',null,{timeout:5000});
  await popupPage.locator('#connection.offline').waitFor({timeout:5000});
  assert.equal(await popupPage.locator('#connection').innerText(),'连接失效');
  await popupPage.locator('#reconnect').click();
  await popupPage.locator('#connection.online').waitFor({timeout:5000});
  assert.equal(await popupPage.locator('#reconnect').isVisible(),false);
  assert.ok((await list()).tabs.some(page => page.tabId === tabId));
  const pageCount=browserContext.pages().length;
  await target.locator('#note').fill('未保存的网申内容');
  await popupPage.locator('#controlled li').filter({hasNotText:'已选中'}).locator('.page-switch').click();
  assert.equal(await activeTab(),tabId);
  assert.equal(browserContext.pages().length,pageCount);
  assert.equal(await target.locator('#note').inputValue(),'未保存的网申内容');
  assert.equal((await call('snapshot',{})).fields.find(f=>f.selector==='#note').value,'');
  assert.equal(await chosen.count(),1);
  await Promise.all([target.reload(),second.reload()]);
  await popupPage.locator('#no-owner:visible').waitFor();
  assert.deepEqual(await layout(),grouped,'失去认领后仍须保留原组和位置');
  assert.equal((await list()).tabs.length,2);
  assert.equal(await popupPage.locator('.page-switch').count(),0);
  assert.equal(await popupPage.locator('#open-pages').count(),0);
  await second.evaluate(()=>{document.title='未认领的普通标签';});
  await select(tabId,targetUrl);
  await popupPage.locator('#controlled .page-switch').waitFor();
  assert.equal(await popupPage.locator('.page-switch').count(),1);
  assert.ok(!(await popupPage.locator('main').textContent()).includes('未认领的普通标签'));
  await client.call('tabs',{action:'select',tabId:secondId,expectedUrl:targetUrl},{tabId:secondId});
  await popupPage.getByText('未认领的普通标签',{exact:true}).waitFor();
  await popupPage.waitForFunction(() => {
    const rows = [...document.querySelectorAll('#controlled .session')].map(node => node.textContent);
    return new Set(rows).size === 2 && [...document.querySelectorAll('#controlled .operation')].every(label=>label.textContent==='已选中');
  });
  const firstGroup = await groupOf(tabId), secondGroup = await groupOf(secondId);
  assert.notEqual(firstGroup.color,secondGroup.color);
  assert.notEqual(firstGroup.title,secondGroup.title);
  const pageColor = page => page.evaluate(() => [...document.querySelectorAll('div')].find(el=>el.shadowRoot && el.style.getPropertyValue('--pbs-color'))?.style.getPropertyValue('--pbs-color'));
  assert.ok(await pageColor(target));
  assert.ok(await pageColor(second));
  assert.notEqual(await pageColor(target),await pageColor(second));
  console.log('PASS 两个会话独立分组和配色，重新认领只处理受控标签');
  const markToggle=popupPage.getByRole('switch',{name:'控制标记'});
  const markSetting=settings.locator('#marks');
  assert.equal(await markToggle.isChecked(),true);
  assert.equal(await markSetting.isChecked(),true);
  const marker=target.locator('.badge').filter({hasText:firstGroup.title});
  await marker.waitFor({timeout:3000});
  const pulse=()=>marker.locator('.lamp').evaluate(node=>getComputedStyle(node,'::after').animationName);
  await target.emulateMedia({reducedMotion:'no-preference'});
  assert.equal(await pulse(),'breathe');
  assert.equal(await marker.evaluate(node=>getComputedStyle(node).pointerEvents),'none');
  await target.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await pulse(),'none');
  await target.emulateMedia({reducedMotion:null});
  await markToggle.uncheck();
  await until(async()=>!await markSetting.isChecked() && !await pageColor(target) && !await pageColor(second),
    '关闭标记后，两张受控页面应同步移除边框和角标');
  await popupPage.reload();
  await popupPage.locator('#marks:enabled').waitFor();
  assert.equal(await markToggle.isChecked(),false);
  assert.equal(await popupPage.locator('#controlled li').count(),2);
  await call('status',{tabId,text:'正在核对网申信息'});
  assert.equal(await pageColor(target),undefined);
  await markSetting.check();
  await until(async()=>await markToggle.isChecked() && await pageColor(target) && await pageColor(second),
    '从控制台重新开启标记后，弹窗和受控页应同步恢复');
  assert.equal(await marker.count(),1);
  assert.equal(await marker.locator('.caption').textContent(),'正在核对网申信息');
  assert.equal((await groupOf(tabId)).id,firstGroup.id);
  assert.equal((await groupOf(secondId)).id,secondGroup.id);
  console.log('PASS 控制标记默认开启、两端开关同步、呼吸灯、减少动态效果和会话编号；关闭后保留认领和分组');
  await checkConcurrentTabs({call,client,target,second,tabId,secondId,targetUrl,until,limitPopup,popupPage});
  await limitSetting.selectOption('4');
  await until(async()=>await limitPopup.inputValue()==='4','恢复默认额度后弹窗未更新');
  await checkEmailFill({context:browserContext,popupPage,client,call});
  await second.close();
  await popupPage.waitForFunction(() => document.querySelectorAll('#controlled li').length===1 && !document.querySelector('main').textContent.includes('未认领的普通标签'));
  await popupPage.close();
  await select(tabId,targetUrl);
  async function restorePage() {
    await target.bringToFront();
    const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const tabTarget = targetInfos.find(item => item.url === target.url());
    assert.ok(tabTarget);
    await cdp.send('Extensions.triggerAction', { id, targetId: tabTarget.targetId });
    await settings.waitForFunction(() => {
      for (const view of chrome.extension.getViews({ type: 'popup' })) {
        const button = view.document.querySelector('#toggle:enabled');
        if (button?.textContent === '恢复此页' && !button.hidden) {
          button.click();
          return true;
        }
      }
      return false;
    }, null, { timeout: 10000 });
    await until(async () => (await list()).tabs.some(tab => tab.tabId === tabId), '工具栏恢复未反映在列页结果中');
    await settings.evaluate(() => chrome.extension.getViews({ type: 'popup' }).forEach(view => view.close()));
  }
  async function enableChromeUserScripts() {
    const permissions = await browserContext.newPage();
    try {
      await permissions.goto('chrome://extensions/?id=' + id);
      const toggle = permissions.locator('#allow-user-scripts cr-toggle');
      await toggle.waitFor();
      if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
      await permissions.locator('#allow-user-scripts cr-toggle[aria-pressed="true"]').waitFor();
    } finally { await permissions.close(); }
  }
  if (!jobfillRoot || process.env.PBS_JOBFILL_ENTRY === 'mcp') await enableChromeUserScripts();
  if (process.env.PBS_JOBFILL_ADAPTER) {
    process.env.PERSONAL_CHARMING_ROOT = project;
    const { connectBrowserBridge } = await import(pathToFileURL(path.resolve(process.env.PBS_JOBFILL_ADAPTER)).href);
    const runId = 'browser-smoke-' + process.pid;
    const jobfill = await connectBrowserBridge({ runId });
    try {
      assert.equal(jobfill.connectionMetadata.sessionId, 'jobfill:' + runId);
      const result = await jobfill.tabs({ action: 'list' });
      assert.ok(result.tabs.some(item => item.tabId === tabId && item.url === targetUrl));
    } finally { await jobfill.close(); }
  }
  if (jobfillRoot) {
    await target.reload();
    await checkJobfill({
      root: jobfillRoot, runtime, project, target, tabId, targetUrl, call,
      checkNoSubmit: async () => {
        assert.equal(submitRequests, 0);
        assert.equal(target.url(), targetUrl);
        assert.deepEqual(await target.evaluate(() => window.submitEvents), { clicks: 0, submits: 0 });
      },
      // 每条独立入口都从同一全新表单开始，文档重载会归还前一调用方的认领。
      renewGrant: () => target.reload(),
      enableLocalScripts: enableChromeUserScripts,
    });
  }
  await select(tabId, targetUrl);
  await assert.rejects(select(tabId, targetUrl + '?other'), /URL_MISMATCH/);
  await assert.rejects(client.call('tabs', { action: 'select', tabId, expectedUrl: targetUrl }, { tabId }),
    error => error.code === 'TAB_OCCUPIED');
  const snapshot = () => call('snapshot', { tabId });
  const before = await snapshot();
  const selectors = before.fields.map(item => item.selector);
  assert.ok(selectors.includes('#nickname') && selectors.includes('#note') && !selectors.includes('#password'));
  const fields = [{ selector: '#nickname', value: '本地样例' }, { selector: '#note', value: 'Smoke 42' }];
  const filled = await call('fill', { tabId, fields });
  assert.deepEqual(filled.fields.map(({ selector, value }) => ({ selector, value })), fields);
  const after = await snapshot();
  for (const field of fields) {
    assert.equal(after.fields.find(item => item.selector === field.selector)?.value, field.value);
    assert.equal(await target.locator(field.selector).inputValue(), field.value);
  }
  {
    // 先在没有任何 PBS 站点例外的情况下验证普通表单的真实点击。
    await target.locator('#show').evaluate(el => el.addEventListener('click', event => { el.dataset.trusted = String(event.isTrusted); }, { once: true }));
    await call('click', { tabId, selector: '#show' });
    assert.equal(await target.locator('#show').getAttribute('data-trusted'), 'true');
    const permissions = await browserContext.newPage();
    try {
      await permissions.goto('chrome-extension://' + id + '/site-access.html');
      await permissions.locator('#url').fill(targetUrl);
      await permissions.locator('#debug').uncheck();
      await permissions.locator('#allow').click();
      await permissions.locator('#sites').filter({ hasText: new URL(targetUrl).origin }).waitFor();
      const ordinaryKey = await call('key', { tabId, selector:'#note', key:'ArrowLeft' });
      assert.equal(ordinaryKey.trusted,false);
      await permissions.locator('#debug').check();
      for (const option of ['network', 'post', 'downloads']) {
        const checkbox = permissions.locator('#' + option);
        assert.equal(await checkbox.isChecked(), false);
        await checkbox.check();
      }
      await permissions.locator('#allow').click();
      await permissions.locator('#sites').filter({ hasText: new URL(targetUrl).origin }).waitFor();
    } finally { await permissions.close(); }
    await checkAdvanced({ call, target, tabId, runtime });
    const networkChecks = await checkDataTools({ call, target, tabId, runtime, targetUrl, context: browserContext });
    console.log('PASS 真实 MCP 网络工具 · ' + networkChecks.join(' / '));
    await checkCreatedTab({ call, context: browserContext, targetUrl, until });
    await select(tabId, targetUrl);
  }
  const beforePause=await layout();
  await settings.locator('#grants li').filter({hasText:'会话选中'}).getByText('暂停此页').click();
  await until(async () => !(await list()).tabs.some(tab=>tab.tabId===tabId),'控制台暂停后仍能选用此页');
  assert.deepEqual(await layout(),beforePause,'暂停后不得挪动原标签');
  await assert.rejects(select(tabId, targetUrl), /NOT_AUTHORIZED|PERMISSION_DENIED/);
  await assert.rejects(call('fill', { tabId, fields: [{ selector: '#nickname', value: '暂停后的尝试' }] }), /NOT_AUTHORIZED|PERMISSION_DENIED/);
  assert.equal(await target.locator('#nickname').inputValue(), fields[0].value);
  await restorePage();
  await select(tabId, targetUrl);
  const old = await snapshot();
  const oldField = old.fields.find(field => field.selector === '#nickname');
  const attemptOld = () => call('fill', { tabId, snapshotId: old.snapshotId, fields: [{ ref: oldField.ref, text: '失效引用' }] });
  await target.reload();
  await until(async () => (await list()).tabs.some(t => t.tabId === tabId && t.url === targetUrl), '重载后的普通页面未重新列出');
  await select(tabId, targetUrl);
  await assert.rejects(attemptOld(), /STALE_SNAPSHOT|DOCUMENT_CHANGED/);
  assert.equal(await target.locator('#nickname').inputValue(), '');
  await target.goto(targetUrl + '?next');
  await until(async () => (await list()).tabs.some(t => t.tabId === tabId && t.url === target.url()), '导航后的新地址未列出');
  await select(tabId, target.url());
  await assert.rejects(attemptOld(), /STALE_SNAPSHOT|DOCUMENT_CHANGED/);
  assert.equal(await target.locator('#nickname').inputValue(), '');
  {
    await settings.close();
    const backgroundControl = await browserContext.newCDPSession(target);
    await backgroundControl.send('ServiceWorker.enable');
    await backgroundControl.send('ServiceWorker.stopAllWorkers');
    const coldStart = Date.now();
    await until(async () => {
      try { await list(); return false; }
      catch (error) { return /EXTENSION_OFFLINE/.test(error.message); }
    },'关闭视图终止后台后桥接未离线');
    await until(async () => {
      try { return (await list()).tabs.some(t => t.tabId === tabId); }
      catch (error) { if (/EXTENSION_OFFLINE/.test(error.message)) return false; throw error; }
    },'没有扩展页面打开时后台未恢复',45000);
    console.log('PASS 无弹窗、无控制台，后台终止后自动恢复列页 · '+((Date.now()-coldStart)/1000).toFixed(1)+' 秒');
    await backgroundControl.detach();
    assert.deepEqual((await list()).tabs.map(t => t.url), [target.url()]);
    const worker = browserContext.serviceWorkers().find(w => w.url().startsWith('chrome-extension://' + id));
    assert.ok(worker, '未找到正在运行的实际扩展');
    const workerStopped = worker.waitForEvent('close', { timeout: 10000 });
    const reloaded = await call('reload', {});
    assert.equal(reloaded.reloadRequested, true);
    await workerStopped;
    const began = Date.now();
    let lastTransient;
    await until(async () => {
      try { return Array.isArray((await list()).tabs); }
      catch (error) {
        if (/EXTENSION_OFFLINE|OUTCOME_UNKNOWN|QUEUE_TIMEOUT|CLIENT_TIMEOUT/.test(error.message)) {
          lastTransient = error.message;
          await sleep(500);
          return false;
        }
        throw error;
      }
    }, '逾一个扩展闹钟周期，重载后仍未恢复与原 MCP 的连接', 85000).catch(async error => {
      const installed = (await cdp.send('Extensions.getExtensions')).extensions.find(extension => extension.id === id);
      const running = browserContext.serviceWorkers().some(w => w.url().startsWith('chrome-extension://' + id));
      throw new Error(error.message + ' extensionEnabled=' + installed?.enabled + ' workerRunning=' + running + ' ' + lastTransient);
    });
    console.log('PASS 控制台关闭后正常调用、真实扩展重载并自动重连 · ' + ((Date.now() - began) / 1000).toFixed(1) + ' 秒');
    if ((process.env.PBS_JOBFILL_ENTRY || 'both') === 'both') {
      assert.deepEqual(toolNames.filter(name => !exercised.has(name)), [], '正式 MCP 目录仍有未经调用的工具');
      console.log('PASS 已核实 MCP 注册的 ' + toolNames.length + ' 个工具都收到成功回执');
    }
  }
  chromiumVersion = browserContext.browser().version();
} finally {
  try {
    if (mcp && mcp.exitCode === null && mcp.signalCode === null) {
      mcp.stdin.end();
      await mcpExit;
    }
    if (client) await client.close();
  } finally {
    try {
      if (browserContext) await browserContext.close();
    } finally {
      await relay?.close();
      await extension?.close();
      if (form.listening) await new Promise(resolve => form.close(resolve));
      await cleanRuntime();
    }
  }
}
console.log('PASS Chromium ' + chromiumVersion +
  ' | MCP 握手、安装级权限、默认列页、后台独占选页、快照、填写与 DOM 读回、控制台暂停与工具栏恢复、重载和改址后的旧引用无效' +
  (process.env.PBS_JOBFILL_ADAPTER ? '、Jobfill 连接与列页' : '') +
  (jobfillRoot ? '、已选 Jobfill 入口及零提交' : ''));
