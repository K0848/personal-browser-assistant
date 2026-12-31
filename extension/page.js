// Chrome 将这个函数复制进授权文档的隔离上下文，函数体仅依赖页面原生 API。
export async function operateOnPage(method, expectedUrl, params, binding, nextSnapshotId, frameIndex = 0, preflight = false, requiredFrameOrigin = null, requiredFramePath = null, allowBasic = false) {
  const fail = (code, message) => ({error: {code, message}});
  const root = globalThis;
  if (requiredFrameOrigin && (root.origin !== requiredFrameOrigin || root.top === root)) return fail("PERMISSION_DENIED","嵌入文档来源与授权不符。");
  function matchesEmbedding() {
    if (!requiredFramePath) return true;
    let child = root;
    try {
      for (let i = requiredFramePath.length - 1; i >= 0; i--) {
        const parent = child.parent;
        // 跨源仅比较浏览器公开的 WindowProxy 身份，不读取父窗口内容。
        if (parent === child || parent.frames[requiredFramePath[i]] !== child) return false;
        child = parent;
      }
      return child === root.top;
    } catch { return false; }
  }
  const registry = root.__localBrowserFrames;
  const frame = frameIndex ? registry?.slots[frameIndex] : null;
  if (frameIndex && (!frame || registry.binding !== binding || registry.id !== (nextSnapshotId || params.snapshotId))) {
    return fail("STALE_SNAPSHOT", "子页面引用已过期，请重新获取快照。");
  }
  function documentIsCurrent() {
    if (root.location.href !== expectedUrl || !matchesEmbedding()) return false;
    for (let slot = frame; slot; slot = slot.parent) {
      if (!slot.element.isConnected || slot.element.contentDocument !== slot.document || slot.document.URL !== slot.url) return false;
      const rect = slot.element.getBoundingClientRect();
      const outer = slot.element.ownerDocument.defaultView;
      if (!rect.width || !rect.height || slot.element.closest('[hidden],[inert],[aria-hidden=true]') ||
        outer.getComputedStyle(slot.element).visibility !== "visible") return false;
      for (let node = slot.element; node; node = node.parentElement) {
        if (outer.getComputedStyle(node).opacity === "0") return false;
      }
    }
    return true;
  }
  if (!documentIsCurrent()) return fail("DOCUMENT_CHANGED","已授权网页或子页面发生变化。");
  const view = frame ? frame.document.defaultView : root;
  const {document, location, HTMLSelectElement, HTMLTextAreaElement, HTMLInputElement, HTMLAnchorElement,
    HTMLElement, Element, Node, NodeFilter, KeyboardEvent, Event} = view;
  const getComputedStyle = node => view.getComputedStyle(node);
  const label = element => (
    [...element.labels || []].map(item => item.innerText.trim()).filter(Boolean).join(" ") ||
    element.getAttribute("aria-label") ||
    (element.getAttribute("aria-labelledby") || "").split(/\s+/).map(id => document.getElementById(id)?.textContent?.trim() || "").join(" ").trim() ||
    element.placeholder || element.name || element.id || ""
  );
  function visible(element) {
    if (!element || element.closest('[inert], [hidden], [aria-hidden="true"]') ||
      ![...element.getClientRects()].some(rect => rect.width > 0 && rect.height > 0) ||
      getComputedStyle(element).visibility !== "visible") return false;
    for (let node = element; node; node = node.parentElement) {
      if (getComputedStyle(node).opacity === "0") return false;
    }
    return true;
  }
  function editable(element) {
    return kitEditor(element) || plainEditor(element) || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement && ["text", "search", "email", "tel", "url", "number", "date", "month", "radio", "checkbox"].includes(element.type));
  }
  // Editor Kit 用子节点存放段落和话题，不能用 innerText 覆盖其模型。
  function kitEditor(element) {
    return element instanceof HTMLElement && element.matches(".editor-kit-editor-container .zone-container.editor-kit-container[contenteditable]") &&
      element.isContentEditable && !element.parentElement?.isContentEditable &&
      !element.closest('[aria-readonly=true],[aria-disabled=true]') &&
      !element.querySelector('input,textarea,select,iframe,[contenteditable=true]');
  }
  // 仅简单文本宿主可直接赋值。
  function plainEditor(element) {
    return element instanceof HTMLElement && element.isContentEditable && element.hasAttribute("contenteditable") &&
      !element.parentElement?.isContentEditable && (element.contentEditable === "plaintext-only" || element.getAttribute("role") === "textbox") &&
      !element.querySelector("*:not(br):not(div):not(p)");
  }
  function fieldValue(element) {
    if (kitEditor(element) || plainEditor(element)) return element.innerText;
    if (element instanceof HTMLSelectElement && element.multiple) return [...element.selectedOptions].map(option => option.value);
    return element.value;
  }
  function sensitive(element, basic = false) {
    let metadata = [element.autocomplete, element.id, element.name, element.placeholder, element.getAttribute("aria-label"), label(element)].join(" ");
    if (basic) metadata = metadata.replace(/consent|agreement|同意协议|隐私协议/gi, "");
    return protectedMetadata(metadata);
  }
  function protectedMetadata(metadata) {
    if (/e[-_ ]?mail.{0,18}code|(?:邮箱|邮件|电邮).{0,10}动态码/i.test(metadata)) return true;
    return /password|passwd|pwd|passphrase|secret|token|credential|security.?code|verification|one.?time|otp|pin\b|api.?key|private.?key|credit.?card|card.?(?:number|no\b)|cc-|cvc|cvv|social.?security|ssn\b|id.?card|passport|consent|agreement|purchase|payment|密码|口令|令牌|密钥|验证码|校验码|安全码|银行卡|信用卡|身份证|证件号|护照|同意协议|隐私协议|授权扣款|支付|确认申请|确认投递/i.test(metadata);
  }
  // 协议只能凭登录/注册上下文和完整的可见文案识别，不能由字段名或调用方自行宣称。
  function basicAgreement(element) {
    if (!allowBasic || frameIndex || requiredFrameOrigin || view !== view.top ||
        element.type !== "checkbox" || element.indeterminate) return "";
    const scope = element.closest('form,dialog,[role=dialog],[aria-modal=true],.lg_loginbox_modal');
    if (!scope) return "";
    const buttons = [...scope.querySelectorAll('h1,h2,h3,legend,button,input[type=submit],[role=button]')]
      .filter(visible).map(n => (n.tagName === "INPUT" ? n.value : n.innerText).trim());
    if (!buttons.some(t => /^(?:账号密码|手机|短信|立即|免费|快速)?(?:登录|注册)$|^(?:log in|sign in|sign up|register|create account)$/i.test(t)) &&
        !/登录|注册|login|register/i.test(scope.className)) return "";
    if (![...scope.querySelectorAll('input[type=password],input[autocomplete=username],input[autocomplete=one-time-code]')].some(visible)) return "";
    const row = element.closest('.agreement-list,[data-testid=agreementList]');
    const ctrip = /(^|\.)ctrip\.com$/i.test(location.hostname) && scope.matches('.lg_loginbox_modal') &&
      element.id === 'checkboxAgreementInput' && row?.querySelectorAll('input[type=checkbox]').length === 1;
    // 携程的标签为空，必选提示和两份协议链接在同一行的相邻节点内。
    if (!element.required && element.getAttribute('aria-required') !== 'true' && !ctrip) return "";
    const labels = [...element.labels || []].filter(visible);
    const labelRow = labels.length === 1 ? labels[0].parentElement : null;
    const wrapper = row || (labelRow && labelRow !== scope && !labelRow.matches("form,body,main") &&
      labelRow.querySelectorAll("input,select,textarea,button").length === 1 ? labelRow : null);
    const text = (wrapper?.innerText || labels.map(n=>n.innerText).join(" ")).trim();
    if (!text || text.length > 160) return "";
    const meta = [element.name,element.id,element.title,element.getAttribute("aria-label"),
      ...["aria-labelledby","aria-describedby"].flatMap(key=>(element.getAttribute(key)||"").split(/\s+/)
        .filter(Boolean).map(id=>document.getElementById(id)?.textContent || "")),
      ...labels.map(n=>n.textContent),text].join(" ");
    if (/marketing|promo|subscribe|advert|sharing|third.party|authorize|payment|purchase|renew|contract|signature|credit|password|passport|debit|transfer|optional|营销|推送|接收|订阅|短信|广告|推荐|共享|分享|第三方|授权|代扣|扣款|支付|续费|免密|签署|合同|声明|承诺|可选|非必选/i.test(meta)) return "";
    let exact = text.normalize('NFKC').replace(/[\s《》〈〉「」【】。]/g,"");
    if (ctrip) exact = exact.replace(/^请先阅读并勾选协议/,"").replace("同意携程的","同意");
    const basic = /^(?:我|本人)?(?:已|已经)?(?:阅读(?:并|且)?)?(?:同意|接受)(?:(?:用户|会员|注册|用户注册|用户服务|服务|使用)(?:协议|条款)(?:和|及|与|、|,|&)?(?:隐私政策|隐私协议|个人信息保护政策|隐私保护政策)?|隐私政策|隐私协议|个人信息保护政策|隐私保护政策)$/;
    const english = /^(?:i)?(?:agree(?:to)?|accept)(?:the)?(?:(?:termsof(?:service|use)|useragreement|termsandconditions)(?:(?:and|&)(?:the)?privacypolicy)?|privacypolicy)\.?$/i;
    return basic.test(exact) || english.test(exact) ? text : "";
  }
  function allowed(element) {
    if (!editable(element) || !visible(element) || element.matches(":disabled, [readonly], [aria-disabled=true]") ||
        element.closest("a,button,[role=button],[role=link]")) return false;
    if (element.type === "checkbox") {
      if (basicAgreement(element)) return !sensitive(element,true);
      if (!element.labels?.length && !element.hasAttribute("aria-label") && !element.hasAttribute("aria-labelledby")) return false;
      const intent = [element.name,element.id,element.title,label(element),element.getAttribute('aria-label'),element.getAttribute("aria-describedby"),
        element.closest('.agreement-list,[data-testid=agreementList]')?.innerText].join(" ");
      if (/consent|accept|agree|authorize|terms|policy|privacy|contract|signature|certify|marketing|subscribe|auto.?renew|third.party|同意|接受|已阅读|确认|协议|条款|隐私|授权|承诺|签名|签署|声明|订阅|营销|续费|扣款|数据共享|第三方/i.test(intent)) return false;
    }
    return !sensitive(element);
  }
  function comboLabel(element) {
    if (!element?.matches('[role=combobox],p-dropdown,.ui-dropdown') || editable(element) || !visible(element) || sensitive(element) ||
      element.matches('[aria-disabled=true],:disabled')) return null;
    const selected = element.querySelector(".ui-dropdown-label,.ud__select__selector__content,[data-selected-label]");
    if (!selected || !visible(selected)) return null;
    const text = selected.innerText.trim();
    return /^(请选择|请选择.{0,12}|select an option|please select|[-—]+)$/i.test(text) ? "" : text;
  }
  const pickerSelector = 'div[class^="selectBox-"]:has(>div[class^="selectText-"] + span[class^="chevron-"])';
  const actionSelector = "button,input[type=button],input[type=submit],a[href],[role=button],[role=link],[role=tab],[role=option],summary," + pickerSelector;
  function actionName(element) {
    return element.getAttribute("aria-label") || element.innerText?.trim() ||
      element.getAttribute("title") || (["button","submit"].includes(element.type) ? element.value : "") || label(element);
  }
  function safeAction(element) {
    if (!element?.matches(actionSelector) || !visible(element) || sensitive(element) ||
      element.closest('[aria-disabled=true],:disabled,[contenteditable=true]')) return false;
    // 只识别有选择提示和箭头的入口，保留后续动作意图检查。
    if (element.matches(pickerSelector) && (
      element.closest("a,button,label,[role=button],[role=link],[contenteditable],[disabled]") ||
      element.querySelector("a,button,input,select,textarea,[role=button],[contenteditable]") ||
      !/^(?:请选择.{0,24}|内容由AI生成)$/.test(element.innerText.trim()) ||
      /协议|承诺|签署|签名|订阅|隐私|扣款|续费|授权/.test(element.innerText))) return false;
    // 有的站点用 submit 类型保存模块或切换步骤；按可见用途及表单地址核对。
    const draftAction=/^(保存(?:草稿|本页|本段|本项|修改)?|暂存(?:草稿)?|保存并(?:继续|下一步)|下一步|上一步|预览(?:简历|申请)?|save(?: draft| changes| and continue)?|next(?: step)?|preview)$/i.test((actionName(element)||'').trim());
    const actionUrl=[element.getAttribute('formaction'),element.form?.getAttribute('action'),element.getAttribute('href'),element.id,element.name].filter(Boolean).join(' ');
    if(draftAction && !/提交|投递|支付|付款|订单|final.?submit|submit.?application|checkout|purchase|payment|place.?order/i.test(actionUrl))return true;
    if (element.matches('label,input:not([type=button]),[type=submit],[type=reset],[download],[formaction]') ||
      (element.form && element.type === "submit")) return false;
    const anchor = element.closest("a");
    if (anchor && (anchor !== element || !/^https?:$/.test(anchor.protocol) || anchor.username || anchor.password ||
      anchor.hasAttribute("download") || (anchor.target && anchor.target !== "_self"))) return false;
    // “查看已提交记录”描述的是查看历史。只消除该短语里的歧义，其余动作和跳转地址照常核对。
    const actionText = text => (text || "").replace(/((?:查看|浏览|查阅)(?:我的|全部)?)(?:已)?(?:提交|投递)(?=(?:的)?(?:申请)?(?:记录|历史|列表))/g, "$1");
    const intent = [actionText(actionName(element)), actionText(element.innerText), element.id, element.name,
      actionText(element.title), actionText(element.getAttribute("aria-label")), element.getAttribute("href")].join(" ");
    return !!actionName(element) && !/submit|checkout|payment|purchase|place.?order|delete|remove|erase|send|upload|download|sign.?out|log.?out|consent|agree|accept|save|confirm|apply.?now|unsubscribe|pay(?:\b|ment)|提交|下一步|保存|付款|支付|购买|下单|扣款|删除|移除|清空|发送|发布|同意|确认|上传|下载|退出登录|注销|投递|立即申请|授权/i.test(intent);
  }
  function roleOf(element) {
    const explicit = element.getAttribute("role");
    if (explicit) return explicit;
    if (element.localName === "a") return "link";
    if (element.matches(actionSelector)) return "button";
    if (["radio", "checkbox"].includes(element.type)) return element.type;
    return element.localName === "select" ? "combobox" : "textbox";
  }
  function readValue(element, radioGroups) {
    if (element instanceof HTMLSelectElement) return element.multiple ? [...element.selectedOptions].map(o => o.label.trim()) :
      element.selectedOptions[0]?.label.trim() || element.value;
    if (element.type === "radio") {
      let checked = element.checked ? element : null;
      if (!checked && element.name) {
        checked = radioGroups ? radioGroups.get(element.form)?.get(element.name) :
          [...document.querySelectorAll("input[type=radio]:checked")].find(radio =>
            radio.name === element.name && radio.form === element.form && allowed(radio));
      }
      return checked ? checked.labels?.[0]?.innerText.trim() || checked.getAttribute("aria-label") || checked.value : "";
    }
    return fieldValue(element);
  }
  function selectorFor(element) {
    if (element.id) {
      const idSelector = "#" + CSS.escape(element.id);
      if (document.querySelectorAll(idSelector).length === 1) return idSelector;
    }
    // 不修改用户网页 DOM；同名或无 ID 字段按真实 DOM 位置寻址。
    const path = [];
    for (let node = element; node; node = node.parentElement) {
      let index = 1;
      for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
        if (prev.localName === node.localName) index++;
      }
      path.unshift(CSS.escape(node.localName) + ":nth-of-type(" + index + ")");
    }
    return path.join(" > ");
  }
  if (method === "snapshot") {
    const nodes = [...document.querySelectorAll("input,textarea,select,[contenteditable]")].filter(allowed);
    // 单次快照只索引已通过可见性和字段保护检查的选项。同名按钮在不同表单中分别取值。
    const radioGroups = new Map();
    for (const node of nodes) {
      if (node.type !== "radio" || !node.checked || !node.name) continue;
      if (!radioGroups.has(node.form)) radioGroups.set(node.form, new Map());
      radioGroups.get(node.form).set(node.name, node);
    }
    const refs = new Map();
    function describe(element) {
      const ref = "e" + (refs.size + 1);
      refs.set(ref, element);
      const tagName = element.localName;
      const role = roleOf(element);
      const agreement = basicAgreement(element);
      const name = agreement || (editable(element) ? label(element) : actionName(element));
      const info = {ref, selector: selectorFor(element), label: name, name, tagName, role, type: element.type};
      if (kitEditor(element)) Object.assign(info,{directFillSupported:false,requiresTrustedInput:true});
      if (agreement) info.basicAgreement = true;
      if (editable(element)) {
        info.value = readValue(element, radioGroups);
        info.currentValue = info.value;
      }
      if (["radio", "checkbox"].includes(element.type)) info.checked = element.checked;
      return info;
    }
    const fields = nodes.map(describe);
    for (const element of document.querySelectorAll('[role=combobox],p-dropdown,.ui-dropdown')) {
      const value = comboLabel(element);
      if (value === null) continue;
      const field = describe(element);
      fields.push({...field, role:"combobox", value, currentValue:value, directFillSupported:false});
    }
    const elements = [...document.querySelectorAll(actionSelector)].filter(safeAction).map(describe);
    // 隔离世界内持有真实节点引用；同选择器被框架换成了新节点时，旧 ref 不能写进新节点。
    const captured = {id: nextSnapshotId, binding, refs};
    if (frame) frame.snapshot = captured;
    else root.__localBrowserSnapshot = captured;
    const monitor=root.__pbsAssistance;
    const login=!frame && !requiredFrameOrigin && monitor?.binding===binding && monitor.login?.(refs);
    return {result: {title: document.title, url: location.href, snapshotId: nextSnapshotId, fields, elements,
      ...(login ? {login} : {})}};
  }
  const snapshot = frame ? frame.snapshot : root.__localBrowserSnapshot;
  if ((params.ref && !params.snapshotId) ||
    (params.snapshotId != null && (!snapshot || params.snapshotId !== snapshot.id || snapshot.binding !== binding))) {
    return fail("STALE_SNAPSHOT", "快照已经失效，请重新查看网页。");
  }
  if (method === "jobfillResidentId") {
    const blocked = () => fail("ID_FIELD_BLOCKED","未确认唯一的网申身份证输入框或现值冲突。");
    const {number, selector, jobTitle, userConfirmed} = params;
    if (view !== root.top || frameIndex || requiredFrameOrigin || preflight || !snapshot || !params.snapshotId ||
        userConfirmed !== true || location.protocol !== "https:" || params.expectedUrl !== location.href ||
        typeof selector !== "string" || !selector || typeof jobTitle !== "string" || !jobTitle.trim() ||
        typeof number !== "string" || !/^[1-9]\d{16}[\dX]$/.test(number)) return blocked();
    function target() {
      if (!documentIsCurrent() || root.__localBrowserSnapshot !== snapshot) return null;
      let matches;
      try { matches = document.querySelectorAll(selector); } catch { return null; }
      const el = matches[0];
      if (matches.length !== 1 || !(el instanceof HTMLInputElement) || !["text","tel"].includes(el.type) ||
          !visible(el) || !sensitive(el) || el.matches(":disabled,[readonly],[aria-disabled=true]") ||
          el.closest("a,button,[role=button],[role=link],[contenteditable=true]") ||
          (el.maxLength >= 0 && el.maxLength < 18)) return null;
      const scope = el.closest('.job-form__wrapper,[data-job-application],main,[role=main]') || el.form;
      const text = scope?.innerText;
      if (!text || !text.split("\n").some(line => line.trim() === jobTitle) ||
          !/职位申请|申请职位|应聘信息|投递简历|简历投递|求职意向|网申表/.test(text) ||
          !/教育背景|教育经历|个人信息|基本信息|上传简历/.test(text) ||
          [...document.querySelectorAll('dialog[open],[aria-modal=true]')].some(x => visible(x) && !x.contains(el))) return null;
      const group = el.closest('[class*="apply-field-"],.form-item,.ant-form-item,.el-form-item,[role=group]');
      const names = [el.placeholder, el.getAttribute("aria-label"), label(el)].filter(Boolean);
      const selected = group && [...group.querySelectorAll('select,[class*="display-value"],[role=combobox]')]
        .filter(visible).map(x => (x instanceof HTMLSelectElement ? x.selectedOptions[0]?.label : x.innerText)?.trim()).filter(Boolean);
      // 通用“证件号码”需由同一字段里当前选中的证件类型佐证，不能从整页或候选列表推断。
      const identity = /^(?:中国(?:大陆)?[- ]?)?(?:居民)?身份证$/;
      if (selected?.length && (selected.length !== 1 || !identity.test(selected[0]))) return null;
      if (!names.some(s => /^(?:请输入)?(?:本人)?(?:中国)?(?:居民)?身份证(?:号码?)?[：:*]?$/.test(s.trim())) &&
          !(names.some(s => /^(?:请输入)?证件号码?$/.test(s.trim())) && selected?.length === 1)) return null;
      const refs = ["aria-labelledby","aria-describedby"].flatMap(attr =>
        (el.getAttribute(attr) || "").split(/\s+/).map(id => document.getElementById(id)?.textContent));
      const metadata = [el.id, el.name, el.autocomplete, el.title, ...names, ...refs, group?.innerText].join(" ");
      if (protectedMetadata(metadata.replace(/身份证|证件号|id[-_ ]?card/gi,"")) ||
          /动态码|短信码|口令|银行卡|借记卡|卡号|bank.?card|debit.?card|sms.?code|captcha|payment|护照|港澳|他人|监护人|亲属|父亲|母亲|家属|紧急联系人/i.test(metadata)) return null;
      return el;
    }
    const el = target();
    if (!el || (el.value && el.value !== number)) return blocked();
    if (el.value === number) return {result:{matched:true,changed:false}};
    // 聚焦可触发组件重绘。只向核实过的原节点写一次，失去读回时不重放。
    el.focus({preventScroll:true});
    if (document.activeElement !== el || target() !== el || el.value) return blocked();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,number);
    el.dispatchEvent(new Event("input",{bubbles:true,composed:true}));
    if (documentIsCurrent() && el.isConnected) el.dispatchEvent(new Event("change",{bubbles:true}));
    if (documentIsCurrent() && el.isConnected) el.blur();
    await Promise.resolve();
    if (target() !== el || el.value !== number || !el.validity.valid || el.getAttribute("aria-invalid") === "true")
      return fail("READBACK_FAILED","已触发填写，无法核实原身份证字段，请先查看页面。");
    return {result:{matched:true,changed:true}};
  }
  if (method === "query" && params.readback === true) {
    let matches;
    try { matches = document.querySelectorAll(params.selector); }
    catch { return {result: {value: {jobfillFieldGuard: "invalid"}}}; }
    const element = matches[0];
    const selectedLabel = matches.length === 1 ? comboLabel(element) : null;
    if (selectedLabel !== null) return {result: {value:selectedLabel}};
    const guard = matches.length > 1 ? "ambiguous" : !element ? "missing" :
      (!editable(element) || sensitive(element)) ? "blocked" : !allowed(element) ? "uneditable" : null;
    return {result: {value: guard ? {jobfillFieldGuard: guard} : readValue(element)}};
  }
  const omitted = "script,style,template,noscript,head,iframe,object,textarea,input,select,[contenteditable]:not([contenteditable=false]),[hidden],[aria-hidden=true],[inert]";
  function readableText(root, limit) {
    if (!root || root.closest(omitted)) return "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let output = "";
    for (let node; output.length < limit && (node = walker.nextNode());) {
      const element = node.parentElement;
      const part = node.textContent.trim();
      if (part && element && !element.closest(omitted) && visible(element)) output += (output ? "\n" : "") + part;
    }
    return output.slice(0, limit);
  }
  function publicHref(element) {
    if (!(element instanceof HTMLAnchorElement) || !element.hasAttribute("href")) return null;
    let url;
    try { url = new URL(element.href, location.href); } catch { return null; }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      [...url.searchParams.keys()].some(key => /token|secret|credential|signature|password|api.?key|^code$/i.test(key))) return null;
    return url.href;
  }
  // 只投影可见文档内容；HTML 保留排版和定位属性，不复制输入值、事件处理器或脚本。
  function publicTree(root, budget, flags = {}) {
    const inertDoc = document.implementation.createHTMLDocument("");
    const tags = new Set("main article section div span p h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tr th td dl dt dd a strong b em i code pre blockquote br label button summary".split(" "));
    let remaining = budget;
    function copy(node) {
      if (remaining <= 0) return null;
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent.slice(0, remaining);
        remaining -= text.length;
        return inertDoc.createTextNode(text);
      }
      if (!(node instanceof Element) || node.closest(omitted) || !visible(node)) return null;
      const tag = tags.has(node.localName) ? node.localName : "span";
      const clean = inertDoc.createElement(tag);
      remaining -= 4;
      for (const attr of ["id","class","role","aria-label","title"]) {
        const value = node.getAttribute(attr);
        if (value) clean.setAttribute(attr, value.slice(0, 160));
      }
      const url = publicHref(node);
      if (url) clean.setAttribute("href", url);
      for (const child of node.childNodes) {
        if (remaining <= 0) break;
        const next = copy(child);
        if (next) clean.append(next);
      }
      return clean;
    }
    const result = copy(root);
    flags.truncated = remaining <= 0;
    return result;
  }
  function markdown(node) {
    if (!node) return "";
    if (node.nodeType === Node.TEXT_NODE) return node.textContent.replace(/\s+/g, " ").replace(/([\\[\]*_<>])/g, "\\$1");
    const text = [...node.childNodes].map(markdown).join("");
    const tag = node.localName;
    if (/^h[1-6]$/.test(tag)) return "\n\n" + "#".repeat(Number(tag[1])) + " " + text.trim() + "\n\n";
    if (tag === "br") return "\n";
    if (tag === "li") {
      const number = node.parentElement?.localName === "ol" ? [...node.parentElement.children].indexOf(node) + 1 : 0;
      return "\n" + (number ? number + ". " : "- ") + text.trim();
    }
    if (tag === "a" && node.hasAttribute("href")) return "[" + text.trim() + "](<" + node.getAttribute("href").replace(/>/g,"%3E") + ">)";
    if ((tag === "strong" || tag === "b") && text.trim()) return "**" + text.trim() + "**";
    if ((tag === "em" || tag === "i") && text.trim()) return "*" + text.trim() + "*";
    if (["p","div","ul","ol","section","article","blockquote","tr"].includes(tag)) return "\n\n" + text.trim() + "\n\n";
    return text;
  }
  function locate(target) {
    if (target.ref) {
      if (!params.snapshotId || !snapshot || snapshot.binding !== binding) return [];
      const element = snapshot.refs.get(target.ref);
      return element?.isConnected ? [element] : [];
    }
    const selector = target.selector || target.find?.selector;
    if (selector && !target.find) return [...document.querySelectorAll(selector)];
    if (!selector && (!target.find || (!target.find.role && !target.find.name))) return [];
    const matches = [...document.querySelectorAll(selector || "input,textarea,select,[contenteditable]," + actionSelector)].filter(element =>
      (selector || allowed(element) || safeAction(element)) &&
      (!target.find.role || target.find.role === roleOf(element)) &&
      (!target.find.name || target.find.name === (basicAgreement(element) || (editable(element) ? label(element) : actionName(element)))));
    if (target.find.nth === undefined) return matches;
    return Number.isInteger(target.find.nth) && matches[target.find.nth] ? [matches[target.find.nth]] : [];
  }
  if (method === "query" && params.observe === true) {
    let matches;
    try { matches = locate(params).filter(visible); } catch { return fail("INVALID_SELECTOR", "观察目标无效。"); }
    if (matches.length !== 1) return {result: {count: matches.length}};
    const element = matches[0];
    const state = {count: 1, selector: selectorFor(element), text: readableText(element, 1500)};
    if (allowed(element)) {
      state.value = fieldValue(element);
      state.displayValue = readValue(element);
      if (["radio","checkbox"].includes(element.type)) state.checked = element.checked;
    }
    if (publicHref(element)) state.href = publicHref(element);
    return {result: state};
  }
  if (method === "read_text") {
    const format = params.format ?? "markdown";
    if (!["text", "markdown"].includes(format)) return fail("UNSUPPORTED_FORMAT", "请选择 text 或 markdown。");
    const root = document.querySelector("main,article,[role=main]") || document.body;
    const flags = {};
    const text = format === "text" ? readableText(root, 32001) : markdown(publicTree(root, 100000, flags)).replace(/\n{3,}/g,"\n\n").trim();
    return {result: {title: document.title, url: location.href, format, text: text.slice(0, 32000), truncated: !!flags.truncated || text.length > 32000}};
  }
  if (method === "query") {
    const htmlLimit = params.html === true ? 1200 : params.html || 0;
    if (!Number.isInteger(htmlLimit) || htmlLimit < 0 || htmlLimit > 10000) return fail("INVALID_PARAMS", "HTML 摘录长度应为 1 到 10000。");
    const extract = params.extract;
    if (extract && (typeof extract !== "object" || Array.isArray(extract) || Object.keys(extract).length > 32)) return fail("INVALID_PARAMS", "extract 需要最多 32 个字段。");
    const specs = [];
    for (const [name, source] of Object.entries(extract || {})) {
      if (typeof source !== "string" || !source.length || ["__proto__","constructor","prototype"].includes(name)) return fail("INVALID_PARAMS", "无效的提取字段。");
      const match = source.match(/^(.*?)@([a-zA-Z][\w-]*)$/);
      const attribute = match?.[2] || null;
      if (attribute && !["href","id","class","role","title","aria-label","name","alt","value","checked"].includes(attribute)) return fail("ATTRIBUTE_BLOCKED", "不能读取此属性。");
      const selector = match ? match[1] : source;
      try { if (selector) document.createDocumentFragment().querySelector(selector); } catch { return fail("INVALID_SELECTOR", "提取子选择器无效。"); }
      specs.push({name,selector,attribute});
    }
    if (!params.selector && !params.contains) return fail("INVALID_PARAMS", "请选择 selector 或 contains 条件。");
    const limit = params.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail("INVALID_PARAMS", "查询数量须在 1 到 100 之间。");
    let candidates;
    try { candidates = document.querySelectorAll(params.selector || "h1,h2,h3,p,li,dt,dd,td,th,label,span,button,a,[role=option],[role=status]"); }
    catch { return fail("INVALID_SELECTOR", "查询选择器无效。"); }
    const rows = [];
    for (const element of candidates) {
      if (!visible(element) || element.closest(omitted)) continue;
      const text = readableText(element, 1500);
      if (params.contains && !text.toLocaleLowerCase().includes(String(params.contains).toLocaleLowerCase())) continue;
      const row = {selector: selectorFor(element), text};
      if (htmlLimit) row.html = (publicTree(element, htmlLimit * 2)?.outerHTML || "").slice(0,htmlLimit);
      if (specs.length) {
        row.extracted = Object.create(null);
        for (const {name,selector,attribute} of specs) {
          const node = selector ? element.querySelector(selector) : element;
          let value = null;
          if (node && visible(node) && (!node.closest(omitted) || allowed(node))) {
            if (!attribute) value = readableText(node, 1500);
            else if (attribute === "href") value = publicHref(node);
            else if (attribute === "value") value = allowed(node) ? fieldValue(node) : null;
            else if (attribute === "checked") value = allowed(node) && ["radio","checkbox"].includes(node.type) ? node.checked : null;
            else value = node.getAttribute(attribute);
          }
          row.extracted[name] = value;
        }
      }
      rows.push(row);
      if (rows.length === limit) break;
    }
    return {result: {rows}};
  }
  if (method === "wait") {
    if (params.for === "idle") return fail("NETWORK_IDLE_UNAVAILABLE","文档侧无法证实所有网络请求已完成，可等待具体选择器或文本。");
    if (params.for === "dom_idle") {
      const host = frame || root;
      let state = host.__localBrowserIdle;
      if (!state || state.binding !== binding) {
        state?.observer.disconnect();
        state = {binding, last:Date.now()};
        state.observer = new view.MutationObserver(() => { state.last = Date.now(); });
        state.observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});
        host.__localBrowserIdle = state;
        view.setTimeout(() => {
          if (host.__localBrowserIdle === state) { state.observer.disconnect(); delete host.__localBrowserIdle; }
        },16000);
      }
      const matched = document.readyState === "complete" && Date.now() - state.last >= 300;
      if (matched) { state.observer.disconnect(); delete host.__localBrowserIdle; }
      return {result:{matched,observed:"dom",quietMs:300}};
    }
    if (!["selector","text"].includes(params.for) || !params.value) return fail("INVALID_PARAMS", "等待支持非空文本或选择器。");
    let matched;
    try {
      matched = params.for === "selector" ? [...document.querySelectorAll(params.value)].some(visible) :
        readableText(document.body, 64000).includes(params.value);
    } catch { return fail("INVALID_PARAMS", "等待条件无效。"); }
    return {result: {matched}};
  }
  function resolve(target, predicate = allowed) {
    const matches = locate(target);
    return matches.length === 1 && predicate(matches[0]) ? matches[0] : null;
  }
  if (params.real === true && preflight !== "prepareTrusted") return fail("TRUSTED_INPUT_UNAVAILABLE", "当前控件无法使用浏览器真实输入。");
  if (params.submit || params.submitRef || params.dragTo) return fail("ACTION_BLOCKED", "此操作超出当前网页授权范围。");
  const expect = params.expect;
  if (expect != null && (!["click","type","select"].includes(method) || typeof expect !== "object" ||
    !Object.keys(expect).length || Object.entries(expect).some(([key,value]) =>
      ["gone","checked"].includes(key) ? typeof value !== "boolean" : !["text","value","appears"].includes(key) || typeof value !== "string"))) {
    return fail("UNSUPPORTED_EXPECTATION", "预期结果支持 checked、value、text、gone 和 appears。");
  }
  async function complete(result, original) {
    if (!expect) return {result};
    const deadline = Date.now() + (method==="click" ? 1800 : 350);
    let failed;
    do {
      if (!documentIsCurrent()) return fail("READBACK_FAILED", "操作后网页地址已变更，请重新核对。");
      const nodes = locate(params);
      const current = nodes.length === 1 && visible(nodes[0]) ? nodes[0] : null;
      failed = Object.keys(expect).filter(key => {
        if (key === "gone") return (!original.isConnected) !== expect.gone;
        if (key === "checked") return !current || !allowed(current) || current.checked !== expect.checked;
        if (key === "value") return !current || !allowed(current) || fieldValue(current) !== expect.value;
        if (key === "text") return !current || !readableText(current, 3000).includes(expect.text);
        let seen = false;
        try { seen = [...document.querySelectorAll(expect.appears)].some(visible); }
        catch { /* 普通文字不是有效 CSS 时继续按网页可见文字核对。 */ }
        return !seen && !readableText(document.body, 32000).includes(expect.appears);
      });
      if (!failed.length) return {result: {...result, verification: {passed:true}}};
      if (Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 60));
    } while (true);
    return fail("EXPECTATION_FAILED", "操作已发出，未观察到预期结果（" + failed.join(", ") + "）。请核对网页后再决定是否重试。");
  }
  if (method === "scroll") {
    const times = params.times ?? 1, pause = params.wait ?? 700;
    if (!Number.isInteger(times) || times < 1 || times > 50 || !Number.isInteger(pause) || pause < 0 ||
      (times - 1) * pause > 10000) return fail("INVALID_PARAMS","滚动次数须为 1 到 50，累计间隔最多 10 秒。");
    if (params.to != null && !["top", "bottom"].includes(params.to)) return fail("INVALID_PARAMS", "未知的滚动方向。");
    const scrollable = element => visible(element) && element.scrollHeight > element.clientHeight &&
      /auto|scroll/.test(getComputedStyle(element).overflowY);
    let element = document.scrollingElement;
    if (params.ref) {
      let target = resolve(params,visible);
      if (!target) return fail("FIELD_UNAVAILABLE","滚动目标不可用。");
      while (target && !scrollable(target)) target = target.parentElement;
      element = target || element;
    } else if (element && element.scrollHeight <= element.clientHeight) {
      const inner = [...document.querySelectorAll("main,section,article,div,ul,[role=listbox]")].filter(scrollable);
      inner.sort((a,b) => b.clientHeight*b.clientWidth - a.clientHeight*a.clientWidth);
      element = inner[0] || element;
    }
    if (!element) return fail("FIELD_UNAVAILABLE","滚动目标不可用。");
    const before = element.scrollTop;
    let completed = 0;
    for (; completed < times;) {
      if (!documentIsCurrent() || !element.isConnected) return fail("PAGE_CHANGED","滚动期间网页变化，已执行 " + completed + " 次。");
      const start = element.scrollTop;
      const top = params.to === "top" ? 0 : params.to === "bottom" ? element.scrollHeight : start + element.clientHeight;
      element.scrollTo({top, behavior:"instant"});
      completed++;
      if (element.scrollTop === start || completed === times) break;
      if (pause) await new Promise(resolve => setTimeout(resolve,pause));
    }
    return {result: {before, after:element.scrollTop, moved:element.scrollTop !== before, completed}};
  }
  if (method === "key") {
    const keys = Array.isArray(params.key) ? params.key : [params.key];
    const count = params.repeat ?? 1;
    if (!keys.length || !Number.isInteger(count) || count < 1 || keys.length * count > 50) return fail("INVALID_PARAMS","单次最多发送 50 个导航键。");
    const sequence = [];
    for (const spec of keys) {
      if (typeof spec !== "string") return fail("UNSUPPORTED_KEY","无效的按键。");
      const parts = spec.toLowerCase().split("+");
      const keyName = parts.pop();
      const base = ["Escape","Tab","ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Home","End","PageUp","PageDown","a"].find(name => name.toLowerCase() === keyName);
      const modifiers = new Set(parts);
      const selectAll = keyName === "a" && (spec.toLowerCase() === "ctrl+a" || spec.toLowerCase() === "meta+a");
      const navigateKey = base && keyName !== "a" && parts.every(mod => mod === "shift" ||
        (["ctrl","meta"].includes(mod) && ["arrowleft","arrowright","home","end"].includes(keyName)));
      if (!navigateKey && !selectAll) return fail("UNSUPPORTED_KEY", "该按键可能提交、编辑或操作系统，请手动处理。");
      sequence.push({key:base, code:base === "a" ? "KeyA" : base, ctrlKey:modifiers.has("ctrl"), shiftKey:modifiers.has("shift"), metaKey:modifiers.has("meta")});
    }
    const element = params.ref || params.selector || params.find ? resolve(params) : document.activeElement;
    if (!element || !allowed(element)) return fail("FIELD_UNAVAILABLE", "请选择一个普通表单控件。");
    if (preflight === "prepareTrusted") {
      // 多键序列中的 Tab 可能改变焦点，保留原有绑定单一控件的序列语义。
      if (sequence.length * count > 1 && sequence.some(item => item.key === "Tab")) return {result:{usePageInput:true}};
      element.focus();
      if (document.activeElement !== element || !allowed(element)) return fail("FIELD_UNAVAILABLE","目标未获得焦点。");
      return {result:{sequence,count}};
    }
    let dispatched = 0;
    for (let i = 0; i < count; i++) for (const init of sequence) {
      if (!documentIsCurrent() || !element.isConnected || !allowed(element)) return fail("PAGE_CHANGED","发送按键期间目标变化，已发送 " + dispatched + " 个键。");
      element.dispatchEvent(new KeyboardEvent("keydown", {...init, bubbles:true, cancelable:true}));
      dispatched++;
      if (documentIsCurrent() && element.isConnected) element.dispatchEvent(new KeyboardEvent("keyup", {...init, bubbles:true, cancelable:true}));
    }
    return {result: {keys, dispatched:true, events:dispatched, trusted:false}};
  }
  if (method === "click") {
    let element;
    try {
      const candidates=locate(params);
      if(!candidates.length)return fail(params.ref?"STALE_SNAPSHOT":"TARGET_NOT_FOUND","未找到控件，请重新查看页面。");
      if(candidates.length!==1)return fail("TARGET_AMBIGUOUS","匹配到多个控件，请指定唯一目标。");
      const node=candidates[0];
      if(!visible(node))return fail("TARGET_HIDDEN","控件已隐藏或没有可见尺寸。");
      if((allowed(node) && ["radio","checkbox"].includes(node.type)) || safeAction(node))element=node;
    }
    catch { return fail("INVALID_SELECTOR", "点击选择器无效。"); }
    if (!element) return fail("ACTION_BLOCKED", "需要唯一、可见且允许点击的普通控件。");
    if (basicAgreement(element) && (element.checked || expect?.checked === false))
      return fail("ACTION_BLOCKED","基础协议只允许勾选，不能反向切换。");
    const selector = selectorFor(element);
    if (preflight === "prepareTrusted") {
      element.scrollIntoView({block:"nearest",behavior:"instant"});
      const rect = element.getBoundingClientRect(), x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      if (!element.contains(document.elementFromPoint(x,y))) {
        element.scrollIntoView({block:"center",behavior:"instant"});
        return fail("TARGET_OBSCURED","目标被遮挡，未点击。请检查弹窗或固定栏。");
      }
      root.__pbsFinishTrusted = () => {
        const result = {selector,dispatched:true,trusted:true};
        if (element.type === "radio" && (!element.isConnected || !element.checked)) return fail("READBACK_FAILED","未能确认单选项已经选中。");
        if (["checkbox","radio"].includes(element.type)) result.checked = element.checked;
        if (element.type === "radio") result.value = readValue(element);
        return complete(result,element);
      };
      return {result:{x,y}};
    }
    element.click();
    if (element.type !== "radio") return complete({selector, dispatched:true, trusted:false,
      ...(element.type === "checkbox" ? {checked:element.checked} : {})}, element);
    if (!documentIsCurrent() || !element.isConnected || !element.checked) return fail("READBACK_FAILED", "未能确认单选项已经选中。");
    return complete({checked:true, value:readValue(element)}, element);
  }
  const fields = method === "fill" ? params.fields : [params];
  if (!["fill", "type", "select"].includes(method)) return fail("UNSUPPORTED_METHOD", "当前方法不受支持。");
  if (!Array.isArray(fields) || !fields.length) return fail("INVALID_PARAMS", "请提供需要填写的字段。");
  const targets = [];
  const seen = new Set();
  // 先核对整批，避免后续选择器拼错却已改动前面的字段。
  for (const field of fields) {
    const check = field?.check;
    const value = field?.values ?? field?.text ?? field?.value;
    const values = Array.isArray(value);
    if (!field || (check === undefined ? (values ? value.some(item => typeof item !== "string") : typeof value !== "string") :
      (method !== "fill" || typeof check !== "boolean" || field.text !== undefined || field.value !== undefined))) {
      return fail("INVALID_PARAMS", "每个字段应提供文本值或明确的勾选状态。");
    }
    let element;
    try { element = resolve(field); }
    catch { return fail("INVALID_SELECTOR", "字段选择器格式错误。"); }
    if (!element || seen.has(element)) return fail("FIELD_UNAVAILABLE", "字段缺失、重复、受保护或无法编辑。");
    if (kitEditor(element) && (method !== "type" || preflight !== "prepareTrusted"))
      return fail("TRUSTED_INPUT_UNAVAILABLE","富文本编辑器仅支持 type 真实输入，请使用 type 并核对页面预览。");
    if (basicAgreement(element) && check !== true) return fail("ACTION_BLOCKED","基础协议只允许明确勾选。");
    seen.add(element);
    const select = element instanceof HTMLSelectElement;
    const toggle = ["radio","checkbox"].includes(element.type);
    if ((method === "select" && !select) || (method === "type" && select) ||
      (values && (!select || !element.multiple)) || toggle !== (check !== undefined) || (element.type === "radio" && !check && element.checked)) {
      return fail("FIELD_UNAVAILABLE", "操作与控件类型不匹配。");
    }
    let options;
    if (select) {
      options = [];
      for (const requested of values ? value : [value]) {
        const matches = [...element.options].filter(item => !item.disabled && !item.closest("optgroup[disabled]") &&
          (item.value === requested || item.label.trim() === requested));
        if (matches.length !== 1 || options.includes(matches[0])) return fail("OPTION_UNAVAILABLE","每个值都需要唯一且可用的选项。");
        options.push(matches[0]);
      }
      if (element.multiple && [...element.selectedOptions].some(item => item.disabled || item.closest("optgroup[disabled]"))) {
        return fail("OPTION_UNAVAILABLE","已选项中含有禁用项，不能替换整个选择。");
      }
    }
    targets.push({element, field, options, value, check});
  }
  let applied = 0;
  if (preflight === "prepareTrusted") {
    const {element,field} = targets[0];
    // 日期和数字等专用控件有浏览器格式约束，保留原有赋值及读回行为。
    if (field.real !== true && element instanceof HTMLInputElement && ["date","month","number"].includes(element.type))
      return {result:{usePageInput:true}};
    element.focus();
    if (document.activeElement !== element || !allowed(element)) return fail("FIELD_UNAVAILABLE","目标未获得焦点。");
    if (kitEditor(element) || plainEditor(element)) {
      const range = document.createRange();
      range.selectNodeContents(element);
      if (field.clear === false) range.collapse(false);
      const selection = view.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } else if (field.clear !== false) element.select();
    else if (element.selectionEnd != null) element.setSelectionRange(element.value.length,element.value.length);
    else if (field.real !== true) return {result:{usePageInput:true}};
    if (!documentIsCurrent() || document.activeElement !== element || resolve(field) !== element)
      return fail("FIELD_UNAVAILABLE","输入前焦点或目标发生变化。");
    root.__pbsFinishTrusted = () => {
      const current = documentIsCurrent() && resolve(field);
      if (kitEditor(element) && current !== element) return fail("READBACK_FAILED","富文本编辑器已被替换，请核对页面。");
      if (!current) return fail("READBACK_FAILED","输入后无法读回目标。");
      return complete({trusted:true,fields:[{selector:selectorFor(current),...(field.ref ? {ref:field.ref} : {}),value:fieldValue(current)}]},element);
    };
    return {result:{ready:true}};
  }
  if (preflight) return {result:{validated:targets.length}};
  for (const {element, field, options, value, check} of targets) {
    if (!documentIsCurrent() || resolve(field) !== element ||
      options?.some(option => !option.isConnected || option.closest("select") !== element || option.disabled || option.closest("optgroup[disabled]"))) {
      return fail("PAGE_CHANGED", "网页在填写期间发生变化，已操作字段数 " + applied + "，请先重新查看。");
    }
    if (check !== undefined) {
      if (element.checked !== check) element.click();
      applied++;
      continue;
    }
    if (options) {
      if (element.multiple) for (const item of element.options) item.selected = options.includes(item);
      else element.selectedIndex = options[0].index;
    } else if (plainEditor(element)) {
      const intended = field.clear === false ? element.innerText + value : value;
      const before = new view.InputEvent("beforeinput",{bubbles:true,cancelable:true,inputType:"insertReplacementText",data:value});
      if (!element.dispatchEvent(before) || !documentIsCurrent() || !element.isConnected || !allowed(element)) {
        return fail("WRITE_BLOCKED","编辑器未接受替换或已变化，请核对已有输入。");
      }
      element.innerText = intended;
    }
    else {
      const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const intended = field.clear === false ? element.value + value : value;
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, intended);
    }
    applied++;
    element.dispatchEvent(new Event("input", {bubbles: true, composed: true}));
    if (element.isConnected && documentIsCurrent()) element.dispatchEvent(new Event("change", {bubbles: true}));
  }
  await Promise.resolve();
  const values = [];
  for (const {field, options, check} of targets) {
    const current = documentIsCurrent() && resolve(field);
    if (!current) return fail("READBACK_FAILED", "已触发填写，网页变化导致读回失败，请先重新查看。");
    if (options && (current.selectedOptions.length !== options.length || options.some(option => ![...current.selectedOptions].includes(option)))) {
      return fail("READBACK_FAILED","下拉选项未保持选中状态。");
    }
    if (check !== undefined && check !== current.checked) return fail("READBACK_FAILED","勾选状态未匹配。");
    values.push({selector: selectorFor(current), ...(field.ref ? {ref: field.ref} : {}), value:fieldValue(current),
      ...(check === undefined ? {} : {checked:current.checked})});
  }
  return complete({fields: values}, targets[0].element);
}
