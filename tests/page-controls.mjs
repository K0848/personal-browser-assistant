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
  console.log("PASS Markdown, visible HTML/extract, protected controls, checkbox, stale refs, synthetic keys and expectations");
} finally { await browser.close(); }
