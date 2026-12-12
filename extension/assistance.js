import {assistBudgetMs} from './assist-policy.js';

// 只在已认领文档的扩展隔离世界运行。回复保留在此文档，供对应的助手会话读取。
export function assistanceOnPage(binding, url, question, budget) {
  const key = '__pbsAssistance';
  const previous = globalThis[key];
  if (previous?.binding === binding && previous.url === url) {
    return question ? previous.ask(question) : undefined;
  }
  previous?.dispose();
  if (!binding || location.href !== url) return;

  const current = () => globalThis[key] === monitor && location.href === url && chrome.runtime?.id;
  let active, suppressed, manual, queued, paused, timer, deliveryTimer, expiryTimer;
  const visible = node => node?.isConnected && !node.closest('[hidden],[inert],[aria-hidden=true]') &&
    node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && node.getClientRects().length > 0;
  const getTarget = selector => {
    const ref=globalThis.__localBrowserSnapshot?.refs?.get(selector);
    if (ref) return ref;
    try {
      const nodes=document.querySelectorAll(selector);
      return nodes.length===1 ? nodes[0] : null;
    } catch { return null; }
  };

  const wechatPage=location.hostname==='open.weixin.qq.com' && location.pathname==='/connect/qrconnect';
  const ctrip=/(^|\.)ctrip\.com$/i.test(location.hostname);
  const control='a,button,[role=button],[role=tab],input[type=button],input[type=submit]';
  const usable=el=>visible(el) && !el.closest(':disabled,[aria-disabled=true]') &&
    getComputedStyle(el).pointerEvents!=='none' && Array.from(el.getClientRects()).some(r=>r.width>0 && r.height>0);
  function detect() {
    // 限于可见登录表单或明确的验证弹层，避免因导航栏中的“登录 / 注册”链接打扰用户。
    const modal = '[role=dialog],[aria-modal=true],dialog[open],[class*="login" i][class*="modal" i],[class*="login-dialog" i],[class*="register-dialog" i]';
    const auth=/登录|登陆|登入|注册|创建账号|验证身份|sign\s*(in|up)|log\s*in|register|create account/i;
    const dialog=Array.from(document.querySelectorAll(modal)).find(el=>visible(el) &&
      (Array.from(el.querySelectorAll('input[type=password]')).some(visible) ||
        /扫码登录|登录密码|验证码登录|手机登录|注册账号|创建账号|sign in|log in|create account/i.test(el.innerText) ||
        hasQuickEntry(el)));
    const pwd=Array.from((dialog||document).querySelectorAll('input[type=password]')).find(visible);
    // 微信授权页可以只有账号确认按钮或二维码，没有密码框。仅识别当前受控的登录页。
    if(!dialog && !pwd && wechatPage && document.body &&
       /微信快捷登录|微信扫一扫登录|微信扫码登录/.test(document.body.innerText))
      return {kind:'login',scope:document.body};
    // 无密码的独立登录表单须有登录标题和可用入口，避免普通页面的一键登录广告触发等待。
    const scope=dialog || pwd?.form || pwd?.parentElement || Array.from(document.forms).find(form=>
      auth.test(form.querySelector('h1,h2,h3,[role=heading],legend')?.innerText || '') && visible(form) && hasQuickEntry(form));
    if(!scope)return null;
    const heading=scope.querySelector('h1,h2,h3,[role=heading],legend')?.innerText || '';
    // 普通资料页可能带有可选密码框，不能据此判定整个任务被登录拦住。
    const submit=Array.from(scope.querySelectorAll('button,input[type=submit]')).filter(visible)
      .map(b=>b.tagName==='INPUT'?b.value:b.innerText).join(' ');
    if(!dialog && !auth.test(heading+' '+submit) && pwd?.autocomplete!=='current-password')return null;
    const signup=/注册|创建账号|sign up|create account|register/i.test(heading) ||
      (!heading && /注册|sign up|create account/i.test(submit));
    const kind=signup?'register':pwd && !dialog && !auth.test(heading+' '+submit)?'password':'login';
    return {kind,scope};
  }
  const notify = kind => {
    if (chrome.runtime?.id) chrome.runtime.sendMessage({type:'assistStatus',binding,kind,requestId:active?.id}).catch(()=>dispose());
  };
  function clear() {
    if (!active) return;
    clearTimeout(deliveryTimer);
    clearTimeout(expiryTimer);
    active.host.remove();
    active=null;
    notify(null);
  }
  function dispose() {
    clearTimeout(timer);
    observer.disconnect();
    window.removeEventListener('pagehide',dispose);
    clear();
    if (globalThis[key]===monitor) delete globalThis[key];
  }

  function accountVisible() {
    // 只返回信号，不读取凭据，也不把账户名带进协助回执。
    if(ctrip && Array.from(document.querySelectorAll('[class*="header_login_title_name_"][class*="tl_vip_"]'))
      .some(el=>visible(el) && el.innerText.trim() && !/登录|注册/.test(el.innerText)))return true;
    return Array.from(document.querySelectorAll(':is(header,nav,[role=banner],[role=navigation]) :is(a,button,[role=button])'))
      .some(el=>/^(退出登录|退出登录状态|安全退出|登出|sign out|log out|logout)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()) && usable(el));
  }
  function methodFor(el) {
    const names=[el.innerText,el.getAttribute('aria-label'),el.getAttribute('title'),el.tagName==='INPUT'?el.value:'']
      .filter(Boolean).map(t=>t.trim().replace(/\s+/g,''));
    if(names.some(t=>/授权|同意|注册|绑定|支付|扣款|其他|切换账号|换个账号|sign.?up|authorize/i.test(t)))return;
    if(names.some(t=>/^(?:使用)?(?:当前账号|本机号码|微信|QQ|支付宝)?(?:快捷|快速|一键)登录$|^quicklogin$/i.test(t)))return 'quick';
    if(names.some(t=>/^(?:使用)?微信(?:登录)?$|^wechat(?:login)?$/i.test(t)) ||
      (!names.length && el.matches('.icon-new-wechat')))return 'wechat';
    if(names.some(t=>/^(?:微信|手机)?(?:二维码|扫码)登录$|^qrcodelogin$/i.test(t)))return 'qr';
    if(names.some(t=>/^(?:短信|验证码|短信验证码)登录$/.test(t)))return 'sms';
  }
  function hasQuickEntry(scope) {
    return Array.from(scope.querySelectorAll(control)).some(el=>methodFor(el)==='quick' && usable(el));
  }
  const suggestions={quick:'优先使用快捷登录，由我确认账号',wechat:'可以通过微信登录',
    qr:'请切换到扫码登录',sms:'请切换到验证码登录'};
  function loginRoute(scope) {
    if(wechatPage && /使用微信扫一扫登录|使用微信扫码登录/.test(scope.innerText))
      return {method:'qr',action:'scan_on_site',next:'请用微信扫码并在手机上确认。'};
    const options=new Map();
    for(const el of scope.querySelectorAll(control)){
      const method=methodFor(el);
      if(!method || !usable(el))continue;
      // 同一种方式出现多个账户时不代选。
      options.set(method,options.has(method)?null:el);
    }
    for(const method of ['quick','wechat','qr','sms']){
      if(!options.has(method))continue;
      const target=options.get(method);
      if(!target)return {action:'choose_on_site',next:'有多个登录入口，请在网页选择要用的账号或方式。'};
      if(method==='quick')return {method,target,action:'confirm_on_site',
        next:'可用快捷登录。请在网页核对账号并亲自确认。'};
      return {method,target,action:'choose_on_site',next:'可在网页选择登录方式，也可以告诉助手换一种方式。'};
    }
    return {action:'choose_on_site',next:'请在原网页处理登录。'};
  }
  function canSwitch(scope,target) {
    if(!target?.matches('[role=tab][aria-selected=false][aria-controls]') || target.closest('a,form') ||
       target.matches('[type=submit],[formaction]') || target.form)return false;
    const panel=document.getElementById(target.getAttribute('aria-controls'));
    return panel?.matches('[role=tabpanel]') && scope.contains(panel) && !visible(panel);
  }
  function login(refs) {
    if(!current())return;
    const found=detect();
    if(!found)return accountVisible()?{state:'account_visible',next:'已看到登录后的账户标志。请核对目标页面，无需重复登录。'}:undefined;
    if(found.kind!=='login')return;
    const {target,...route}=loginRoute(found.scope);
    // 只向助手推荐快照中已通过控件检查、明确关联本页面板的切换标签。登录按钮本身留给用户。
    if(refs && canSwitch(found.scope,target)){
      const ref=Array.from(refs).find(([,node])=>node===target)?.[0];
      if(ref)
        return {state:'required',method:route.method,action:'switch_method',ref,
          next:'优先按用户指定的方式操作。未指定时可切换到此登录面板一次，然后重新取快照。账号确认、授权和扫码交由本人完成。'};
    }
    return {state:'required',...route};
  }

  // 使用同一个绝对期限裁决点击、轮询、关闭三个入口，后台标签计时器被节流也不能晚交。
  function expire(card) {
    if (!card || active!==card || paused || queued || (manual && manual.state!=='pending'))return;
    paused={id:card.id,kind:card.reason};
    if(manual)manual.state='paused';
    suppressed=card.scope||detect()?.scope;
    clearTimeout(expiryTimer);
    card.pause();
    notify('paused');
  }
  function review(id) {
    if (!current() || !paused || paused.id!==id)return null;
    const found=detect();
    const info={...paused,state:'review_required',blocker:found?.kind||null,
      message:found?'原网页仍需要用户操作。请核对当前阻碍和最新指令，不要重试原动作。':'原提示已消失。请核实目标页面或登录成功标志后再继续。'};
    suppressed=found?.scope;
    paused=null;
    clear();
    return info;
  }
  function draw({kind,title,prompt,scope,request,suggestion,adaptLogin}) {
    const draft=active?.draft?.()||'';
    clear();
    const host=document.createElement('aside');
    host.style.cssText='all:initial!important;position:fixed!important;right:16px!important;bottom:16px!important;z-index:2147483647!important;display:block!important;max-width:calc(100vw - 32px)!important';
    const root=host.attachShadow({mode:'closed'});
    const sheet=new CSSStyleSheet();
    sheet.replaceSync(`
      *{box-sizing:border-box}
      section{width:min(336px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto;direction:ltr;
        font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif;letter-spacing:normal;color:#f5f8fa;
        background:#1a2027;border:1px solid #38434c;border-radius:17px;padding:17px 18px 18px;
        box-shadow:0 16px 48px #091a3040,0 3px 9px #0c182323;text-align:left;color-scheme:dark}
      header,footer,button,.icon{display:flex;align-items:center}
      header{gap:9px;font-size:13px;color:#dbe5e9}
      .icon{width:32px;height:32px;background:#224238;color:#8dedc8;border-radius:10px;justify-content:center;flex:none}
      svg{width:18px;height:18px;display:block;flex:none}
      b{font-weight:680;white-space:nowrap}
      small{margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:12px system-ui;color:#a7b5c2;direction:ltr}
      h2{font-size:19px;line-height:1.35;letter-spacing:.1px;margin:14px 0 6px;font-weight:660;overflow-wrap:anywhere}
      p{color:#bcc8d3;font-size:13px;line-height:1.65;margin:0;overflow-wrap:anywhere;white-space:pre-line}
      label{display:block;margin-top:14px;color:#e1eaef;font-size:13px;font-weight:550}
      textarea{display:block;width:100%;font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif;padding:9px 11px;background:#10151b;
        border:1px solid #485562;resize:none;border-radius:9px;margin-top:6px;color:#fff;caret-color:#83e3bd}
      textarea::placeholder{color:#98a8b8;font-size:13px}
      .composer{position:relative}
      .composer.suggested textarea:placeholder-shown{padding-right:56px}
      kbd{position:absolute;right:10px;top:10px;background:#252f39;border:1px solid #435160;
        border-radius:5px;font:600 11px/18px system-ui;padding:0 6px;color:#c6d3dd;pointer-events:none}
      textarea:focus + kbd{color:#97e6c8;border-color:#447964;background:#213c33}
      textarea:not(:placeholder-shown) + kbd{display:none}
      textarea:focus{outline:none;border-color:#83e3bd;box-shadow:0 0 0 3px #83e3bd22}
      [role=status]:not(:empty){margin-top:8px;color:#f5cd90}
      footer{margin-top:17px;gap:10px}button{font:600 14px system-ui,"Microsoft YaHei",sans-serif;cursor:pointer;
        border-radius:9px;background:#2a333d;color:#dae4ee;border:1px solid #414d58;min-height:38px;justify-content:center;
        gap:6px;padding:0 12px;flex:1}button:hover{background:#394451}button:active{transform:scale(.985)}
      button.primary{background:#84e1bc;border-color:transparent;color:#103329;flex:1.4}
      button.primary:hover:enabled{background:#a1efcf}button:disabled{opacity:.72;cursor:default}
      button:focus-visible{outline:2px solid #a5f4d4;outline-offset:3px}
      @media(prefers-reduced-motion:no-preference){section{animation:enter .19s ease-out} @keyframes enter{from{opacity:0;transform:translateY(8px)}}}
    `);
    root.adoptedStyleSheets=[sheet];
    const add=(parent,tag,text,cls)=>{
      const el=document.createElement(tag);
      if (text) el.textContent=text;
      if (cls) el.className=cls;
      parent.append(el);
      return el;
    };
    function icon(parent,d) {
      const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
      svg.setAttribute('viewBox','0 0 24 24');
      svg.setAttribute('aria-hidden','true');
      const path=document.createElementNS(svg.namespaceURI,'path');
      for (const [attr,v] of Object.entries({d,fill:'none',stroke:'currentColor','stroke-width':'2','stroke-linecap':'round','stroke-linejoin':'round'}))
        path.setAttribute(attr,v);
      svg.append(path);
      parent.prepend(svg);
    }
    const box=add(root,'section');
    box.setAttribute('role','region');
    box.setAttribute('aria-label','PBS 请求协助');
    const header=add(box,'header');
    icon(add(header,'span','','icon'),'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9 M10 21q2 2 4 0 M12 2V1');
    const brand=add(header,'b','PBS · 请求协助');
    add(header,'small',location.hostname);
    const heading=add(box,'h2',title);
    heading.setAttribute('aria-live','polite');
    const description=add(box,'p',prompt);
    const holder=add(box,'label','回复助手（选填）');
    const composer=add(holder,'div','','composer');
    const input=add(composer,'textarea');
    input.setAttribute('aria-label','回复助手（选填）');
    input.rows=2;
    input.maxLength=400;
    input.autocomplete='off';
    input.spellcheck=false;
    input.value=draft;
    function setSuggestion(value) {
      suggestion=value;
      input.placeholder=value || '告诉助手下一步怎么做…';
      composer.classList.toggle('suggested',!!value);
      composer.querySelector('kbd')?.remove();
      if(value){
        add(composer,'kbd','Tab').setAttribute('aria-hidden','true');
        input.setAttribute('aria-description','按 Tab 采纳建议，修改后点击发送回复。');
      }else input.removeAttribute('aria-description');
    }
    setSuggestion(suggestion);
    input.addEventListener('keydown',event=>{
      if(!suggestion || !event.isTrusted || event.key!=='Tab' || event.shiftKey || event.altKey || event.ctrlKey ||
         event.metaKey || event.isComposing || event.repeat || input.value || input.readOnly || !current())return;
      event.preventDefault();
      input.setRangeText(suggestion,0,0,'end');
      refresh();
    });
    for(const name of ['keydown','keyup','input','change','paste'])input.addEventListener(name,e=>e.stopPropagation());
    const feedback=add(box,'p');
    feedback.setAttribute('role','status');
    const footer=add(box,'footer');
    const card={host,scope,kind,title,id:request?.id||crypto.randomUUID(),draft:()=>input.value,
      reason:request?.kind||kind,deadline:request?.deadline??Date.now()+budget};
    active=card;
    if(adaptLogin){
      let highlighted;
      card.refreshLogin=()=>{
        if(card.handling || !scope.isConnected)return;
        const route=loginRoute(scope);
        const value=route.action==='scan_on_site'?'':suggestions[route.method];
        if(value!==suggestion)setSuggestion(value);
        description.textContent=(route.method==='quick' || route.action==='scan_on_site' || !route.method ?
          route.next+'\n密码和验证码请只在原网页输入。':prompt);
        if(route.method==='quick' && highlighted!==route.target){
          highlighted=route.target;
          if(!matchMedia('(prefers-reduced-motion: reduce)').matches)
            highlighted.animate([{outline:'3px solid #178564'},{outline:'2px solid transparent'}],{duration:2200});
        }
      };
      card.refreshLogin();
    }
    card.pause=()=>{
      const reason={login:'登录',register:'注册',password:'输入密码'}[card.reason]||'协助';
      brand.textContent='PBS · 任务已暂停';
      const mark=header.querySelector('.icon');
      mark.replaceChildren();
      mark.style.cssText='background:#493921;color:#ffce81';
      icon(mark,'M12 7v5l3 2 M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0');
      heading.textContent='等待'+reason+'超时';
      description.textContent='请在原网页处理，完成后回到原对话回复“继续”。';
      input.value='';
      holder.remove();
      feedback.textContent='';
      footer.replaceChildren();
      const dismiss=add(footer,'button','我知道了','primary');
      dismiss.type='button';
      // 关闭提示不表示任务已恢复，原页面仍需先重新读取。
      dismiss.onclick=e=>{if(e.isTrusted)host.remove();};
    };
    expiryTimer=setTimeout(()=>expire(card),Math.max(0,card.deadline-Date.now()));
    function finish(state,reply) {
      if(active!==card || paused)return;
      if(Date.now()>=card.deadline){expire(card);return;}
      clearTimeout(expiryTimer);
      if(request){
        request.state=state;
        if(reply)request.reply=reply;
      } else if(reply) queued={state:'replied',reply,requestId:card.id};
      suppressed=scope||detect()?.scope;
      input.value='';
      if(queued){
        holder.remove();
        footer.remove();
        box.querySelector('p').remove();
        card.update=(title,detail)=>{heading.textContent=title;feedback.textContent=detail;};
        card.update('正在联系原会话','回复暂存在本页，正在确认接收状态。');
        deliveryTimer=setTimeout(()=>delivery(card.id,'unavailable'),5000);
        expiryTimer=setTimeout(()=>{if(active===card){queued=null;clear();}},300000);
        notify('reply');
      } else clear();
    }
    const cancel=add(footer,'button',request && !request.auto?'取消':'自行处理');
    cancel.type='button';
    cancel.onclick=e=>{
      if(!e.isTrusted || active!==card || paused)return;
      if(Date.now()>=card.deadline){expire(card);return;}
      if((!request || request.auto) && !card.handling){
        card.handling=true;
        if(request)request.handling=true;
        input.value='';
        holder.remove();
        description.textContent='请直接在网页处理。助手会在等待时间内重新核对页面。';
        cancel.textContent='取消';
        confirm.disabled=false;
        confirm.textContent='我已处理';
        notify('handling');
        return;
      }
      finish('cancelled');
    };
    const confirm=add(footer,'button','','primary');
    confirm.type='button';
    function refresh(){
      const sending=!!input.value.trim();
      confirm.textContent=sending||!request?'发送回复':'完成';
      confirm.disabled=!request && !sending;
      icon(confirm,sending||!request?'M21 3L3 10l8 3 3 8 7-18z M11 13L21 3':'M5 12l4 4L19 6');
      feedback.textContent='';
    }
    refresh();
    input.addEventListener('input',refresh);
    confirm.onclick=async event=>{
      if(!event.isTrusted || active!==card || confirm.disabled || !current() || paused)return;
      if(Date.now()>=card.deadline){expire(card);return;}
      const value=input.value.trim();
      if(!value){
        const found=detect();
        if((request?.auto || !request) && found){
          feedback.textContent='仍能看到登录或验证表单，请先在网页处理。';
          return;
        }
        if(request?.until && !satisfied(request.until)){
          feedback.textContent='还未检测到完成条件，请在原网页核对。';
          return;
        }
        finish(request?.auto?'page_changed':'completed');
        return;
      }
      // 这里只收操作建议，不读取网站表单，也不把回复当成脚本、登录成功或交易授权。
      if(/(?:密码|口令|验证码|动态码|证件号|银行卡号|password|otp)\s*(?:是|为|[:：=])?\s*[a-z0-9]{3,}|(?:^|\D)\d{4,8}(?:$|\D)|\d{11,}|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(value)){
        feedback.textContent='请只发送操作建议，个人信息和验证码请在原网站输入。';
        return;
      }
      confirm.disabled=true;
      input.readOnly=true;
      try {
        const live=await chrome.runtime.sendMessage({type:'assistCheck',binding});
        if(!current()||active!==card)return;
        if(!live?.result){feedback.textContent='网页已变化，请重新打开任务。';return;}
        finish('replied',value);
      } catch { feedback.textContent='未能发送，请检查连接后重试。'; }
      finally {input.readOnly=false;confirm.disabled=false;}
    };
    document.documentElement.append(host);
    notify(kind);
  }

  function ask(p) {
    if(paused)return {state:'paused',...paused,site:location.hostname};
    if(manual?.state==='pending')throw new Error('该页已有一个待答请求');
    // 只接手已检测到的同一张卡，不能把刚切换的页面或另一项请求当成原来的问题。
    if(p.autoId && (active?.id!==p.autoId || !current()))return {state:'expired'};
    if(p.autoId && !queued){
      p={...p,title:active.title,prompt:'助手正在等你。可自行处理，也可以回复操作建议。密码和验证码请只在原网页输入。'};
    }
    const found=detect();
    if(p.autoId && !queued && (!found || found.scope!==active.scope || found.kind!==active.kind)){
      // 从收到求助到接入等待之间，页面可能已完成登录。只更新观察结果，不再次询问或重放。
      clear();
      return {state:'page_changed',needsVerification:true,login:login()};
    }
    if(p.autoId && !queued && p.beforeSnapshot && found?.kind==='login'){
      // 点击或跳转刚打开了登录框，此时还没有可供助手切换面板的新快照。
      const route=loginRoute(found.scope);
      if(canSwitch(found.scope,route.target))return {state:'page_changed',needsVerification:true,
        login:{state:'required',method:route.method,action:'inspect_methods',next:'请先获取原标签的快照，核对登录面板入口。'}};
    }
    manual={id:crypto.randomUUID(),state:'pending',until:p.until,kind:found?.kind||'ask',
      deadline:Math.min(p.deadline??Infinity,Date.now()+budget),auto:!queued && !p.until ? found : null};
    if(queued){
      Object.assign(manual,takeReply());
      return {id:manual.id,state:'pending'};
    }
    const title=p.title?.replace(/^PBS\s*[·•|\-]\s*/i,'').trim()||'请帮我确认一下';
    const adaptLogin=found?.kind==='login' && !!p.autoId;
    const suggestion=p.suggestion?.trim().slice(0,120) ||
      (!adaptLogin && found?.kind==='login' && /登录|sign in|log in/i.test(title+' '+p.prompt) ?
        suggestions[loginRoute(found.scope).method] : '');
    draw({kind:'ask',title,prompt:p.prompt,scope:found?.scope,request:manual,suggestion,adaptLogin});
    for (const item of p.targets||[]) {
      const node=getTarget(item);
      if(node?.isConnected)node.animate([{outline:'3px solid #178564'},{outline:'2px solid transparent'}],{duration:2200});
    }
    return {id:manual.id,state:'pending',kind:manual.kind,site:location.hostname};
  }
  function satisfied(u) {
    return (u.selectorExists && visible(getTarget(u.selectorExists))) ||
      (u.textContains && document.body.innerText.includes(u.textContains)) ||
      (u.urlContains && location.href.includes(u.urlContains));
  }
  function answer(p) {
    if(!current() || !manual || manual.id!==p.id)throw new Error('请求已失效');
    const u=manual.until;
    if(manual.state==='pending' && (p.expired || Date.now()>=manual.deadline))expire(active);
    const found=manual.auto && manual.state==='pending' ? detect() : null;
    if(p.action==='poll' && manual.state==='pending' && manual.auto &&
       (found?.scope!==manual.auto.scope || found?.kind!==manual.auto.kind)){
      // 弹窗消失不能证明登录成功，交给原会话重新观察。
      manual.state='page_changed';
      clear();
    }
    if(p.action==='poll' && manual.state==='pending' && u && satisfied(u)) {
      manual.state='completed';
      suppressed=detect()?.scope;
      clear();
    }
    const result={id:manual.id,state:manual.state};
    if (manual.reply)result.reply=manual.reply;
    if (manual.state==='page_changed'){
      result.needsVerification=true;
      if(manual.kind==='login')result.login=login();
    }
    if(p.action==='close'){
      if(manual.state==='pending'){suppressed=detect()?.scope;clear();}
      manual=null;
    }
    return result;
  }
  function takeReply(){
    if(!current() || !queued)return null;
    const result=queued;
    queued=null;
    clear();
    return result;
  }
  function delivery(id,stage){
    if(!current() || !queued || queued.requestId!==id || active?.id!==id)return false;
    const fallback='回原 Codex 对话发送「继续读取 PBS 回复」。回复仅在原标签保留 5 分钟。';
    const messages={
      checking:['正在联系原会话','正在核对原对话和当前标签。'],
      accepted:['已通知原会话','Codex 已接受接续请求，尚未确认读取。'],
      unknown:['未能确认送达','不会自动重发。'+fallback],
      expired:['原任务已变化','请先回到原对话核对任务，未自动发起新操作。'],
      unavailable:['未能自动唤醒','无法连接原对话。'+fallback]
    };
    if(!Object.hasOwn(messages,stage))return false;
    clearTimeout(deliveryTimer);
    active.update(...messages[stage]);
    if(stage==='checking'||stage==='accepted')deliveryTimer=setTimeout(()=>{
      if(active?.id===id)active.update('尚未收到读取回执',fallback);
    },10000);
    return true;
  }
  function inspect() {
    timer=null;
    if(!current()){dispose();return;}
    if(paused || queued)return;
    if(manual?.state==='pending'){active?.refreshLogin?.();return;}
    const found=detect();
    if(!found) {
      suppressed=null;
      if(active && active.kind!=='ask')clear();
      return;
    }
    if(found.scope===suppressed)return;
    if(active?.host.isConnected && active.scope===found.scope && active.kind===found.kind){
      active.refreshLogin?.();
      return;
    }
    suppressed=null;
    const name=ctrip?'携程':wechatPage?'微信':'此网站';
    const title={login:name+'需要你登录',register:name+'需要你注册',password:'请在网页输入密码'}[found.kind];
    const prompt='可自行处理，或告诉助手换一种方式。\n密码和验证码请只在原网页输入。';
    draw({...found,title,prompt,adaptLogin:found.kind==='login'});
  }
  const observer=new MutationObserver(()=>{
    // 合并动态网页的成批变化；不用轮询页面，也不监听输入值。
    if(!timer)timer=setTimeout(inspect,250);
  });
  const monitor={binding,url,ask,answer,takeReply,delivery,review,login,dispose};
  globalThis[key]=monitor;
  window.addEventListener('pagehide',dispose,{once:true});
  observer.observe(document.documentElement,{subtree:true,childList:true,attributes:true,
    attributeFilter:['hidden','style','class','aria-hidden','type','open','disabled','aria-disabled','aria-selected']});
  if(question)return ask(question);
  inspect();
}

export async function askOnPage(grant,p,inject) {
  if(p.action==='start'){
    if(p.focus!==false)await chrome.tabs.update(grant.tabId,{active:true});
    const start=await inject(grant,assistanceOnPage,grant.binding,grant.url,p,assistBudgetMs);
    return {...start,tabId:grant.tabId,site:new URL(grant.url).hostname};
  }
  return inject(grant,(params,binding)=>{
    const monitor=globalThis.__pbsAssistance;
    if(!monitor || monitor.binding!==binding)throw new Error('请求已失效');
    return monitor.answer(params);
  },p,grant.binding);
}
