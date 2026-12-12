// 独立验收登录提示与 ask 可选输入；只使用合成站点、临时桥接和隔离扩展。
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isolatedExtension } from './fixtures/isolated-extension.mjs';
import { startRelay } from '../src/relay.mjs';
import { BridgeClient } from '../src/lib/rpc.js';
import { createHandler } from '../src/tools.mjs';
import { CodexAssistance } from '../src/codex-assistance.mjs';

const { chromium } = await import(process.env.PBS_PLAYWRIGHT_MODULE
  ? pathToFileURL(path.resolve(process.env.PBS_PLAYWRIGHT_MODULE)).href : 'playwright');
const runtime = await mkdtemp(path.join(os.tmpdir(), 'pbs-assistance-smoke-'));
process.env.PBS_HOME = runtime;
process.env.PBS_PORT = '0';
process.env.PBS_NATIVE_CONNECT = 'off';
const html = `<!doctype html><meta charset="utf-8"><title>合成登录页</title>
<a href="/account" onclick="event.preventDefault()">单独导航栏登录</a><button id="show">显示登录框</button>
<input id="city" aria-label="出发城市"><main id="mount"></main><form hidden><input type="password"></form>
<script>
window.loginClicks=0;
document.addEventListener('click',e=>{if(e.target.innerText==='登录')window.loginClicks++});
document.querySelector('#show').onclick=()=>{const d=document.createElement('section');d.setAttribute('role','dialog');
d.innerHTML='<h2>登录</h2><input autocomplete="username" placeholder="手机号/邮箱"><input type="password" autocomplete="current-password"><button>登录</button><a class="icon-new-wechat" href="#wechat">微信登录</a><button id="dismiss">关闭</button>';
d.querySelector('#dismiss').onclick=()=>d.remove();document.querySelector('#mount').append(d);};
</script>`;
const server = http.createServer((_, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); });
let context, extension, relay, client;
async function until(check, message, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const result = await check(); if (result) return result; await new Promise(r => setTimeout(r, 100)); }
  throw new Error(message);
}
async function clickAX(page, role, name) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const node = await until(async () => (await cdp.send('Accessibility.getFullAXTree')).nodes
      .find(n => n.role?.value === role && n.name?.value === name), `无障碍树未找到 ${role} ${name}`);
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId });
    await page.mouse.click((model.content[0] + model.content[4]) / 2, (model.content[1] + model.content[5]) / 2);
  } finally { await cdp.detach(); }
}
async function axInput(page, name, value) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const node = await until(async () => (await cdp.send('Accessibility.getFullAXTree')).nodes
      .find(n => n.role?.value === 'textbox' && n.name?.value === name), `无障碍树未找到输入框 ${name}`);
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId });
    await page.mouse.click((model.content[0] + model.content[4]) / 2, (model.content[1] + model.content[5]) / 2);
    await page.keyboard.type(value);
  } finally { await cdp.detach(); }
}
async function axHas(page, role, name) {
  const cdp = await page.context().newCDPSession(page);
  try { return (await cdp.send('Accessibility.getFullAXTree')).nodes.some(n => n.role?.value === role && n.name?.value === name); }
  finally { await cdp.detach(); }
}
try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  relay = await startRelay({ home: runtime, port: 0 });
  extension = await isolatedExtension({ endpoint: relay.endpoint });
  context = await chromium.launchPersistentContext('', { executablePath: process.env.PBS_CHROMIUM_PATH || chromium.executablePath(),
    headless: true, ignoreDefaultArgs: ['--disable-extensions'], args: ['--enable-unsafe-extension-debugging'] });
  const cdp = await context.browser().newBrowserCDPSession();
  const blank = context.pages()[0]; await blank.goto('chrome://extensions');
  const mode = blank.locator('#devMode'); if (await mode.getAttribute('aria-pressed') !== 'true') await mode.click();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: extension.extensionPath });
  const page = await context.newPage(); await page.goto(url);
  const control = await context.newPage(); await control.goto(`chrome-extension://${id}/options.html`);
  await control.locator('#manual summary').click();
  await control.locator('#token').fill(relay.extensionKey);
  await control.locator('#connect').click();
  await control.locator('#status').filter({ hasText:'已连接' }).waitFor({timeout:12000});
  client = new BridgeClient({ client: 'assistance-smoke', sessionId: 'assistance-smoke', label: '合成验收' });
  await client.connect();
  const handler = createHandler(client);
  await handler({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  const grant = (await client.call('tabs',{action:'list'})).tabs.find(t=>t.url===url);
  const chosen = await handler({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'tabs',arguments:{action:'select',tabId:grant.tabId,expectedUrl:url}}});
  assert.equal(chosen.result.structuredContent.ownershipVerified,true);
  const ask = (args) => handler({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask', arguments: { tabId: grant.tabId, ...args } } })
    .then(reply => { assert.equal(reply.result?.isError, undefined); return reply.result.structuredContent; });
  const popup = await context.newPage(); await popup.goto(`chrome-extension://${id}/popup.html`);
  // 合成携程样式的相邻协议文字，拦截该测试地址，绝不向真实网站发送表单。
  const sampleURL='https://flights.ctrip.com/pbs-agreement-fixture';
  const sample=await context.newPage();
  await sample.route('**/*',route=>route.request().url()===sampleURL ?
    route.fulfill({contentType:'text/html; charset=utf-8',body:`
      <div class="lg_loginbox_modal"><h2>账号密码登录</h2><input type="password">
        <div class="agreement-list"><div class="checkbox-agreement">
          <input type="checkbox" id="checkboxAgreementInput"><label for="checkboxAgreementInput"></label>
        </div><div>阅读并同意携程的<a>服务协议</a>和<a>个人信息保护政策</a></div></div>
        <button id="login">登录</button>
      </div>
      <form><h2>注册</h2><input type="password">
        <label><input type="checkbox" required id="terms">我已阅读并同意《用户协议》和《隐私政策》</label>
        <label><input type="checkbox" id="optional">同意服务协议</label>
        <label><input type="checkbox" id="news">订阅营销短信</label>
        <label><input type="checkbox" required id="mixed">同意服务协议及隐私政策，并允许与第三方共享信息</label>
        <label><input type="checkbox" required id="renew">同意服务协议和自动续费</label>
        <label><input type="checkbox" required id="alias" aria-describedby="more">同意服务协议</label>
        <p id="more">授权自动扣款</p>
        <label><input type="checkbox" required id="agreementPayment">同意服务协议</label>
        <label><input type="checkbox" id="ordinary">显示帮助</label>
      </form>
      <label><input type="checkbox" required id="outside">同意服务协议</label>
      <script>window.loginClicks=0;document.querySelector('#login').onclick=()=>window.loginClicks++;</script>`}) : route.abort());
  await sample.goto(sampleURL);
  const sampleId=(await client.call('tabs',{action:'list'})).tabs.find(t=>t.url===sampleURL).tabId;
  const action=(method,params={})=>client.call(method,params,{tabId:sampleId});
  await action('tabs',{action:'select',tabId:sampleId,expectedUrl:sampleURL});
  const toggle=popup.getByRole('switch',{name:'自动同意基础协议'});
  await popup.locator('#basicAgreements:enabled').waitFor();
  assert.equal(await toggle.isChecked(),false);
  const checkbox='#checkboxAgreementInput';
  const check=selector=>action('fill',{fields:[{selector,check:true}]});
  const blocked=selector=>assert.rejects(check(selector),{code:'FIELD_UNAVAILABLE'});
  await blocked(checkbox);
  await assert.rejects(action('click',{selector:checkbox,real:true}),{code:'ACTION_BLOCKED'});
  await toggle.check();
  await popup.locator('#basicAgreements:enabled').waitFor();
  await popup.reload();
  await popup.locator('#basicAgreements:enabled').waitFor();
  assert.equal(await toggle.isChecked(),true);
  assert.equal(await sample.locator(checkbox).isChecked(),false);
  const snap=await action('snapshot');
  assert.deepEqual(snap.fields.filter(f=>f.basicAgreement).map(f=>f.selector),[checkbox,'#terms']);
  assert.equal((await check(checkbox)).fields[0].checked,true);
  assert.equal(await sample.locator(checkbox).isChecked(),true);
  await assert.rejects(action('click',{selector:checkbox}),{code:'ACTION_BLOCKED'});
  assert.equal((await action('click',{selector:'#terms',real:true})).checked,true);
  for(const selector of ['#optional','#news','#mixed','#renew','#alias','#agreementPayment','#outside'])await blocked(selector);
  await sample.locator('.agreement-list').evaluate(row=>row.append('，同意接收营销信息'));
  await blocked(checkbox);
  await sample.locator('.agreement-list').evaluate(row=>row.lastChild.remove());
  await toggle.uncheck();
  await popup.locator('#basicAgreements:enabled').waitFor();
  const ref=snap.fields.find(f=>f.selector===checkbox).ref;
  await assert.rejects(action('fill',{snapshotId:snap.snapshotId,fields:[{ref,check:true}]}),{code:'FIELD_UNAVAILABLE'});
  assert.equal(await sample.locator(checkbox).isChecked(),true);
  assert.equal((await check('#ordinary')).fields[0].checked,true);
  assert.equal(await sample.evaluate(()=>window.loginClicks),0);
  await sample.evaluate(()=>{
    document.body.innerHTML='<header><span class="tl_nfes_home_header_login_title_name_demo tl_vip_demo">测试会员</span></header>';
  });
  const member=(await action('snapshot')).login;
  assert.equal(member?.state,'account_visible');
  assert.ok(!JSON.stringify(member).includes('测试会员'));
  await sample.locator('header').evaluate(el=>el.hidden=true);
  assert.equal((await action('snapshot')).login,undefined);
  await sample.close();
  await until(async()=>await popup.locator('.operation').count()===1,'测试页面未清理');
  await client.call('tabs',{action:'select',tabId:grant.tabId,expectedUrl:url},{tabId:grant.tabId});
  console.log('PASS 协议默认关闭、记住选择、登录注册场景、拒绝混合授权、旧引用和普通控件');
  await page.locator('#show').waitFor();
  await page.locator('a').click();
  await page.waitForTimeout(350);
  assert.equal(await popup.locator('.operation').innerText(), '已选中', '单独导航链接或隐藏登录框不应弹出待登录提示');

  await page.locator('#show').click();
  await until(async () => await popup.locator('.operation').filter({ hasText: '待登录' }).count() > 0,
    '动态登录对话框没有触发待登录提示');
  assert.ok(await page.locator('[role=dialog]').isVisible());
  const label='回复助手（选填）';
  const guidance='可以通过微信登录';
  const ax=await context.newCDPSession(page);
  const replyField=async()=> (await ax.send('Accessibility.getFullAXTree')).nodes.find(n=>n.role?.value==='textbox'&&n.name?.value===label);
  await clickAX(page,'textbox',label);
  assert.ok(!(await replyField()).value?.value);
  await page.keyboard.press('Shift+Tab');
  assert.ok(!(await replyField()).value?.value);
  await clickAX(page,'textbox',label);
  await page.keyboard.press('Tab');
  assert.equal((await replyField()).value.value,guidance);
  assert.equal(await popup.locator('.operation').innerText(),'待登录');
  await page.keyboard.insertText('，请切换');
  await page.keyboard.press('Tab');
  assert.equal((await replyField()).value.value,guidance+'，请切换');
  assert.ok(!(await replyField()).properties.some(p=>p.name==='focused'&&p.value.value));
  await clickAX(page,'textbox',label);
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText(guidance);
  await clickAX(page,'button','发送回复');
  await until(async()=>await popup.locator('.operation').innerText()==='已回复','未显示等待助手读取');
  assert.equal(await page.locator('[role=dialog] input[autocomplete=username]').inputValue(),'');
  assert.equal(await page.locator('[role=dialog] input[type=password]').inputValue(),'');
  assert.equal(await page.evaluate(()=>window.loginClicks),0);
  const invoke=(name,args={})=>handler({ jsonrpc:'2.0',id:4,method:'tools/call',
    params:{name,arguments:{tabId:grant.tabId,...args}} });
  const state=await control.evaluate(()=>chrome.storage.session.get(null));
  assert.ok(!JSON.stringify(state).includes(guidance),'没有必要持久化用户正文');
  const other=await new BridgeClient({client:'other'}).connect();
  try{
    const list=await other.call('tabs',{action:'list'});
    assert.ok(!JSON.stringify(list).includes(guidance));
    assert.equal(list.tabs.find(t=>t.tabId===grant.tabId).assistance,undefined);
    await assert.rejects(other.call('snapshot',{},{tabId:grant.tabId}),{code:'TAB_OCCUPIED'});
  }finally{other.close();}
  assert.match((await invoke('type',{selector:'#city',text:'旧任务内容'})).result.content[0].text,/USER_REPLIED/);
  assert.equal(await page.locator('#city').inputValue(),'');
  assert.equal((await invoke('snapshot')).result.structuredContent.userReply,guidance);
  assert.equal((await invoke('snapshot')).result.structuredContent.userReply,undefined);
  await page.locator('#dismiss').click();
  await until(async () => await popup.locator('.operation').filter({ hasText: '待登录' }).count() === 0,
    '登录框移除后待登录状态未清除');
  assert.equal(await page.locator('[role=dialog]').count(),0);

  const pending=ask({prompt:'请在网站完成登录，或告诉助手换一种方式。',title:'PBS · 携程需要你登录',suggestion:guidance,focus:false,timeout:12000});
  await axInput(page,label,'123456');
  await clickAX(page,'button','发送回复');
  await until(async()=>await axHas(page,'StaticText','请只发送操作建议，个人信息和验证码请在原网站输入。'),'敏感回复未提醒');
  await clickAX(page,'textbox',label);
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Tab');
  assert.equal((await replyField()).value.value,guidance);
  await clickAX(page,'button','发送回复');
  const reply=await pending;
  assert.equal(reply.state,'replied');
  assert.equal(reply.reply,guidance);
  const second=ask({prompt:'请确认出发城市',title:'补充行程',focus:false,timeout:10000});
  await until(async()=>await axHas(page,'button','完成'),'未显示完成操作');
  await clickAX(page,'textbox',label);
  await page.keyboard.press('Tab');
  assert.ok(!(await replyField()).value?.value);
  await page.locator('#city').fill('深圳');
  await clickAX(page,'button','完成');
  assert.equal((await second).state,'completed');
  assert.equal(await page.locator('#city').inputValue(),'深圳');
  const cancel=ask({prompt:'请在网页验证',focus:false,timeout:8000});
  await clickAX(page,'button','取消');
  assert.equal((await cancel).state,'cancelled');
  await page.locator('#show').click();
  await axInput(page,label,'请使用其他方式');
  await clickAX(page,'button','发送回复');
  await until(async()=>await popup.locator('.operation').innerText()==='已回复','回复未登记');
  const early=await ask({prompt:'请选择登录方式',focus:false,timeout:3500});
  assert.equal(early.state,'replied');
  assert.equal(early.reply,'请使用其他方式');
  await page.locator('#dismiss').click();
  await page.waitForTimeout(400);
  await page.locator('#show').click();
  await until(async()=>await axHas(page,'textbox',label),'再次登录没有重新出现');
  // 宿主没有开放回传端点时，仍然可以通过尚未结束的工具调用直接交回建议。
  const assist=new CodexAssistance(client,'');
  const interactive=createHandler(client,assist);
  await interactive({jsonrpc:'2.0',id:10,method:'initialize',params:{protocolVersion:'2025-11-25'}});
  const auto=interactive({jsonrpc:'2.0',id:11,method:'tools/call',params:{name:'snapshot',arguments:{tabId:grant.tabId}}});
  await until(async()=>await axHas(page,'button','完成'),'自动协助未接入正在执行的快照');
  await clickAX(page,'textbox',label);
  await page.keyboard.press('Tab');
  await clickAX(page,'button','发送回复');
  const returned=(await auto).result.structuredContent;
  assert.equal(returned.userReply,guidance);
  assert.equal(returned.assistance.state,'replied');
  assert.ok(returned.assistanceId);
  const observe=async()=> (await interactive({jsonrpc:'2.0',id:12,method:'tools/call',
    params:{name:'snapshot',arguments:{tabId:grant.tabId}}})).result.structuredContent;
  const loginAgain=async()=>{
    if(await page.locator('#dismiss').count())await page.locator('#dismiss').click();
    await page.waitForTimeout(380);
    await page.locator('#show').click();
    await until(async()=>await popup.locator('.operation').innerText()==='待登录','未显示登录提醒');
  };
  await loginAgain();
  const manual=observe();
  await until(async()=>await axHas(page,'button','完成'),'自动等待未启动');
  await clickAX(page,'button','自行处理');
  await clickAX(page,'button','我已处理');
  await until(async()=>await axHas(page,'StaticText','仍能看到登录或验证表单，请先在网页处理。'),'未拦住误确认');
  await page.locator('#dismiss').click();
  const change=(await manual).assistance;
  assert.equal(change.state,'page_changed');
  assert.equal(change.needsVerification,true);
  await loginAgain();
  const shortWait=async()=>{
    // 模拟 40 秒预算只剩 1.6 秒。使用真实中继、标签、弹窗和计时器。
    const result={};
    await assist.after({method:'snapshot',params:{},tabId:grant.tabId,result,started:Date.now()-38400});
    return result;
  };
  const timed=await shortWait();
  assert.equal(timed.status,'paused');
  assert.equal(timed.assistance.reason,'login_required');
  assert.equal(timed.assistance.tabId,grant.tabId);
  assert.equal(timed.assistance.site,'127.0.0.1');
  assert.equal(timed.assistance.resumeRequired,true);
  assert.equal(timed.assistance.tabPreserved,true);
  await until(async()=>await popup.locator('.operation').innerText()==='任务已暂停','工具栏未同步暂停状态');
  assert.equal(await axHas(page,'textbox',label),false);
  assert.equal(await axHas(page,'button','发送回复'),false);
  await clickAX(page,'button','我知道了');
  assert.match((await invoke('type',{selector:'#city',text:'不要重放'})).result.content[0].text,/TASK_PAUSED/);
  assert.match((await invoke('tabs',{action:'close'})).result.content[0].text,/TASK_PAUSED/);
  assert.equal(await page.locator('#city').inputValue(),'深圳');
  const resumed=await Promise.race([observe(),page.waitForTimeout(3000).then(()=>null)]);
  assert.equal(resumed?.assistance?.state,'review_required');
  assert.equal(resumed.assistance.blocker,'login');
  assert.equal((await observe()).assistance,undefined,'再次查看不能自动重等');
  await loginAgain();
  const expired=await ask({prompt:'请登录',focus:false,timeout:1200});
  assert.equal(expired.state,'paused');
  await page.locator('#dismiss').click();
  const checked=await observe();
  assert.equal(checked.assistance.state,'review_required');
  assert.equal(checked.assistance.blocker,null);
  assert.equal(await page.locator('#city').inputValue(),'深圳');
  assert.equal(await page.evaluate(()=>window.loginClicks),0);
  console.log('PASS 自行处理与复核、超时暂停、拦截旧指令、保留表单、两次快照不重等');

  // 可切换的登录面板不能先让宿主空等 40 秒。普通登录按钮和账号确认不应被自动点击。
  await loginAgain();
  await page.locator('[role=dialog]').evaluate(el=>{
    el.insertAdjacentHTML('beforeend','<button type="button" role="tab" aria-controls="fast" aria-selected="false">快捷登录</button>'+
      '<div role="tabpanel" id="fast" hidden>请在此确认账号</div><button>扫码登录</button>');
    el.querySelector('[role=tab]').onclick=e=>{
      e.target.setAttribute('aria-selected','true');
      document.querySelector('#fast').hidden=false;
    };
  });
  const opened={};
  await assist.after({method:'click',params:{},tabId:grant.tabId,result:opened,started:Date.now()-38400});
  assert.equal(opened.login?.action,'inspect_methods');
  const choice=await Promise.race([observe(),page.waitForTimeout(3000).then(()=>null)]);
  assert.equal(choice?.login?.action,'switch_method');
  assert.equal(choice.login.method,'quick');
  assert.equal(await page.locator('#fast').isVisible(),false);
  await client.call('click',{ref:choice.login.ref,snapshotId:choice.snapshotId},{tabId:grant.tabId});
  assert.equal(await page.locator('#fast').isVisible(),true);
  const ready=(await invoke('snapshot')).result.structuredContent.login;
  assert.equal(ready.action,'confirm_on_site');
  assert.equal(ready.ref,undefined);
  const quickWait=observe();
  await until(async()=>await axHas(page,'button','完成'),'快捷入口未保留本人确认');
  await clickAX(page,'textbox',label);
  await page.keyboard.press('Tab');
  assert.equal((await replyField()).value.value,'优先使用快捷登录，由我确认账号');
  await page.locator('[role=tab]').evaluate(el=>el.disabled=true);
  await page.waitForTimeout(400);
  assert.equal((await replyField()).value.value,'优先使用快捷登录，由我确认账号','切换建议不应覆盖用户草稿');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Tab');
  assert.equal((await replyField()).value.value,guidance);
  await page.evaluate(()=>{
    document.querySelector('[role=dialog]').remove();
    document.body.insertAdjacentHTML('afterbegin','<nav><button>退出登录</button></nav>');
  });
  const updated=await quickWait;
  assert.equal(updated.assistance.state,'page_changed');
  assert.equal(updated.login.state,'account_visible');
  assert.equal(updated.assistance.needsVerification,true);
  assert.equal((await observe()).login.state,'account_visible');
  assert.equal(await page.evaluate(()=>window.loginClicks),0);
  await page.locator('nav').evaluate(el=>el.remove());
  assert.equal((await observe()).login,undefined);
  await page.locator('#mount').evaluate(el=>{
    el.innerHTML='<form><h2>登录</h2><button hidden>快捷登录</button><button disabled>一键登录</button>'+
      '<button>同意协议并快捷登录</button><button>扫码登录</button><button id="fastForm">一键登录</button></form>';
  });
  const fastForm=(await invoke('snapshot')).result.structuredContent.login;
  assert.equal(fastForm?.method,'quick');
  assert.equal(fastForm.action,'confirm_on_site');
  assert.equal(fastForm.ref,undefined);
  await page.locator('#mount').evaluate(el=>el.replaceChildren());
  console.log('PASS 快捷面板免等待、本人确认、草稿保留、登录结果复核');

  // 只用拦截的静态文档验证微信独立窗口，不连接微信、不使用账号。
  const wxUrl='https://open.weixin.qq.com/connect/qrconnect';
  const wx=await context.newPage();
  await wx.route('**/*',route=>route.request().url()===wxUrl ? route.fulfill({
    contentType:'text/html; charset=utf-8',body:'<main><h1>使用微信快捷登录</h1><p>测试昵称</p>'+
      '<button id="confirm" onclick="this.remove()">微信快捷登录</button><button>使用其他头像、昵称或账号</button></main>'
  }):route.abort());
  await wx.goto(wxUrl);
  const wxId=(await client.call('tabs',{action:'list'})).tabs.find(t=>t.url===wxUrl).tabId;
  await until(()=>control.evaluate(async id=>(await chrome.tabs.get(id)).status==='complete',wxId),'微信测试页尚未就绪');
  const wxGrant=await client.call('tabs',{action:'select',tabId:wxId,expectedUrl:wxUrl},{tabId:wxId});
  assert.equal(wxGrant.ownershipVerified,true);
  const wxLogin=async()=> (await client.call('snapshot',{},{tabId:wxId})).login;
  await until(async()=>await axHas(wx,'textbox',label),'微信独立登录页未显示协助');
  const fast=await wxLogin();
  assert.equal(fast.method,'quick');
  assert.equal(fast.action,'confirm_on_site');
  assert.ok(!JSON.stringify(fast).includes('测试昵称'));
  assert.equal(await wx.locator('#confirm').count(),1);
  await wx.locator('main').evaluate(el=>el.innerHTML='<h1>使用微信扫一扫登录</h1><button>快捷登录</button>');
  assert.equal((await wxLogin()).action,'scan_on_site');
  await wx.locator('main').evaluate(el=>el.innerHTML='<h1>使用微信快捷登录</h1><button>快捷登录</button><button>快捷登录</button>');
  assert.equal((await wxLogin()).action,'choose_on_site');
  await wx.close();
  await ax.detach();
  console.log('PASS 微信独立窗口、扫码与多账号');
  assist.close();
  await page.waitForTimeout(400);
  await page.locator('#show').click();
  await until(async()=>await axHas(page,'textbox',label),'未重新挂载协助卡片');
  await client.call('tabs',{action:'release'});
  await until(async()=>!await axHas(page,'textbox',label),'释放后仍显示输入框');
  await until(async()=>!(await control.evaluate(async id=>(await chrome.storage.session.get('help:'+id))['help:'+id],grant.tabId)),'释放后求助状态未清理');
  console.log('PASS 登录提醒、Tab 建议与改写、原生焦点切换、自然语言回复、跨会话隔离、敏感输入拦截、完成、取消和释放');
} finally {
  if (client) await client.close();
  if (context) await context.close();
  await relay?.close(); await extension?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  for (const name of await readdir(runtime)) {
    assert.ok(['client.json','extension.key','extension.owner'].includes(name));
    await unlink(path.join(runtime, name));
  }
  await rmdir(runtime);
}
