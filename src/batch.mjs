const actions = new Set(["click","type","select","fill","key","navigate","scroll","wait"]);
const controls = new Set(["read","if","assert","repeat"]);
const observations = new Set(["exists","gone","value","checked","text","href","appears","contains"]);
const attributes = new Set(["value","checked","href","text","displayValue"]);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
function invalid(message, code = "INVALID_BATCH") { throw Object.assign(new Error(message), {code}); }

function locator(input, snapshotId) {
  if (input.ref) return {ref: input.ref, snapshotId: input.snapshotId ?? snapshotId};
  if (input.selector) return {selector: input.selector};
  if (input.find) return {find: input.find};
  return {};
}
function conditionTarget(cond, fallback, snapshotId) {
  // 显式核验对象整体替换动作定位。点击按钮的 ref 不应覆盖结果区域的 selector。
  const source = cond.ref || cond.selector || cond.find ? cond : fallback;
  const target = locator(source, fallback.snapshotId ?? snapshotId);
  if (target.ref && !target.snapshotId) invalid("核验引用需要 snapshotId。");
  return target;
}
function checkCondition(cond, fallback, snapshotId) {
  if (!isObject(cond)) invalid("条件必须为对象。");
  const keys = Object.keys(cond).filter(key => !["selector","find","ref","snapshotId"].includes(key));
  if (!keys.length || keys.some(key => !observations.has(key))) invalid("条件含未知比较项。");
  const target = conditionTarget(cond, fallback, snapshotId);
  for (const key of keys) {
    const value = cond[key];
    if (key === "exists" || key === "gone") {
      if (typeof value !== "boolean" && !(typeof value === "string" && value)) invalid("存在条件需要布尔值或选择器。");
      if (typeof value === "string") continue;
    } else if (key === "checked") {
      if (typeof value !== "boolean") invalid("checked 需要布尔值。");
    } else if (typeof value !== "string") invalid("文本比较需要字符串。");
    if (!Object.keys(target).length && !["appears","contains","text"].includes(key)) invalid("比较字段状态需要定位信息。");
  }
}
function validate(steps, context, depth = 0, insideRepeat = false) {
  if (!Array.isArray(steps) || steps.length > 20 || depth > 4) invalid("每组最多 20 步，条件最多嵌套四层。");
  for (const step of steps) {
    if (!isObject(step) || (!actions.has(step.do) && !controls.has(step.do))) invalid("未知的批量操作。");
    if (step.submit || step.real || ["tabId","sessionId","allowSensitive","submitRef","x","y","dragTo"].some(key => key in step)) {
      invalid("批量步骤只能在已绑定网页内执行普通控件操作。");
    }
    if (insideRepeat && (step.ref || step.fields?.some?.(item => item?.ref))) invalid("重复步骤请使用稳定选择器。");
    if ((step.ref || step.fields?.some?.(field => field?.ref)) && !step.snapshotId && !context.snapshotId)
      invalid("使用 ref 时需要 snapshotId。");
    if (step.expect) checkCondition(step.expect, step, context.snapshotId);
    if (step.do === "read" && step.attr && !attributes.has(step.attr)) invalid("不支持读取该属性。");
    if (step.do === "fill" && (!Array.isArray(step.fields) || !step.fields.length)) invalid("fill 需要非空字段。");
    if (step.do === "if" || step.do === "assert") checkCondition(step.cond, {}, context.snapshotId);
    if (step.do === "if") {
      validate(step.then, context, depth + 1, insideRepeat);
      if (step.else !== undefined) validate(step.else, context, depth + 1, insideRepeat);
    }
    if (step.do === "repeat") {
      if (insideRepeat || !Number.isInteger(step.max ?? 10) || (step.max ?? 10) < 1 || (step.max ?? 10) > 25) invalid("repeat 不可嵌套，次数须在 1 到 25 之间。");
      checkCondition(step.until, {}, context.snapshotId);
      if (!step.steps?.length) invalid("repeat 需要子步骤。");
      validate(step.steps, context, depth + 1, true);
    }
  }
}

// call 已绑定本次会话及标签。仅调度具名操作，浏览器端每次重新核对文档和权限。
export async function runBatchActions(args, call) {
  const steps = [];
  const checks = [];
  let currentPath = "";
  const observe = target => invoke("query", {observe: true, ...target});
  async function invoke(method, params) {
    const reply = await call(method, params);
    if (reply == null || reply.isError || reply.error || reply.ok === false) {
      const error = reply?.error;
      invalid(error?.message || "浏览器操作失败。", error?.code || "BROWSER_ERROR");
    }
    return reply;
  }
  async function evaluate(cond, fallback = {}) {
    const target = conditionTarget(cond, fallback, args.snapshotId);
    let state;
    for (const key of Object.keys(cond).filter(key => observations.has(key))) {
      const value = cond[key];
      if (key === "appears" || key === "contains" || (key === "text" && !Object.keys(target).length)) {
        if (key === "appears") {
          const found = await observe({selector: value});
          if (!found.count) return false;
        } else if (Object.keys(target).length) {
          state ??= await observe(target);
          if (state.count !== 1 || !state.text?.includes(value)) return false;
        } else {
          const found = await invoke("query", {...target, contains: value, limit: 1});
          if (!found.rows?.length) return false;
        }
      } else if ((key === "exists" || key === "gone") && typeof value === "string") {
        const found = await observe({selector: value});
        if ((key === "exists") !== (found.count > 0)) return false;
      } else {
        state ??= await observe(target);
        if (key === "exists" || key === "gone") {
          if ((key === "exists" ? state.count > 0 : state.count === 0) !== value) return false;
        } else if (state.count !== 1) return false;
        else if (key === "text" ? !state.text?.includes(value) : state[key] !== value) return false;
      }
    }
    return true;
  }
  async function run(group, prefix) {
    for (const [index, step] of group.entries()) {
      currentPath = prefix + (index + 1);
      if (steps.length >= 100) invalid("已达到单次批处理 100 步的执行上限。", "BATCH_LIMIT");
      const entry = {path: currentPath, action: step.do};
      steps.push(entry);
      if (step.do === "if") {
        entry.matched = await evaluate(step.cond);
        await run((entry.matched ? step.then : step.else) || [], entry.path + ".");
      } else if (step.do === "assert") {
        if (!await evaluate(step.cond)) invalid("页面状态不符合断言。", "ASSERT_FAILED");
      } else if (step.do === "repeat") {
        entry.iterations = 0;
        while (!await evaluate(step.until)) {
          if (entry.iterations >= (step.max ?? 10)) { currentPath = entry.path; invalid("到达重复上限，结束条件仍未满足。", "REPEAT_LIMIT"); }
          await run(step.steps, entry.path + "." + (++entry.iterations) + ".");
        }
      } else if (step.do === "read") {
        const target = locator(step, args.snapshotId);
        if (step.attr) {
          if (!Object.keys(target).length) invalid("读取属性需要定位元素。");
          const state = await observe(target);
          if (state.count !== 1 || !Object.hasOwn(state, step.attr)) invalid("未观察到唯一目标的指定属性。", "READ_UNAVAILABLE");
          entry.result = {[step.attr]: state[step.attr]};
        } else if (step.contains || step.selector) {
          entry.result = await invoke("query", {...target, contains: step.contains});
        } else if (Object.keys(target).length) entry.result = await observe(target);
        else entry.result = await invoke("read_text", {format: "text"});
      } else {
        const {do: method, expect, ...params} = step;
        if ((params.ref || params.fields?.some?.(field => field.ref)) && !params.snapshotId) params.snapshotId = args.snapshotId;
        // 批处理只允许普通页面操作，独立动作的真实输入默认值不适用于这里。
        if (["type","click","key"].includes(method)) params.real = false;
        entry.result = await invoke(method, params);
        if (method === 'navigate' && entry.result.ownershipVerified === false) {
          invalid('导航后未绑定目标文档：' + entry.result.navigationStatus, 'NAVIGATION_UNVERIFIED');
        }
        if (expect && !await evaluate(expect, step)) invalid("操作已发出，页面读回与预期不符。", "EXPECTATION_FAILED");
      }
      entry.completed = true;
    }
  }
  try {
    if (!isObject(args) || args.allowSensitive || !args.steps?.length) invalid("请提供非空的普通操作步骤。");
    validate(args.steps, args);
    if (args.verify !== undefined && (!Array.isArray(args.verify) || args.verify.length > 20)) invalid("verify 最多支持 20 项。");
    for (const condition of args.verify || []) checkCondition(condition, {}, args.snapshotId);
    await run(args.steps, "");
    currentPath = "verify";
    for (const [index, condition] of (args.verify || []).entries()) checks.push({index, passed: await evaluate(condition)});
    const passed = checks.every(item => item.passed);
    return {ok: passed, steps, verification: {passed, checks}, ...(passed ? {} : {stopReason: "VERIFY_FAILED"})};
  } catch (error) {
    return {ok: false, steps, stoppedAt: currentPath || "validation", stopReason: error.code || "BROWSER_ERROR",
      message: error.message, verification: {passed: false, checks}};
  }
}
