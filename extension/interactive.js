import { borrowNetworkDebugger } from './network-tools.js';
import { runPageJob, stableClick } from './frames.js';

function problem(code,message) {throw Object.assign(new Error(message),{code});}

// 此函数在授权文档内运行，坐标统一使用 CSS 像素，避免设备 DPI 或预览缩放改变点击位置。
function screenshotRegion(params, binding) {
  let x = 0, y = 0, width = innerWidth, height = innerHeight;
  if (params.ref) {
    const match = /^(e[1-9]\d*)(?:@f([1-9]\d*))?$/.exec(params.ref);
    const registry = globalThis.__localBrowserFrames;
    const frame = match?.[2] && registry?.slots[Number(match[2])];
    const store = frame ? frame.snapshot : globalThis.__localBrowserSnapshot;
    if (!match || (match[2] && !frame) || !store || store.binding !== binding || store.id !== params.snapshotId) {
      throw new Error('快照引用已失效，请重新观察网页');
    }
    const el = store.refs.get(match[1]);
    if (!el?.isConnected) throw new Error('截图目标已离开文档');
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const rect = el.getBoundingClientRect();
    ({ x, y, width, height } = rect);
    for (let slot = frame; slot; slot = slot.parent) {
      const host = slot.element;
      if (!host.isConnected || host.contentDocument !== slot.document || slot.document.URL !== slot.url) throw new Error('子文档已经改变');
      const box = host.getBoundingClientRect();
      const scaleX = box.width / host.offsetWidth, scaleY = box.height / host.offsetHeight;
      x = box.left + (host.clientLeft + x) * scaleX;
      y = box.top + (host.clientTop + y) * scaleY;
      width *= scaleX; height *= scaleY;
    }
    if (!(width > 0 && height > 0)) throw new Error('截图目标没有可见尺寸');
  }
  return { x: x + scrollX, y: y + scrollY, width, height, viewportX: x, viewportY: y };
}

async function encodeScreenshot(data, region, params, tabId) {
  const scale = params.full || params.fullPage ? 1 : 0.6;
  const mimeType = scale === 1 ? 'image/png' : 'image/jpeg';
  const width = Math.max(1, Math.round(region.width * scale));
  const height = Math.max(1, Math.round(region.height * scale));
  const raw = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([raw], { type: 'image/png' }));
  const result = {tabId, mimeType, width, height, scale, viewportX: region.viewportX, viewportY: region.viewportY};
  try {
    if (mimeType === 'image/png' && bitmap.width === width && bitmap.height === height) return {...result, image: data};
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { alpha: mimeType !== 'image/jpeg' });
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: mimeType, quality: 0.8 });
    const image = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.readAsDataURL(blob);
    });
    return {...result, image};
  } finally { bitmap.close(); }
}

export async function captureOrInput(job,grant,flags,inject) {
  const {method,params:p}=job;
  const target={tabId:grant.tabId};
  if (method==='screenshot' && p.fullPage && p.ref) problem('INVALID_PARAMS','不能同时指定整页和单一控件截图');
  if(method==='screenshot' && !flags?.debug) {
    if(p.fullPage||p.ref)problem('PERMISSION_DENIED','整页或控件截图需要网站调试权限');
    const tab=await chrome.tabs.get(grant.tabId);
    if(p.focus===true && !tab.active)await chrome.tabs.update(grant.tabId,{active:true});
    const active=async()=>(await chrome.tabs.query({active:true,windowId:tab.windowId}))[0]?.id;
    if(await active()!==grant.tabId)problem('PERMISSION_DENIED','后台截图需要网站调试权限。请提示用户手动切到目标页后再截图，勿反复请求前台。');
    const region = await inject(grant,screenshotRegion,p,grant.binding);
    const image=await chrome.tabs.captureVisibleTab(tab.windowId,{format:'png'});
    if(await active()!==grant.tabId || await inject(grant,()=>location.href)!==grant.url)problem('TARGET_CHANGED','截图期间目标已改变');
    return encodeScreenshot(image.split(',')[1],region,p,grant.tabId);
  }
  if(!flags?.debug||!await chrome.permissions.contains({permissions:['debugger']}))problem('PERMISSION_DENIED','请为此网站授权 Chrome 调试器');
  const attempt=crypto.randomUUID();
  // 注入脚本直接返回可序列化的错误，避免脚本异常在 Chrome 中丢失后变成空坐标。
  function locateOnPage(opts,method,binding,url,attempt){
    const fail=(code,message)=>({code,message});
    if(location.href!==url)return fail('DOCUMENT_CHANGED','网页已变化，请重新获取快照。');
    const store=globalThis.__localBrowserSnapshot;
    let el;
    if((opts.ref||opts.snapshotId) && (!opts.snapshotId||!store||store.binding!==binding||store.id!==opts.snapshotId))
      return fail('STALE_SNAPSHOT','快照已失效，请重新观察网页。');
    if(opts.ref){
      el=store.refs.get(opts.ref);
    } else if(opts.selector||opts.find?.selector){
      let found;
      try { found=document.querySelectorAll(opts.selector||opts.find.selector); }
      catch {return fail('INVALID_SELECTOR','控件选择器无效。');}
      if(found.length>1)return fail('TARGET_AMBIGUOUS','匹配到多个控件，请指定唯一目标。');
      if(found.length===1) el=found[0];
    } else if(opts.find){
      const found=[...document.querySelectorAll('input,textarea,select,button,a[href],[role]')].filter(node=>{
        const role=node.getAttribute('role')||({BUTTON:'button',A:'link',SELECT:'combobox',TEXTAREA:'textbox'}[node.tagName])||(node.type==='radio'?'radio':'textbox');
        const name=node.getAttribute('aria-label')||[...node.labels||[]].map(l=>l.innerText.trim()).join(' ')||node.innerText?.trim()||node.placeholder;
        return (!opts.find.role||opts.find.role===role)&&(!opts.find.name||opts.find.name===name)&&node.getClientRects().length;
      });
      if(opts.find.nth!=null)el=found[opts.find.nth];
      else if(found.length>1)return fail('TARGET_AMBIGUOUS','匹配到多个控件，请指定唯一目标。');
      else el=found[0];
    } else if(Number.isFinite(opts.x)&&Number.isFinite(opts.y))el=document.elementFromPoint(opts.x,opts.y);
    else if(method==='key')el=document.activeElement;
    if(!el?.isConnected)return fail(opts.ref?'STALE_SNAPSHOT':'TARGET_NOT_FOUND','目标不存在或已被替换，请重新观察网页。');
    if(el.closest(':disabled,[aria-disabled=true]'))return fail('ACTION_BLOCKED','控件已禁用。');
    if(el.closest('[inert],[hidden],[aria-hidden=true]') ||
       !el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) || !el.getClientRects().length)
      return fail('TARGET_HIDDEN','控件已隐藏或没有可见尺寸。');
    // 绝对坐标不跟随滚动，二次命中其他元素时不能点到新目标。
    const fixed=opts.x!=null || opts.y!=null;
    if(fixed){
      const previous=globalThis.__pbsCoordinateTarget;
      if(previous?.attempt===attempt && previous.node.deref()!==el)return fail('TARGET_CHANGED','坐标目标发生变化，未点击。');
      globalThis.__pbsCoordinateTarget={attempt,node:new WeakRef(el)};
    }
    const field=el.closest('input,textarea,select,button,a,[role=button]')||el;
    // 自定义控件的坐标入口没有协议上下文。复选框及其标签统一交给标准表单入口核验。
    const checkbox=el.closest('input[type=checkbox]') || el.closest('label')?.control;
    if (method==='click' && el===checkbox && !opts.dragTo && opts.x==null && opts.y==null)
      return {standardCheckbox:true};
    if(checkbox?.type==='checkbox' || el.closest('.checkbox-agreement,[data-testid=checkboxAgreement]'))
      return fail('ACTION_BLOCKED','请通过标准勾选操作处理复选框。');
    const type=field.tagName==='BUTTON'&&!field.form?'button':field.type;
    const name=[type,field.name,field.autocomplete,field.getAttribute('aria-label'),field.textContent?.trim().slice(0,90)].join(' ');
    if(/password|file|submit|payment|captcha|one-time-code|checkout|验证码|支付|最终提交|确认投递|立即投递|提交申请/i.test(name))return fail('ACTION_BLOCKED','此控件需要用户操作');
    if(!fixed)el.scrollIntoView({block:'nearest',behavior:'instant'});
    if(method==='key'){
      el.focus();
      if(document.activeElement!==el||!el.isConnected)return fail('FOCUS_FAILED','按键目标未获得焦点');
    }
    const r=el.getBoundingClientRect(),x=opts.x??(r.left+r.width/2),y=opts.y??(r.top+r.height/2);
    const hit=document.elementFromPoint(x,y);
    if(!r.width||!r.height)return fail('TARGET_HIDDEN','控件没有可见尺寸。');
    if(!el.contains(hit)){
      if(!fixed)el.scrollIntoView({block:'center',behavior:'instant'});
      return fail('TARGET_OBSCURED','目标被遮挡，未派发输入。请检查弹窗或固定栏。');
    }
    return {x,y,width:r.width,height:r.height,pageX:r.left+scrollX,pageY:r.top+scrollY};
  }
  const locate=async()=>{
    const point=await inject(grant,locateOnPage,p,method,grant.binding,grant.url,attempt);
    if(!point)problem('LOCATION_FAILED','无法取得控件位置，未派发输入。请重新观察网页。');
    if(point.code)problem(point.code,point.message);
    return point;
  };
  const releaseNetworkDebugger=borrowNetworkDebugger(grant,job.sessionId);
  if(!releaseNetworkDebugger)await chrome.debugger.attach(target,'1.3');
  const send=(name,params={})=>chrome.debugger.sendCommand(target,name,params);
  const perform=async()=>{
    // 真实输入仅在授权文档仍存活时发送，调试会话在本次操作后释放。
    if(await inject(grant,()=>location.href)!==grant.url)problem('TARGET_CHANGED','目标网页已经变化。');
    if(method==='screenshot'){
      const capture={format:'png',captureBeyondViewport:Boolean(p.fullPage||p.ref)};
      let region = await inject(grant,screenshotRegion,p,grant.binding);
      if(p.fullPage){
        const {cssContentSize:r}=await send('Page.getLayoutMetrics');
        region={...r, viewportX:r.x-region.x,viewportY:r.y-region.y};
      }
      if(p.ref||p.fullPage) capture.clip={x:region.x,y:region.y,width:region.width,height:region.height,scale:1};
      await inject(grant,()=>{if(globalThis.__pbsIndicator)globalThis.__pbsIndicator.style.visibility='hidden';});
      let data;
      try { ({data}=await send('Page.captureScreenshot',capture)); }
      finally { await inject(grant,()=>{if(globalThis.__pbsIndicator)globalThis.__pbsIndicator.style.visibility='';}).catch(()=>undefined); }
      if(await inject(grant,()=>location.href)!==grant.url)problem('TARGET_CHANGED','截图目标已变化');
      return encodeScreenshot(data,region,p,grant.tabId);
    }
    const pos=method==='click'?await stableClick(locate,job):await locate();
    // 先释放本次调试会话，再让标准勾选入口重新核对权限与当前状态。
    if(pos.standardCheckbox)return pos;
    const mouse=(type,x,y,pressed)=>send('Input.dispatchMouseEvent',{type,x,y,button:'left',buttons:pressed?1:0,clickCount:1});
    if(method==='click'){
      await mouse('mousePressed',pos.x,pos.y,true);
      if(p.dragTo) await mouse('mouseMoved',p.dragTo.x,p.dragTo.y,true);
      await mouse('mouseReleased',p.dragTo?.x??pos.x,p.dragTo?.y??pos.y,false);
    } else {
      const keys=Array.isArray(p.key)?p.key:[p.key],last=keys.at(-1);
      const modifiers=keys.slice(0,-1).reduce((n,k)=>n|({Alt:1,Control:2,Ctrl:2,Meta:4,Shift:8}[k]||0),0);
      if(last==='Enter')problem('REQUIRES_USER','回车可能提交表单，请用户确认');
      const repeats=Math.max(1,Math.min(20,p.repeat??1));
      for(let n=0;n<repeats;n++)for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:last,modifiers});
    }
    return {tabId:grant.tabId,dispatched:true,trusted:true};
  };
  let result;
  try { result=await perform(); } finally {
    if(releaseNetworkDebugger)releaseNetworkDebugger();
    else await chrome.debugger.detach(target).catch(()=>undefined);
  }
  return result.standardCheckbox ? runPageJob(job,grant,grant.url,flags) : result;
}
