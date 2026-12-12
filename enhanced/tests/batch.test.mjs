import assert from "node:assert/strict";
import {test} from "node:test";
import {runBatchActions} from "../src/batch.mjs";

test("按浏览器观察选择分支，填写后凭当前值核验", async () => {
  let value = "";
  const calls = [];
  const result = await runBatchActions({
    snapshotId: "first",
    steps: [{do: "if", cond: {exists: "#name"}, then: [
      {do: "fill", fields: [{ref: "e1", text: "Ada"}]},
      {do: "read", selector: "#name", attr: "value"}
    ]}, {do: "assert", cond: {selector: "#name", value: "Ada"}}],
    verify: [{selector: "#name", value: "Ada"}]
  }, async (method, params) => {
    calls.push(method);
    if (method === "query") return {count: 1, value};
    assert.equal(method, "fill");
    assert.equal(params.snapshotId, "first");
    value = params.fields[0].text;
    return {fields: [{value}]};
  });
  assert.equal(result.ok, true);
  assert.equal(result.verification.passed, true);
  assert.deepEqual(result.steps[2].result, {value: "Ada"});
  assert.equal(calls.filter(method => method === "fill").length, 1);
});

test("写操作回执不明时立即停止，不重试或继续下一步", async () => {
  const calls = [];
  const result = await runBatchActions({steps: [
    {do: "click", selector: "#more"}, {do: "scroll", to: "bottom"}
  ]}, async method => {
    calls.push(method);
    return {error: {code: "PAGE_CHANGED", message: "网页变化"}};
  });
  assert.deepEqual(calls, ["click"]);
  assert.equal(result.stoppedAt, "1");
  assert.equal(result.stopReason, "PAGE_CHANGED");
  assert.equal(result.verification.passed, false);
});

test("导航重定向未绑定时保留回执，停止后续写入", async () => {
  const calls=[];
  const receipt={ownershipVerified:false,navigationStatus:'redirected',url:'https://example.org/sign-in'};
  const report=await runBatchActions({steps:[{do:'navigate',url:'https://example.org/form'},{do:'type',selector:'#name',text:'Ada'}]}, async method=>{
    calls.push(method);
    return receipt;
  });
  assert.deepEqual(calls,['navigate']);
  assert.equal(report.stopReason,'NAVIGATION_UNVERIFIED');
  assert.deepEqual(report.steps[0].result,receipt);
});

test("重复前后检查条件，达到上限报告失败", async () => {
  let clicks = 0;
  const args = {steps: [{do: "repeat", max: 2, until: {exists: "#done"}, steps: [{do: "scroll", to: "bottom"}]}]};
  const run = threshold => runBatchActions(args, async (method) => {
    if (method === "query") return {count: Number(clicks >= threshold)};
    clicks++;
    return {moved: true};
  });
  assert.equal((await run(0)).ok, true);
  assert.equal(clicks, 0);
  assert.equal((await run(1)).ok, true);
  assert.equal(clicks, 1);
  assert.equal((await run(10)).stopReason, "REPEAT_LIMIT");
  assert.equal(clicks, 3);
});

test("拒绝批量表达式、敏感开关和跨标签参数，并在执行前发现嵌套错误", async () => {
  const call = () => assert.fail("校验失败后不应访问页面");
  for (const args of [
    {steps: [{do:"click", selector: "#a"}, {do:"if", cond:{exists:"#b"}, then:[{do:"eval", expr:"x"}]}]},
    {steps: [{do:"click", selector: "#a", tabId:55}]},
    {steps: [{do:"click",selector:"#more"},{do:"fill",fields:[{ref:"e1",text:"test"}]}]},
    {steps: [{do:"click",selector:"#more"},{do:"assert",cond:{ref:"e1",value:"test"}}]},
    {steps: [{do:"click",selector:"#more"}],verify:[{ref:"e1",text:"test"}]},
    {allowSensitive:true, steps: [{do:"click", selector: "#a"}]},
    {steps: [{do:"repeat", max:30, until:{exists:"#end"}, steps:[]}]}
  ]) assert.equal((await runBatchActions(args, call)).stopReason, "INVALID_BATCH");
});

test("点击快照按钮后按指定选择器核验另一个元素", async () => {
  const calls = [];
  const result = await runBatchActions({
    snapshotId:"snapshot",steps:[{do:"click",ref:"e1",expect:{selector:"#result",text:"ready"}}]
  }, async (method,args) => {
    calls.push({method,args});
    return method === "query" ? {count:1,text:"ready"} : {dispatched:true};
  });
  assert.equal(result.ok,true);
  assert.deepEqual(calls[1],{method:"query",args:{observe:true,selector:"#result"}});
});

test("目标字段未匹配时返回核验失败，保留实际步骤回执", async () => {
  const result = await runBatchActions({
    steps: [{do: "read", selector: "#empty"}], verify: [{selector: "#empty", value: "wanted"}]
  }, async (_, args) => args.observe ? {count: 1, value: ""} : {rows: []});
  assert.equal(result.ok, false);
  assert.equal(result.stopReason, "VERIFY_FAILED");
  assert.deepEqual(result.steps[0].result, {rows: []});
});
