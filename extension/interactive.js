import { borrowNetworkDebugger } from './network-tools.js';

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
    if(p.focus && !tab.active)await chrome.tabs.update(grant.tabId,{active:true});
    const active=async()=>(await chrome.tabs.query({active:true,windowId:tab.windowId}))[0]?.id;
    if(await active()!==grant.tabId)problem('PERMISSION_DENIED','后台截图需要网站调试权限');
    const region = await inject(grant,screenshotRegion,p,grant.binding);
    const image=await chrome.tabs.captureVisibleTab(tab.windowId,{format:'png'});
    if(await active()!==grant.tabId || await inject(grant,()=>location.href)!==grant.url)problem('TARGET_CHANGED','截图期间目标已改变');
    return encodeScreenshot(image.split(',')[1],region,p,grant.tabId);
  }
  if(!flags?.debug||!await chrome.permissions.contains({permissions:['debugger']}))problem('PERMISSION_DENIED','请为此网站授权 Chrome 调试器');
  const locate=async()=>inject(grant,(opts,method,binding)=>{
    const store=globalThis.__localBrowserSnapshot;
    let el;
    if((opts.ref||opts.snapshotId) && (!opts.snapshotId||!store||store.binding!==binding||store.id!==opts.snapshotId))
      throw new Error('快照已失效');
    if(opts.ref){
      el=store.refs.get(opts.ref);
    } else if(opts.selector||opts.find?.selector){
      const found=document.querySelectorAll(opts.selector||opts.find.selector);
      if(found.length===1) el=found[0];
    } else if(opts.find){
      const found=[...document.querySelectorAll('input,textarea,select,button,a[href],[role]')].filter(node=>{
        const role=node.getAttribute('role')||({BUTTON:'button',A:'link',SELECT:'combobox',TEXTAREA:'textbox'}[node.tagName])||(node.type==='radio'?'radio':'textbox');
        const name=node.getAttribute('aria-label')||[...node.labels||[]].map(l=>l.innerText.trim()).join(' ')||node.innerText?.trim()||node.placeholder;
        return (!opts.find.role||opts.find.role===role)&&(!opts.find.name||opts.find.name===name)&&node.getClientRects().length;
      });
      if(opts.find.nth!=null)el=found[opts.find.nth];else if(found.length===1)el=found[0];
    } else if(Number.isFinite(opts.x)&&Number.isFinite(opts.y))el=document.elementFromPoint(opts.x,opts.y);
    else if(method==='key')el=document.activeElement;
    if(!el?.isConnected)throw new Error('无法唯一定位目标');
    const field=el.closest('input,textarea,select,button,a,[role=button]')||el;
    const type=field.tagName==='BUTTON'&&!field.form?'button':field.type;
    const name=[type,field.name,field.autocomplete,field.getAttribute('aria-label'),field.textContent?.trim().slice(0,90)].join(' ');
    if(/password|file|submit|payment|captcha|one-time-code|checkout|验证码|支付|最终提交|确认投递|立即投递|提交申请/i.test(name))throw new Error('此控件需要用户操作');
    el.scrollIntoView({block:'nearest'});
    if(method==='key'){
      el.focus();
      if(document.activeElement!==el||!el.isConnected)throw new Error('按键目标未获得焦点');
    }
    const r=el.getBoundingClientRect(),x=opts.x??(r.left+r.width/2),y=opts.y??(r.top+r.height/2);
    const hit=document.elementFromPoint(x,y);
    if(!r.width||!r.height||!(el===hit||el.contains(hit)))throw new Error('控件不可见或被遮挡');
    return {x,y,width:r.width,height:r.height,pageX:r.left+scrollX,pageY:r.top+scrollY};
  },p,method,grant.binding);
  const releaseNetworkDebugger=borrowNetworkDebugger(grant,job.sessionId);
  if(!releaseNetworkDebugger)await chrome.debugger.attach(target,'1.3');
  const send=(name,params={})=>chrome.debugger.sendCommand(target,name,params);
  try {
    // 真实输入仅在授权文档仍存活时发送，调试会话在本次操作后释放。
    await inject(grant,()=>location.href);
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
    const pos=await locate();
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
  } finally {
    if(releaseNetworkDebugger)releaseNetworkDebugger();
    else await chrome.debugger.detach(target).catch(()=>undefined);
  }
}
export async function askOnPage(grant,p,inject) {
  if (p.action==='start' && p.focus!==false) await chrome.tabs.update(grant.tabId,{active:true});
  return inject(grant,(params)=>{
    const k='__pbsQuestionState';
    if(params.action==='start'){
      if(globalThis[k]?.state==='pending')throw new Error('该页已有一个待答请求');
      const host=document.createElement('aside');host.setAttribute('style','position:fixed;right:16px;bottom:16px;z-index:2147483647');
      const root=host.attachShadow({mode:'closed'});
      const box=document.createElement('div');box.style.cssText='padding:16px;max-width:350px;background:#fff;color:#172232;border:1px solid #637582;font:14px system-ui';
      const heading=document.createElement('strong');heading.textContent=params.title||'Personal Browser Assistant';
      const prompt=document.createElement('p');prompt.textContent=params.prompt;
      const state={id:crypto.randomUUID(),state:'pending',host,until:params.until};globalThis[k]=state;
      for(const item of params.targets||[]){
        let node=globalThis.__localBrowserSnapshot?.refs?.get(item);
        if(!node){try{node=document.querySelector(item);}catch{continue;}}
        if(node?.isConnected)node.animate([{outline:'3px solid #178564'},{outline:'2px solid transparent'}],{duration:2200});
      }
      box.append(heading,prompt);
      for(const [caption,answer] of [['完成','completed'],['取消','cancelled']]){
        const b=document.createElement('button');b.textContent=caption;b.onclick=event=>{if(event.isTrusted){state.state=answer;host.remove();}};box.append(b);
      }
      root.append(box);document.documentElement.append(host);return {id:state.id,state:state.state};
    }
    const state=globalThis[k];if(!state||state.id!==params.id)throw new Error('请求已失效');
    if(params.action==='poll'&&state.state==='pending'&&state.until){
      const u=state.until;
      if ((u.selectorExists && document.querySelector(u.selectorExists)) ||
        (u.textContains && document.body.innerText.includes(u.textContains)) ||
        (u.urlContains && location.href.includes(u.urlContains))) {
        state.state='completed';state.host.remove();
      }
    }
    if(params.action==='close'){state.host.remove();delete globalThis[k];}
    return {id:state.id,state:state.state};
  },p);
}
