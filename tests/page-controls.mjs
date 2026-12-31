// 使用与 browser-smoke 相同的外置 Playwright，只在临时 Chromium 中加载合成网页。
import assert from "node:assert/strict";
import {pathToFileURL} from "node:url";
import path from "node:path";
import {operateOnPage} from "../extension/page.js";

const library = process.env.PBS_PLAYWRIGHT_MODULE;
const {chromium} = await import(library ? pathToFileURL(path.resolve(library)).href : "playwright");
const browser = await chromium.launch({executablePath: process.env.PBS_CHROMIUM_PATH || chromium.executablePath()});
try {
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({contentType:"text/html; charset=utf-8",body:[
    '<main><h1>Draft</h1><article class="record" data-secret="PRIVATE-ATTR"><h2>Engineering</h2>',
    '<a href="/details">Details</a><span hidden>PRIVATE-TEXT</span><input type="password" value="PRIVATE-FIELD"></article>',
    '<ul><li>One</li><li>Two</li></ul><label>Name<input id="name"></label>',
    '<label><input type="checkbox" id="news">News</label><label><input type="checkbox" id="consent">Accept terms</label>',
    '<div id="department" role="combobox" class="ui-dropdown"><span class="ui-dropdown-label">请选择</span></div>',
    '<button type="button" id="details">Show details</button><p id="notice" hidden>Ready</p>',
    '<button type="button" id="plain">查看历史记录</button><button type="button" id="history">查看已提交记录</button>',
    '<button type="button" id="apply">最终提交申请</button><button type="button" id="combined">查看已提交记录并提交申请</button>',
    '<a href="/submit-application" id="conflict">查看已提交记录</a>',
    '<button type="submit" id="final">Submit</button>',
    '<form id="draftform" action="/save-draft"><button id="save">保存草稿</button></form>',
    '<form action="/submit-application"><button id="misleading">下一步</button></form></main>'
  ].join("")}));
  await page.goto("http://fixture.test/");
  await page.addScriptTag({content:"window.testOperation = (" + operateOnPage.toString() + ");"});
  await page.evaluate(() => {
    document.querySelector("#details").onclick = () => { document.querySelector("#notice").hidden = false; };
    window.events = [];
    document.querySelector("#name").addEventListener("keydown", event => window.events.push([event.key,event.isTrusted,event.ctrlKey]));
  });
  const run = (method, params = {}) => page.evaluate(([method,params]) =>
    window.testOperation(method,location.href,params,"test-session","test-snapshot"),[method,params]);
  const {result:snapshot} = await run("snapshot");
  const ref = snapshot.fields.find(field => field.selector === "#news").ref;
  assert.equal(snapshot.fields.some(field => field.selector === "#consent"),false);
  assert.equal(snapshot.fields.find(field => field.selector === "#department").directFillSupported,false);
  assert.equal((await run("query",{readback:true,selector:"#department"})).result.value,"");
  assert.equal((await run("fill",{snapshotId:snapshot.snapshotId,fields:[{ref,check:true}]})).result.fields[0].checked,true);
  assert.equal((await run("click",{find:{role:"checkbox",name:"News"},expect:{checked:false}})).result.verification.passed,true);
  assert.ok((await run("fill",{fields:[{selector:"#consent",check:true}]})).error);
  assert.ok((await run("click",{selector:"#final"})).error);
  await page.evaluate(()=>{
    window.historyClicks=[];
    for (const button of document.querySelectorAll('#plain,#history,#apply,#combined,#conflict')) {
      button.addEventListener('click', event => {
        event.preventDefault();
        window.historyClicks.push(button.id);
      });
    }
  });
  for (const selector of ["#plain","#history"]) assert.ok((await run("click",{selector})).result,selector);
  for (const selector of ["#apply","#combined","#conflict"]) assert.equal((await run("click",{selector})).error?.code,"ACTION_BLOCKED",selector);
  assert.deepEqual(await page.evaluate(()=>window.historyClicks),["plain","history"]);
  await page.evaluate(()=>{document.querySelector('#draftform').onsubmit=e=>{e.preventDefault();document.querySelector('#draftform').dataset.saved='yes';};});
  assert.ok((await run("click",{selector:"#save"})).result);
  assert.equal(await page.locator('#draftform').getAttribute('data-saved'),'yes');
  assert.ok((await run("click",{selector:"#misleading"})).error);
  const {result:doc} = await run("read_text",{format:"markdown"});
  assert.match(doc.text,/# Draft/);
  assert.match(doc.text,/\[Details\]\(<http:\/\/fixture.test\/details>\)/);
  assert.match(doc.text,/- One/);
  const {result:query} = await run("query",{selector:"article",html:true,extract:{title:"h2",link:"a@href"}});
  assert.deepEqual(query.rows[0].extracted,{title:"Engineering",link:"http://fixture.test/details"});
  assert.match(query.rows[0].html,/<h2>Engineering<\/h2>/);
  assert.doesNotMatch(doc.text + query.rows[0].html,/PRIVATE/);
  assert.equal((await run("query",{selector:"article",extract:{secret:"@data-secret"}})).error.code,"ATTRIBUTE_BLOCKED");
  assert.equal((await run("click",{selector:"#details",expect:{appears:"#notice"}})).result.verification.passed,true);
  assert.equal((await run("type",{selector:"#name",text:"Ada",expect:{value:"Ada"}})).result.verification.passed,true);
  assert.equal((await run("type",{selector:"#name",text:"Ada",expect:{value:"Different"}})).error.code,"EXPECTATION_FAILED");
  assert.equal((await run("key",{selector:"#name",key:["ArrowDown","ctrl+a"]})).result.trusted,false);
  assert.deepEqual(await page.evaluate(() => window.events),[["ArrowDown",false,false],["a",false,true]]);
  assert.equal((await run("key",{selector:"#name",key:["Tab","Enter"]})).error.code,"UNSUPPORTED_KEY");
  assert.equal(await page.evaluate(() => window.events.length),2);
  await page.evaluate(() => document.querySelector("#news").replaceWith(document.querySelector("#news").cloneNode()));
  assert.ok((await run("fill",{snapshotId:snapshot.snapshotId,fields:[{ref,check:true}]})).error);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', [
      '<form><label><input type="radio" name="team" checked>甲</label><input id="one" type="radio" name="team"></form>',
      '<form><label><input type="radio" name="team" checked>乙</label><input id="two" type="radio" name="team"></form>',
      '<label hidden><input type="radio" name="team" checked>不可见</label><input id="three" type="radio" name="team">',
      '<input type="radio" checked><input id="four" type="radio">'
    ].join(""));
  });
  const radioFields=(await run("snapshot")).result.fields;
  for (const [id, expected] of [["one","甲"],["two","乙"],["three",""],["four",""]]) {
    const field=radioFields.find(item=>item.selector==="#"+id);
    assert.equal(field.value,expected);
    assert.equal(field.currentValue,expected);
  }
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", [
      '<div class="editor-kit-editor-container"><div id="intro" class="zone-container editor-kit-container" contenteditable="true"><p><span>旧简介</span></p></div></div>',
      '<div class="editor-kit-editor-container"><div id="secret" class="zone-container editor-kit-container" contenteditable="true" aria-label="验证码"><span>PRIVATE</span></div></div>',
      '<div id="unknown" contenteditable="true"><span>不支持</span></div>',
      ...["请选择自主声明","发布","请选择支付方式","内容由AI生成"].map((s,i) =>
        '<div id="pick'+i+'" class="selectBox-test"><div class="selectText-test">'+s+'</div><span class="chevron-test"></span></div>')
    ].join(""));
    document.querySelector("#pick0").onclick = () => { document.querySelector("#pick0").dataset.open = "yes"; };
    document.querySelector("#intro").oninput = e => { e.currentTarget.dataset.trusted = String(e.isTrusted); };
  });
  const draft = (await run("snapshot")).result;
  const editor = draft.fields.find(item=>item.selector==="#intro");
  assert.equal(editor?.currentValue,"旧简介");
  assert.equal(editor.directFillSupported,false);
  assert.ok(!draft.fields.some(item=>["#secret","#unknown"].includes(item.selector)));
  const chooser = draft.elements.find(item=>item.selector==="#pick0");
  assert.equal(chooser?.name,"请选择自主声明");
  assert.ok(draft.elements.some(item=>item.selector==="#pick3"));
  assert.ok((await run("click",{ref:chooser.ref,snapshotId:draft.snapshotId})).result.dispatched);
  assert.equal(await page.locator("#pick0").getAttribute("data-open"),"yes");
  for (const selector of ["#pick1","#pick2","#pick0 .selectText-test"])
    assert.equal((await run("click",{selector})).error.code,"ACTION_BLOCKED");
  assert.ok((await run("fill",{fields:[{selector:"#intro",value:"误写"}]})).error);
  assert.ok((await run("type",{selector:"#intro",text:"误写"})).error);
  assert.equal(await page.locator("#intro span").innerText(),"旧简介");
  const prepareIntro = selector => page.evaluate(selector=>window.testOperation("type",location.href,
    {selector,text:"新简介",real:true,clear:true},"test-session",null,0,"prepareTrusted"),selector);
  assert.ok((await prepareIntro("#secret")).error);
  assert.ok((await prepareIntro("#intro")).result.ready);
  await page.keyboard.insertText("新简介");
  const finishIntro = await page.evaluate(()=>window.__pbsFinishTrusted());
  assert.equal(finishIntro.result.fields[0].value,"新简介");
  assert.equal(await page.locator("#intro").getAttribute("data-trusted"),"true");
  await page.goto("https://fixture.test/jobs#/apply");
  await page.addScriptTag({content:"window.testOperation = (" + operateOnPage.toString() + ");"});
  await page.evaluate(() => {
    document.body.innerHTML = '<main><h1>合成测试岗位</h1><p>职位申请</p><p>个人信息</p>' +
      '<div class="apply-field-test"><label><span class="sd-display-value">身份证</span></label>' +
      '<label><input id="target" placeholder="证件号码"></label></div>' +
      '<input id="other" placeholder="身份证号码"><button type="submit">提交申请</button></main>';
    window.writes = 0;
    document.addEventListener('input', () => window.writes++);
  });
  const id = {selector:"#target",userConfirmed:true,number:"99000020000101001X",jobTitle:"合成测试岗位",
    expectedUrl:page.url(),snapshotId:"test-snapshot"};
  const special = (changes={}) => run("jobfillResidentId",{...id,...changes});
  assert.ok((await special()).error);
  await run("snapshot");
  for (const change of [{userConfirmed:false},{jobTitle:"测试岗位"},{selector:"input"},{expectedUrl:page.url()+"2"},
      {number:"123456"},{snapshotId:"stale"}]) assert.ok((await special(change)).error);
  const input = page.locator("#target");
  const attr = (k,v) => input.evaluate((el,[k,v])=>v===null?el.removeAttribute(k):el.setAttribute(k,v),[k,v]);
  for (const [key,value] of [["type","password"],["autocomplete","one-time-code"],["autocomplete","cc-number"],
    ["name","password"],["aria-label","银行卡号"],["title","验证码"],["name","passport"],["readonly",""],["hidden",""]]) {
    await attr(key,value);
    assert.ok((await special()).error,value);
    await attr(key,null);
  }
  await page.locator("main span").evaluate(el=>el.textContent="护照");
  assert.ok((await special()).error);
  await page.locator("main span").evaluate(el=>el.textContent="身份证");
  await input.evaluate(el=>el.value="existing");
  assert.ok((await special()).error);
  assert.equal(await input.inputValue(),"existing");
  await input.evaluate(el=>el.value="");
  assert.equal(await page.evaluate(()=>window.writes),0);
  assert.ok((await run("fill",{fields:[{selector:id.selector,value:id.number,userConfirmed:true}]})).error);
  assert.deepEqual((await special()).result,{matched:true,changed:true});
  assert.deepEqual((await special()).result,{matched:true,changed:false});
  assert.equal(await page.evaluate(()=>window.writes),1);
  assert.equal(await input.inputValue(),id.number);
  assert.equal(JSON.stringify(await run("snapshot")).includes(id.number),false);
  assert.deepEqual((await run("query",{selector:id.selector,readback:true})).result.value,{jobfillFieldGuard:"blocked"});
  await page.locator("#other").evaluate(el=>el.oninput=()=>el.replaceWith(el.cloneNode()));
  assert.equal((await special({selector:"#other"})).error.code,"READBACK_FAILED");
  console.log("PASS protected controls, ordinary form actions, scoped job application ID and redacted readback");
} finally { await browser.close(); }
