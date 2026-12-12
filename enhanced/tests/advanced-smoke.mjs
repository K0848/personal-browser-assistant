import assert from 'node:assert/strict';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function checkConcurrentTabs({call,client,target,second,tabId,secondId,targetUrl,until,limitPopup,popupPage}) {
  // 等到第一个页面真正发出导航，再保持响应未完成。第二页要能先写入、读回并更新认领信息。
  const slowUrl=targetUrl+'?slow-navigation';
  const gate=Promise.withResolvers();
  let started=false;
  await target.route(slowUrl,async route=>{
    started=true;
    await gate.promise;
    await route.continue();
  });
  const other=(method,params)=>client.call(method,params,{tabId:secondId});
  const navigation=call('navigate',{tabId,url:slowUrl});
  try {
    await until(()=>started,'测试导航未发出');
    await popupPage.reload();
    await popupPage.locator('#controlled .busy').waitFor({timeout:4000});
    assert.equal(await popupPage.locator('#controlled .busy').count(),1);
    assert.equal(await popupPage.locator('#controlled .busy .operation').innerText(),'操作中');
    const writing=other('type',{selector:'#note',text:'第二个标签',expect:{value:'第二个标签'}});
    await new Promise(resolve=>setTimeout(resolve,150));
    assert.equal(await second.locator('#note').inputValue(),'','额度为 1 时，第二个任务应排队');
    await limitPopup.selectOption('2');
    const began=Date.now();
    await until(async()=>await second.locator('#note').inputValue()==='第二个标签','跨标签写入被慢导航阻塞',3000);
    assert.equal((await writing).trusted,true);
    await other('status',{text:'跨标签操作完成'});
    console.log('PASS 并发上限从 1 调到 2，首个页面尚未返回，第二个会话完成真实输入、读回和状态更新 · '+(Date.now()-began)+'ms');
  } finally {
    gate.resolve();
    assert.equal((await navigation).ownershipVerified,true);
    await target.unroute(slowUrl);
  }
  const grants=await target.context().serviceWorkers()[0].evaluate(async()=> (await chrome.storage.session.get('grants')).grants);
  await popupPage.locator('#controlled .busy').waitFor({state:'hidden',timeout:3000});
  assert.equal(grants[secondId].intent,'跨标签操作完成');
  assert.equal(grants[tabId].url,slowUrl);
  assert.notEqual(grants[tabId].owner,grants[secondId].owner);
  await call('navigate',{tabId,url:targetUrl});
  const [a,b]=await Promise.all([
    call('tabs',{action:'new',url:targetUrl+'?first'}),
    client.call('tabs',{action:'new',url:targetUrl+'?second'})
  ]);
  assert.ok(a.ownershipVerified && b.ownershipVerified && a.tabId!==b.tabId);
  const created=await target.context().serviceWorkers()[0].evaluate(async()=> (await chrome.storage.session.get('grants')).grants);
  assert.equal(created[a.tabId].owner,grants[tabId].owner);
  assert.equal(created[b.tabId].owner,grants[secondId].owner);
  assert.ok(created[a.tabId].selected && created[b.tabId].selected);
  assert.ok(!created[tabId].selected && !created[secondId].selected);
  await Promise.all([
    call('tabs',{action:'close',tabId:a.tabId}),
    client.call('tabs',{action:'close',tabId:b.tabId},{tabId:b.tabId})
  ]);
}

export async function checkEmailFill({context,popupPage,client,call}) {
  const loginUrl='https://login.example.invalid/test';
  const inboxUrl='https://mail.163.com/pbs-local-fixture';
  const login=await context.newPage();
  const inbox=await context.newPage();
  try {
    // 浏览器仅加载拦截生成的内存样例，任何其他网络请求都失败。
    await login.route('**/*',route=>route.request().url()===loginUrl ?
      route.fulfill({contentType:'text/html; charset=utf-8',body:
        '<title>测试招聘页</title><label>邮箱验证码<input id="emailCode"></label><label>短信验证码<input id="sms"></label>'}) : route.abort());
    await inbox.route('**/*',route=>route.request().url()===inboxUrl ?
      route.fulfill({contentType:'text/html; charset=utf-8',body:'<title>测试收件箱</title><p id="selection">045291</p>'}) : route.abort());
    await login.goto(loginUrl);
    await inbox.goto(inboxUrl);
    const pages=(await call('tabs',{action:'list'})).tabs;
    const tabId=pages.find(page=>page.url===loginUrl).tabId;
    const sourceId=pages.find(page=>page.url===inboxUrl).tabId;
    await call('tabs',{action:'select',tabId,expectedUrl:loginUrl});
    await inbox.bringToFront();
    await popupPage.reload();
    const button=popupPage.locator('#email-targets button').filter({hasText:'login.example.invalid'});
    await button.waitFor({timeout:3000});
    await button.click();
    await popupPage.locator('#email-result').filter({hasText:'只选中'}).waitFor({timeout:3000});
    await inbox.evaluate(()=>window.getSelection().selectAllChildren(document.querySelector('#selection')));
    await button.click();
    await popupPage.locator('#email-result').filter({hasText:'已填入'}).waitFor({timeout:3000});
    assert.equal(await login.locator('#emailCode').inputValue(),'045291');
    assert.equal(await login.locator('#sms').inputValue(),'');
    assert.ok(!(await popupPage.locator('body').innerText()).includes('045291'));
    assert.ok(!JSON.stringify(await call('snapshot',{tabId})).includes('045291'));
    await button.click();
    await popupPage.locator('#email-result').filter({hasText:'已有内容'}).waitFor({timeout:3000});
    await login.locator('#emailCode').evaluate(input=>input.closest('label').remove());
    await button.click();
    await popupPage.locator('#email-result').filter({hasText:'明确标为邮箱'}).waitFor({timeout:3000});
    assert.equal(await login.locator('#sms').inputValue(),'');
    await client.call('tabs',{action:'select',tabId:sourceId,expectedUrl:inboxUrl},{tabId:sourceId});
    await button.waitFor({state:'hidden',timeout:3000});
    console.log('PASS 合成邮箱选区、指定域名回填、拒绝跨会话及短信框、保留已有值、回执和快照无验证码');
  } finally {
    await inbox.close();
    await login.close();
  }
}

export async function checkAdvanced({ call, target, tabId, runtime }) {
  const summary = await call('read_text', { format: 'markdown' });
  assert.match(summary.text, /本地验收表单/);
  const found = await call('query', { selector: 'h1', html: true });
  assert.equal(found.rows[0].text, '本地验收表单');
  assert.match(found.rows[0].html, /<h1>/i);
  assert.equal((await call('eval', { expr: 'document.title' })).value, '本地验收表单');
  await call('click', { selector: '#show' });
  assert.equal(await target.locator('#explanation').isVisible(), true);
  assert.equal((await call('wait', { for: 'selector', value: '#explanation', timeout: 1000 })).matched, true);
  const quiet=await call('wait',{for:'idle',timeout:3500});
  assert.equal(quiet.observed,'network');
  assert.equal(quiet.matched,true);
  await target.locator('#note').evaluate(el => el.addEventListener('input', e => el.dataset.trusted = String(e.isTrusted), {once:true}));
  await call('type', { selector: '#note', text: '可信输入', clear: true });
  assert.equal(await target.locator('#note').getAttribute('data-trusted'), 'true');
  assert.equal(await target.locator('#note').inputValue(), '可信输入');
  await target.locator('#note').evaluate(el => el.addEventListener('keydown', e => el.dataset.lastKey = e.key, { once: true }));
  assert.equal((await call('key', { selector: '#note', key: 'ArrowLeft' })).trusted,true);
  assert.equal((await call('key', { selector: '#note', key: 'ArrowLeft', real:false })).trusted,false);
  assert.equal(await target.locator('#note').getAttribute('data-last-key'), 'ArrowLeft');
  const snapshot = await call('snapshot',{});
  const noteRef = snapshot.fields.find(field => field.selector === '#note').ref;
  await assert.rejects(call('type',{ref:noteRef,text:'过期引用',real:true}),/STALE_SNAPSHOT/);
  assert.equal(await target.locator('#note').inputValue(),'可信输入');
  // 页面聚焦事件把光标移到其他字段时，不得继续发送文字。
  const otherValue = await target.locator('#nickname').inputValue();
  await target.evaluate(()=>{
    const other = document.querySelector('#nickname');
    other.focus();
    document.querySelector('#note').addEventListener('focus',()=>other.focus(),{once:true});
  });
  await assert.rejects(call('type',{selector:'#note',text:'不能写错字段',real:true}),/FIELD_UNAVAILABLE/);
  assert.equal(await target.locator('#nickname').inputValue(),otherValue);
  const cleared = await call('type',{selector:'#note',text:'',clear:true,real:true,expect:{value:''}});
  assert.equal(cleared.trusted,true);
  assert.equal(cleared.verification.passed,true);
  assert.equal(await target.locator('#note').inputValue(),'');
  await assert.rejects(call('type',{selector:'#note',text:'写入',real:true,expect:{value:'不相符'}}),/EXPECTATION_FAILED/);
  assert.equal(await target.locator('#note').inputValue(),'写入');
  await call('select', { selector: '#region', value: '测试乙区' });
  assert.equal(await target.locator('#region').inputValue(), 'B');
  const scroll = await call('scroll', { to: 'bottom' });
  assert.ok(scroll.after > 0 && await target.evaluate(() => scrollY > 0));
  await call('scroll', { to: 'top' });
  const acted = await call('act', { steps: [{ do: 'type', selector: '#note', text: '批处理值', clear: true }],
    verify: [{ selector: '#note', value: '批处理值' }] });
  assert.equal(acted.verification.passed, true, acted.message);
  assert.equal(await target.locator('#note').inputValue(), '批处理值');

  const status = await call('status', { text: '本地验收进行中' });
  assert.equal(status.tabId, tabId);
  await target.getByText('本地验收进行中', { exact: true }).waitFor();
  async function capture(params, mimeType) {
    const imagePath = path.join(runtime, mimeType === 'image/png' ? 'screen.png' : 'screen.jpg');
    try {
      const meta = await call('screenshot', { ...params, savePath: imagePath });
      const bytes = await readFile(imagePath);
      assert.equal(meta.mimeType, mimeType);
      if (mimeType === 'image/png') assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      else assert.equal(bytes.subarray(0, 3).toString('hex'), 'ffd8ff');
      const size = await target.evaluate(async data => {
        const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
        const decoded = await createImageBitmap(new Blob([bytes]));
        try { return [decoded.width, decoded.height]; } finally { decoded.close(); }
      }, bytes.toString('base64'));
      assert.deepEqual(size, [meta.width, meta.height]);
      return meta;
    } finally { await unlink(imagePath).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
  const viewport = await target.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const observer = (await call('network', {})).observation;
  assert.equal(observer.active, true);
  const preview = await capture({}, 'image/jpeg');
  assert.equal(preview.scale, 0.6);
  assert.deepEqual([preview.width, preview.height], [Math.round(viewport.width * 0.6), Math.round(viewport.height * 0.6)]);
  const full = await capture({ full: true }, 'image/png');
  assert.deepEqual([full.width, full.height], [viewport.width, viewport.height]);
  assert.ok((await capture({ fullPage: true }, 'image/png')).height > viewport.height);
  const snap = await call('snapshot', {});
  const note = snap.fields.find(field => field.selector === '#note');
  const crop = await capture({ full: true, ref: note.ref, snapshotId: snap.snapshotId }, 'image/png');
  const box = await target.locator('#note').boundingBox();
  assert.deepEqual([crop.width, crop.height], [Math.round(box.width), Math.round(box.height)]);
  assert.ok(Math.abs(crop.viewportX - box.x) < 1 && Math.abs(crop.viewportY - box.y) < 1);
  assert.equal((await call('network', {})).observation.until, observer.until, '截图应归还同一个仍在运行的网络观察器');
  const attachment = path.join(runtime, 'synthetic.txt');
  await writeFile(attachment, '仅用于本地样例上传');
  const uploaded = await call('upload', { path: attachment, selector: '#attachment' });
  assert.equal(uploaded.verified, true);
  assert.equal(await target.locator('#attachment').evaluate(el => el.files[0].text()), '仅用于本地样例上传');

  // 通过 Chrome 无障碍树寻找封闭 Shadow DOM 内的按钮，再发送真实用户鼠标点击。
  const ask = call('ask', { title: '合成验收', prompt: '请取消本地表单操作', focus: false, timeout: 8000 });
  const pageCdp = await target.context().newCDPSession(target);
  try {
    const deadline = Date.now() + 6500;
    let cancel;
    while (!cancel && Date.now() < deadline) {
      const { nodes } = await pageCdp.send('Accessibility.getFullAXTree');
      cancel = nodes.find(n => n.role?.value === 'button' && n.name?.value === '取消');
      if (!cancel) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(cancel, '未找到真实用户取消按钮');
    const { model } = await pageCdp.send('DOM.getBoxModel', { backendNodeId: cancel.backendDOMNodeId });
    await target.mouse.click((model.content[0] + model.content[4]) / 2, (model.content[1] + model.content[5]) / 2);
  } finally { await pageCdp.detach(); }
  assert.equal((await ask).state, 'cancelled');
  await call('learnings', { domain: 'smoke.test', save: '合成网站示例' });
  assert.match((await call('learnings', { domain: 'smoke.test' })).text, /合成网站示例/);
  assert.ok((await call('learnings', {})).domains.includes('smoke.test'));
  console.log('PASS MCP 页面交互、act、60% JPEG、视口与整页 PNG、控件裁剪坐标、用户取消、状态、合成附件和独立笔记读回');
}

export async function checkCreatedTab({ call, context, targetUrl, until }) {
  const first = targetUrl + '?new';
  const next = targetUrl + '?navigated';
  const created = await call('tabs', { action: 'new', url: first, focus: false });
  assert.equal(created.ownershipVerified, true);
  const page = await until(async () => context.pages().find(page => page.url() === first), '未创建合成网页');
  assert.equal((await call('snapshot', {})).url, first);
  const navigated = await call('navigate', { url: next });
  await page.waitForURL(next);
  assert.equal(navigated.url, next);
  assert.equal(navigated.ownershipVerified, true);
  const note = navigated.fields.find(field => field.selector === '#note');
  assert.ok(navigated.snapshotId && navigated.meta.includes(navigated.snapshotId) && note.ref);
  await call('fill', { snapshotId: navigated.snapshotId, fields: [{ ref: note.ref, text: '导航快照直接填写' }] });
  assert.equal(await page.locator('#note').inputValue(), '导航快照直接填写');
  // 导航后的新文档默认可见，原会话仍能核验，并关闭其创建的标签。
  const list = (await call('tabs', { action: 'list' })).tabs;
  assert.ok(list.some(t => t.tabId === created.tabId && t.url === next));
  await call('tabs', { action: 'select', tabId: created.tabId, expectedUrl: next });
  assert.equal((await call('snapshot', {})).url, next);
  const closed = await call('tabs', { action: 'close', tabId: created.tabId });
  assert.equal(closed.closed, true);
  await assert.rejects(call('fill',{fields:[{selector:'#note',text:'不能写回其他标签页'}]}),/请先明确选页/);
  // 重定向只返回观察到的地址；重新明确选中后仍能关闭本会话所建的标签。
  const redirectSource=targetUrl+'?redirect-source', destination=targetUrl+'?redirect-result';
  await assert.rejects(call('tabs',{action:'new',url:redirectSource}), error=>{
    const receipt=JSON.parse(error.message);
    return receipt.navigationStatus==='redirected' && receipt.url===destination && receipt.ownershipVerified===false;
  });
  const redirected=(await call('tabs',{action:'list'})).tabs.find(tab=>tab.url===destination);
  assert.ok(redirected);
  const selected=await call('tabs',{action:'select',tabId:redirected.tabId,expectedUrl:destination});
  assert.equal(selected.ownershipVerified,true);
  assert.equal((await call('tabs',{action:'close',tabId:redirected.tabId})).closed,true);
  await until(async () => page.isClosed(), '真实标签未关闭');
  console.log('PASS 后台新页、默认标签、改址、核验新文档和实际关闭');
}
