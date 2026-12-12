// 直接验证已安装 MV3 扩展的 scripting 执行器。使用空临时配置和拦截的回环页面，不启动中继。
import assert from "node:assert/strict";
import {pathToFileURL} from "node:url";
import path from "node:path";
import {isolatedExtension} from "./fixtures/isolated-extension.mjs";

const library = process.env.PBS_PLAYWRIGHT_MODULE;
const {chromium} = await import(library ? pathToFileURL(path.resolve(library)).href : "playwright");
const isolated = await isolatedExtension({endpoint:"http://127.0.0.1:17324"});
const extension = isolated.extensionPath;
let context;
try {
  context = await chromium.launchPersistentContext("",{
  headless:true,executablePath:process.env.PBS_CHROMIUM_PATH || chromium.executablePath(),
  args:["--disable-extensions-except=" + extension,"--load-extension=" + extension],ignoreDefaultArgs:["--disable-extensions"]
  });
  const url = "http://127.0.0.1:17324/form";
  await context.route("http://127.0.0.1:1732*/**", route => {
    const target = new URL(route.request().url());
    const html = target.pathname === "/form" ?
      '<input id="outer"><iframe src="/inner"></iframe><iframe src="http://127.0.0.1:17325/foreign"></iframe>' :
      target.pathname === "/inner" ? '<input id="inner"><div role="textbox" contenteditable="plaintext-only" id="bio"></div><select multiple id="skills"><option value="x">X</option><option value="y">Y</option></select>' :
      '<input id="foreign">';
    return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
  });
  const page = await context.newPage();
  await page.goto(url);
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const app = await context.newPage();
  await app.goto("chrome-extension://" + new URL(worker.url()).host + "/options.html");
  await app.evaluate(async url => {
    const [tab] = await chrome.tabs.query({url});
    const [entry] = await chrome.scripting.executeScript({target:{tabId:tab.id},func:() => location.href});
    const grant = {tabId:tab.id,documentId:entry.documentId,url,owner:"test",binding:"isolated-test"};
    await chrome.storage.session.set({grants:{[tab.id]:grant}});
    const {runPageJob} = await import(chrome.runtime.getURL("frames.js"));
    window.fixtureCall = (method,params) => runPageJob({method,params,sessionId:"test"},grant,url);
  },url);
  const run = (method,params = {}) => app.evaluate(async ([method,params]) => {
    try { return {result:await window.fixtureCall(method,params)}; }
    catch (error) { return {error:{code:error.code,message:error.message}}; }
  },[method,params]);
  const captured = await run("snapshot");
  assert.ok(captured.result,JSON.stringify(captured));
  const snapshot = captured.result;
  const target = id => snapshot.fields.find(item => item.selector === "#" + id)?.ref;
  assert.match(target("inner"),/@f1$/);
  assert.equal(target("foreign"),undefined);
  assert.equal(snapshot.unavailableFrames,1);
  assert.match(snapshot.text,/@f1/);
  assert.ok(snapshot.meta.includes(snapshot.snapshotId));
  const scoped = data => ({snapshotId:snapshot.snapshotId,...data});
  let res = await run("fill",scoped({fields:[{ref:target("outer"),text:"A"},{ref:target("inner"),text:"B"}]}));
  assert.deepEqual(res.result?.fields.map(item => item.value),["A","B"],JSON.stringify(res));
  res = await run("type",scoped({ref:target("bio"),text:"Plain text",expect:{value:"Plain text"}}));
  assert.equal(res.result?.verification.passed,true,JSON.stringify(res));
  res = await run("select",scoped({ref:target("skills"),values:["Y","X"]}));
  assert.deepEqual(res.result?.fields[0].value,["x","y"],JSON.stringify(res));
  const inner = page.frame({url:"http://127.0.0.1:17324/inner"});
  await page.locator("iframe").first().evaluate(node => node.hidden = true);
  res = await run("type",scoped({ref:target("bio"),text:"hidden"}));
  assert.equal(res.error?.code,"DOCUMENT_CHANGED");
  await page.locator("iframe").first().evaluate(node => node.hidden = false);
  await page.evaluate(() => {
    window.writes = 0;
    document.querySelector("#outer").addEventListener("input", () => {
      window.writes++;
      const node = document.querySelector("iframe").contentDocument.querySelector("#inner");
      node.replaceWith(node.cloneNode());
    });
  });
  res = await run("fill",scoped({fields:[{ref:target("outer"),text:"once"},{ref:target("inner"),text:"lost"}]}));
  assert.equal(res.error?.code,"PARTIAL_FILL",JSON.stringify(res));
  assert.equal(await page.evaluate(() => window.writes),1);
  res = await run("fill",scoped({fields:[{ref:target("outer"),text:"unexpected"},{ref:target("inner"),text:"wrong"}]}));
  assert.ok(res.error);
  assert.equal(await page.locator("#outer").inputValue(),"once");
  assert.equal(await page.evaluate(() => window.writes),1);
  await inner.goto(inner.url());
  res = await run("type",scoped({ref:target("bio"),text:"no"}));
  assert.equal(res.error?.code,"DOCUMENT_CHANGED",JSON.stringify(res));
  assert.equal((await run("wait",{for:"idle"})).error.code,"NETWORK_IDLE_UNAVAILABLE");
  assert.equal((await run("wait",{for:"dom_idle"})).result.matched,false);
  await new Promise(resolve => setTimeout(resolve,350));
  assert.equal((await run("wait",{for:"dom_idle"})).result.matched,true);
  await page.evaluate(() => { const div=document.createElement("div");div.style.height="6000px";document.body.append(div); });
  const scroll = await run("scroll",{times:3,wait:0});
  assert.equal(scroll.result.completed,3);
  assert.ok(scroll.result.moved);
  const site = await context.newPage();
  await site.goto("chrome-extension://" + new URL(worker.url()).host + "/site-access.html");
  const foreignUrl = "http://127.0.0.1:17325";
  await site.locator("#url").fill(foreignUrl);
  async function grantSite() {
    await site.locator("#frames").check();
    await site.locator("#allow").click();
    await site.locator("#sites li").filter({hasText:foreignUrl}).waitFor({timeout:8000});
  }
  await grantSite();
  const cross = await run("snapshot");
  assert.ok(cross.result, JSON.stringify(cross));
  const foreign = cross.result.fields.find(field => field.selector === "#foreign");
  assert.match(foreign?.ref || "",/@f\d+$/,JSON.stringify(cross));
  const crossParams = {ref:foreign.ref,snapshotId:cross.result.snapshotId};
  const filled = await run("type",{...crossParams,text:"Authorized"});
  assert.equal(filled.result?.fields[0].value,"Authorized",JSON.stringify(filled));
  async function topGrant(values) {
    await app.evaluate(async values => {
      const {grants} = await chrome.storage.session.get("grants");
      Object.assign(Object.values(grants)[0],values);
      await chrome.storage.session.set({grants});
    },values);
  }
  await topGrant({owner:"different-session"});
  assert.equal((await run("type",{...crossParams,text:"wrong"})).error?.code,"NOT_OWNER");
  await topGrant({owner:"test",siteGranted:true});
  assert.equal((await run("type",{...crossParams,text:"Default top site"})).result?.fields[0].value,"Default top site");
  const pauseKey=await app.evaluate(async()=> "skipSite:"+Object.keys((await chrome.storage.session.get("grants")).grants)[0]);
  await app.evaluate(key=>chrome.storage.session.set({[key]:true}),pauseKey);
  assert.equal((await run("type",{...crossParams,text:"paused"})).error?.code,"PERMISSION_DENIED");
  await app.evaluate(key=>chrome.storage.session.remove(key),pauseKey);
  await site.locator("#block").click();
  await site.locator("#sites li").filter({hasText:"已停用"}).waitFor();
  assert.equal((await run("type",{...crossParams,text:"blocked child"})).error?.code,"PERMISSION_DENIED");
  await site.locator("#reset").click();
  await site.locator("#sites li").filter({hasText:foreignUrl}).waitFor({state:"detached"});
  assert.equal((await run("type",{...crossParams,text:"wrong"})).error?.code,"PERMISSION_DENIED");
  await grantSite();
  assert.equal((await run("type",{...crossParams,text:"wrong"})).error?.code,"PERMISSION_DENIED");
  const renewed = (await run("snapshot")).result;
  const nextRef = renewed.fields.find(field => field.selector === "#foreign").ref;
  const child = page.frame({url:foreignUrl + "/foreign"});
  assert.equal(await child.locator("#foreign").inputValue(),"Default top site");
  await child.goto(child.url());
  assert.equal((await run("type",{snapshotId:renewed.snapshotId,ref:nextRef,text:"wrong"})).error?.code,"DOCUMENT_CHANGED");
  console.log("PASS installed MV3 frame refs, exact origin grant and revocation, navigation invalidation, mixed fill preflight, plaintext editor, multi-select, DOM idle, repeated scroll");
} finally {
  if(context)await context.close();
  await isolated.close();
}
