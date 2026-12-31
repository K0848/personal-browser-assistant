import {operateOnPage} from "./page.js";
import {borrowNetworkDebugger} from "./network-tools.js";
import {siteAccess} from "./access-policy.js";

// 在扩展后台等布局稳定，避免依赖隐藏网页里可能暂停的动画帧。这里只重查位置，绝不派发输入。
export async function stableClick(probe,job){
  const deadline=Math.min(Date.now()+1200,job.expiresAt??Infinity);
  let last,reason;
  do {
    if(job.expiresAt && Date.now()>=job.expiresAt)reject('QUEUE_TIMEOUT','点击前任务已过期。');
    try {
      const point=await probe();
      if(point?.standardCheckbox || point?.usePageInput)return point;
      if(!Number.isFinite(point?.x)||!Number.isFinite(point?.y))
        reject('LOCATION_FAILED','没有取得有效坐标，未点击。请重新获取快照。');
      if(last && Math.abs(point.x-last.x)<0.5 && Math.abs(point.y-last.y)<0.5){
        if(job.expiresAt && Date.now()>=job.expiresAt)reject('QUEUE_TIMEOUT','点击前任务已过期。');
        return point;
      }
      last=point;
      reason=null;
    }catch(error){
      if(!['TARGET_HIDDEN','TARGET_OBSCURED','TARGET_NOT_FOUND'].includes(error.code) ||
         job.params?.x!=null || job.params?.y!=null)throw error;
      reason=error;
      last=null;
    }
    if(Date.now()+60>deadline)break;
    await new Promise(resolve=>setTimeout(resolve,60));
  }while(Date.now()<=deadline);
  if(reason)throw reason;
  reject('TARGET_MOVING','控件位置仍在变化，未点击。请重新观察页面。');
}

// 在顶层隔离世界只读取同源 DOM。外源地址取自可见 iframe 自身的 src，不读取其子文档。
function registerFrames(expectedUrl, binding, id) {
  if (location.href !== expectedUrl) return {error:{code:"URL_MISMATCH",message:"授权网页地址已改变。"}};
  const slots = [null];
  const foreign = [];
  let unavailable = 0;
  function visit(doc, parent) {
    for (const element of doc.querySelectorAll("iframe,frame")) {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height || element.closest('[hidden],[inert],[aria-hidden=true]') ||
        doc.defaultView.getComputedStyle(element).visibility !== "visible") continue;
      let transparent = false;
      for (let node = element; node; node = node.parentElement) {
        if (doc.defaultView.getComputedStyle(node).opacity === "0") { transparent = true; break; }
      }
      if (transparent) continue;
      const child = element.contentDocument;
      if (!child || child.defaultView.origin !== window.origin || child.readyState === "loading") {
        unavailable++;
        if (!child && element.src && (!element.hasAttribute("sandbox") || element.sandbox.contains("allow-same-origin"))) {
          try {
            const url = new URL(element.src);
            if (["https:","http:"].includes(url.protocol) && !url.username && !url.password && url.origin !== window.origin) {
              foreign.push({element,parent,url:url.href,origin:url.origin});
            }
          } catch { /* 非 HTTP(S) 或无法解析的框架没有可单独授权的站点。 */ }
        }
        continue;
      }
      const slot = {element,document:child,url:child.URL,parent};
      slots.push(slot);
      visit(child, slot);
    }
  }
  visit(document, null);
  globalThis.__localBrowserFrames = {binding,id,slots,foreign};
  return {result:{count:slots.length,unavailable,origins:[...new Set(foreign.map(item => item.origin))]}};
}
function foreignHost(expectedUrl,binding,id,mode,arg) {
  const store = globalThis.__localBrowserFrames;
  if (location.href !== expectedUrl || store?.id !== id || store.binding !== binding) {
    return {error:{code:"STALE_SNAPSHOT",message:"顶层文档或会话快照已改变。"}};
  }
  function inspect(host) {
    if (host.element.src !== host.url || (host.element.hasAttribute("sandbox") && !host.element.sandbox.contains("allow-same-origin"))) return null;
    const parents = [], framePath = [];
    for (let slot = host; slot; slot = slot.parent) {
      const el = slot.element;
      if (!el.isConnected || (slot !== host && (el.contentDocument !== slot.document || slot.document.URL !== slot.url))) return null;
      const rect = el.getBoundingClientRect(), view = el.ownerDocument.defaultView;
      if (!rect.width || !rect.height || el.closest('[hidden],[inert],[aria-hidden=true]') || view.getComputedStyle(el).visibility !== "visible") return null;
      for (let ancestor = el; ancestor; ancestor = ancestor.parentElement) if (view.getComputedStyle(ancestor).opacity === "0") return null;
      parents.push(el.ownerDocument.URL);
      let index = 0;
      while (index < view.frames.length && view.frames[index] !== el.contentWindow) index++;
      if (index === view.frames.length) return null;
      framePath.unshift(index);
    }
    // DOM 元素和 Chrome frame 信息必须唯一对应，同一父文档存在同址嵌入时拒绝猜测。
    const duplicates = [...host.element.ownerDocument.querySelectorAll("iframe,frame")].filter(el => el.src === host.url);
    if (duplicates.length !== 1) return null;
    return {url:host.url,origin:host.origin,parents,framePath};
  }
  if (mode === "list") {
    const rows = [];
    for (const [i,host] of store.foreign.entries()) {
      if (!arg.includes(host.origin)) continue;
      const row = inspect(host);
      if (row) rows.push({...row,index:store.slots.length+i});
    }
    return {result:rows};
  }
  if (arg.index < store.slots.length) return {result:null};
  const host = store.foreign[arg.index-store.slots.length];
  const live = host && inspect(host);
  if (!live) return {error:{code:"DOCUMENT_CHANGED",message:"嵌入页已变化或不再可见。"}};
  if (mode === "bind") host.route = arg;
  if (!host.route) return {error:{code:"NOT_AUTHORIZED",message:"该嵌入页从未在此快照中获得站点授权。"}};
  return {result:{...host.route,framePath:live.framePath}};
}
function reject(code,message) { throw Object.assign(new Error(message),{code}); }
async function frameAllowed(origin) {
  const flags = await siteAccess(origin);
  if (!flags?.frames || !flags.frameGrantId) return null;
  return await chrome.permissions.contains({permissions:["webNavigation"]}) ? flags.frameGrantId : null;
}
function splitRef(input) {
  if (!input?.ref) return {index:0, input};
  const match = /^e([1-9]\d*)(?:@f([1-9]\d*))?$/.exec(input.ref);
  if (!match) throw Object.assign(new Error("无效的网页快照引用。"), {code:"INVALID_REF"});
  return {index:Number(match[2] || 0), input:{...input, ref:"e" + match[1]}};
}
function withFrame(item, index) {
  return index ? {...item, frameIndex:index, ...(item.ref ? {ref:item.ref + "@f" + index} : {})} : item;
}
function present(snapshot) {
  const line = value => String(value ?? "").replace(/[\r\n\t]/g, " ").slice(0,350);
  snapshot.meta = 'snapshot="' + snapshot.snapshotId + '" url="' + snapshot.url.replace(/"/g,"%22") + '"';
  const lines = ["[snapshot " + snapshot.snapshotId + "]", line(snapshot.title), snapshot.url];
  for (const node of [...snapshot.fields,...snapshot.elements]) {
    lines.push("[" + node.ref + "] " + node.role + " " + line(node.name) +
      (node.value == null ? "" : " value=" + JSON.stringify(line(node.value))) +
      (node.checked == null ? "" : " checked=" + node.checked));
  }
  snapshot.text = lines.join("\n");
  return snapshot;
}
// 回读沿用准备输入时的原节点和校验函数，避免再次序列化整份页面脚本。
function finishTrusted(expectedUrl) {
  const finish = globalThis.__pbsFinishTrusted;
  delete globalThis.__pbsFinishTrusted;
  if (!finish || location.href !== expectedUrl)
    return {error:{code:"READBACK_FAILED",message:"操作后文档已变化，请重新观察。"}};
  return finish();
}
export async function runPageJob(job, grant, expectedUrl, access) {
  const {method,params = {}} = job;
  const binding = grant.binding ?? job.sessionId;
  const target = {tabId:grant.tabId,documentIds:[grant.documentId]};
  async function inject(func,args,documentId=grant.documentId) {
    let entry;
    try { [entry] = await chrome.scripting.executeScript({target:{...target,documentIds:[documentId]},func,args}); }
    catch { reject("DOCUMENT_CHANGED","授权文档不可用或已导航，请重新获取快照。"); }
    const payload = entry?.result;
    if (!payload || entry.documentId !== documentId) reject("DOCUMENT_CHANGED","已授权文档不可用，请重新观察。");
    if (payload.error) throw Object.assign(new Error(payload.error.message),{code:payload.error.code});
    return payload.result;
  }
  async function checkOwner() {
    const pauseKey = "skipSite:" + grant.tabId;
    const {grants = {}, [pauseKey]:paused} = await chrome.storage.session.get(["grants",pauseKey]);
    if (paused) reject("PERMISSION_DENIED","此网页已暂停。");
    const live = grants[grant.tabId];
    if (!grant.binding || !live || live.documentId !== grant.documentId || live.url !== expectedUrl ||
      live.binding !== binding || live.owner !== job.sessionId) reject("NOT_OWNER","顶层文档尚未由当前会话认领。");
    if (live.siteGranted) return !!await siteAccess(expectedUrl);
    // 用户手工选中的顶层网页可使用 activeTab；封禁站点仍优先于这次临时授权。
    const key = "siteAccess:" + new URL(expectedUrl).origin;
    return !(await chrome.storage.local.get(key))[key]?.blocked;
  }
  const host = (id,mode,arg) => inject(foreignHost,[expectedUrl,binding,id,mode,arg]);
  async function operate(input,index=0,id=null,check=false) {
    const activeId = id || input.snapshotId;
    if (index && !activeId) reject("STALE_SNAPSHOT","跨框架引用需要 snapshotId。");
    const route = index ? await host(activeId,"lookup",{index}) : null;
    if (!route) {
      // 每次操作重新读取本机选择，旧快照和调用方参数均不能解锁协议框。
      const allowBasic = !index && (method==='snapshot' || method==='click' ||
        (method==='fill' && input.fields?.some(f=>f.check===true))) &&
        (await chrome.storage.local.get('basicAgreements')).basicAgreements===true;
      return inject(operateOnPage,[method,expectedUrl,input,binding,id,index,check,null,null,allowBasic]);
    }
    if (!await checkOwner()) reject("PERMISSION_DENIED","当前顶层网页的站点权限不可用。");
    if (await frameAllowed(route.origin) !== route.frameGrantId) reject("PERMISSION_DENIED","嵌入页站点授权已更换或撤销。");
    const current = await chrome.webNavigation.getFrame({tabId:grant.tabId,documentId:route.documentId}).catch(() => null);
    if (!current || current.documentLifecycle !== "active" || current.errorOccurred || current.url !== route.url ||
      current.parentDocumentId !== route.parentDocumentId) reject("DOCUMENT_CHANGED","嵌入页已导航，请重新获取快照。");
    return inject(operateOnPage,[method,route.url,input,binding,id,0,check,route.origin,route.framePath],route.documentId);
  }
  // 身份证操作不能随普通 fields 分组传播到 iframe，也不接受隐式选页、通用填值或批次动作。
  if (method === "jobfillResidentId") {
    if (job.tabId !== grant.tabId || params.expectedUrl !== expectedUrl ||
        !params.snapshotId || Object.keys(params).some(k => !["expectedUrl","snapshotId","selector","jobTitle","number","userConfirmed"].includes(k)) ||
        !await checkOwner()) reject("ID_FIELD_BLOCKED","需要独立的网申身份证操作和原页授权。");
    return inject(operateOnPage,[method,expectedUrl,params,binding,null]);
  }
  if (method === "snapshot") {
    const id = crypto.randomUUID();
    const {count,unavailable,origins} = await inject(registerFrames,[expectedUrl,binding,id]);
    const merged = await operate(params,0,id);
    merged.frames = [];
    merged.unavailableFrames = unavailable;
    for (let index = 1; index < count; index++) {
      // registerFrames 已确认这段索引为同源子文档，operateOnPage 再检查节点存活和可见性。
      const page = await inject(operateOnPage,[method,expectedUrl,params,binding,id,index,false]);
      merged.frames.push({index,url:page.url,title:page.title});
      merged.fields.push(...page.fields.map(item => withFrame(item,index)));
      merged.elements.push(...page.elements.map(item => withFrame(item,index)));
    }
    const allowed = new Map();
    for (const origin of origins) {
      const frameGrantId = await frameAllowed(origin);
      if (frameGrantId) allowed.set(origin,frameGrantId);
    }
    if (allowed.size && await checkOwner()) {
      const rows = await host(id,"list",[...allowed.keys()]);
      const active = (await chrome.webNavigation.getAllFrames({tabId:grant.tabId}) || []).filter(item =>
        !item.errorOccurred && item.documentLifecycle === "active");
      const docs = new Map(active.map(item => [item.documentId,item]));
      for (const row of rows) {
        const matching = active.filter(item => {
          if (item.url !== row.url || item.frameType !== "sub_frame") return false;
          let ancestor = item;
          for (const url of row.parents) {
            ancestor = docs.get(ancestor.parentDocumentId);
            if (ancestor?.url !== url) return false;
          }
          return ancestor.documentId === grant.documentId;
        });
        if (matching.length !== 1) continue;
        const {documentId,parentDocumentId} = matching[0], index = row.index;
        await host(id,"bind",{index,documentId,parentDocumentId,origin:row.origin,url:row.url,frameGrantId:allowed.get(row.origin)});
        const page = await operate(params,index,id);
        merged.frames.push({index,url:page.url,title:page.title});
        merged.fields.push(...page.fields.map(item => withFrame(item,index)));
        merged.elements.push(...page.elements.map(item => withFrame(item,index)));
        merged.unavailableFrames--;
      }
    }
    return present(merged);
  }
  if (method !== "fill" || !Array.isArray(params.fields) || !params.fields.length) {
    const {index,input} = splitRef(params);
    // 默认真实输入只作用于有权限的顶层普通操作；子框架继续沿用其文档绑定和授权。
    const wantsInput = !index && input.real !== false && ["click","type","key"].includes(method);
    const canUseDebugger = wantsInput && (access ?? await siteAccess(expectedUrl))?.debug &&
      await chrome.permissions.contains({permissions:["debugger"]});
    if (input.real === true && !canUseDebugger) reject("PERMISSION_DENIED","当前页面未允许浏览器真实输入。");
    if (canUseDebugger) {
      const release = borrowNetworkDebugger(grant,job.sessionId);
      if (!release) await chrome.debugger.attach({tabId:grant.tabId},"1.3");
      const send = (name,args) => chrome.debugger.sendCommand({tabId:grant.tabId},name,args);
      try {
        const prepare=()=>operate(input,0,null,"prepareTrusted");
        const plan = method==='click' ? await stableClick(prepare,job) : await prepare();
        if (plan.usePageInput) return await operate(input);
        if (method === "click") {
          const mouse = {x:plan.x,y:plan.y,button:"left",clickCount:1};
          await send("Input.dispatchMouseEvent",{...mouse,type:"mousePressed",buttons:1});
          await send("Input.dispatchMouseEvent",{...mouse,type:"mouseReleased",buttons:0});
        } else if (method === "type") {
          if (input.text) await send("Input.insertText",{text:input.text});
          else if (input.clear !== false) {
            await send("Input.dispatchKeyEvent",{type:"rawKeyDown",key:"Backspace",windowsVirtualKeyCode:8});
            await send("Input.dispatchKeyEvent",{type:"keyUp",key:"Backspace",windowsVirtualKeyCode:8});
          }
        } else {
          let events = 0;
          for (let i=0;i<plan.count;i++) for (const key of plan.sequence) {
            const modifiers = (key.ctrlKey ? 2 : 0) | (key.metaKey ? 4 : 0) | (key.shiftKey ? 8 : 0);
            for (const type of ["keyDown","keyUp"]) await send("Input.dispatchKeyEvent",{type,key:key.key,code:key.code,modifiers});
            events++;
          }
          return {keys:[].concat(input.key),dispatched:true,trusted:true,events};
        }
        const result = await inject(finishTrusted,[expectedUrl]);
        return input.real === true ? {...result,tabId:grant.tabId,dispatched:true} : result;
      } finally {
        if (release) release();
        else await chrome.debugger.detach({tabId:grant.tabId}).catch(()=>undefined);
      }
    }
    return operate(input,index);
  }
  const groups = new Map();
  const ordered = [];
  for (const field of params.fields) {
    const {input,index} = splitRef(field);
    if (!groups.has(index)) groups.set(index,[]);
    groups.get(index).push(input);
    if (ordered.at(-1)?.index !== index) ordered.push({index,fields:[]});
    ordered.at(-1).fields.push(input);
  }
  // 先逐文档预检整个批次，再按原顺序单次填写。中途失败不回放先前的写操作。
  if (groups.size > 1) {
    for (const [index,fields] of groups) await operate({...params,fields},index,null,true);
  }
  const result = {fields:[]};
  for (const {index,fields} of ordered) {
    try {
      const done = await operate({...params,fields},index);
      result.fields.push(...done.fields.map(field => withFrame(field,index)));
    } catch (error) {
      if (!result.fields.length) throw error;
      throw Object.assign(new Error("此前已读回 " + result.fields.length + " 个字段。本段状态请核对，未重放操作。" + error.message),
        {code:"PARTIAL_FILL"});
    }
  }
  return result;
}
