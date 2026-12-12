import {codexOrigin,wakeCodex,localServer} from './codex-return.mjs';
import {dispatchTool} from './dispatch.mjs';
import {assistBudgetMs} from '../extension/assist-policy.js';

// 只跟踪当前 stdio 对话已认领的标签。卡片等待期间不持有浏览器任务名额。
export class CodexAssistance {
  constructor(client, endpoint=process.env.PBS_CODEX_APP_SERVER){
    this.client=client;
    this.endpoint=localServer(endpoint);
    this.routes=new Map();
    this.seen=new Map();
  }

  close(){
    clearTimeout(this.timer);
    this.timer=undefined;
    this.routes.clear();
    this.seen.clear();
  }

  async pages(){
    if(this.client.ws.readyState!==1){this.close();return [];}
    const data=await this.client.call('tabs',{action:'assistState'});
    if(!Array.isArray(data?.pages))return [];
    return data.pages;
  }

  // 只在明确启用共享宿主时做轻量轮询，不读取全局标签列表、网址或用户正文。
  schedule(){
    if(this.endpoint && this.routes.size && !this.timer){
      this.timer=setTimeout(async()=>{
        try {await this.check();}
        catch {if(this.client.ws.readyState!==1)this.close();}
        finally{this.timer=undefined;this.schedule();}
      },1500);
      this.timer.unref?.();
    }
  }

  async check(){
    const pages=await this.pages();
    for(const [tabId,route] of this.routes){
      const page=pages.find(p=>p.tabId===tabId && p.binding===route.binding);
      if(!page || Date.now()>route.until){this.routes.delete(tabId);continue;}
      const {kind,requestId,binding}=page;
      if(kind!=='reply'||!requestId||this.seen.has(requestId))continue;
      this.seen.set(requestId,Date.now());
      const send=async stage=>{
        if(this.routes.get(tabId)!==route || this.client.ws.readyState!==1)return false;
        const result=await this.client.call('tabs',{action:'assistDelivery',binding,requestId,stage},{tabId});
        return result.current===true && this.routes.get(tabId)===route;
      };
      if(!await send('checking'))continue;
      const status=await wakeCodex(this.endpoint,route.origin,tabId,requestId,()=>send('checking'));
      await send(status);
    }
  }

  async after({method,params,tabId,result,meta,signal,started}){
    if(method==='tabs' && params.action==='close'){this.routes.delete(tabId);return;}
    if(result?.ownershipVerified===false){this.routes.delete(tabId);return;}
    const origin=codexOrigin(meta);
    for(const [key,time] of this.seen)if(Date.now()-time>600000)this.seen.delete(key);
    if(signal?.aborted || !result || result.userReply || !Number.isSafeInteger(tabId))return;
    const inspect=['snapshot','click','navigate'].includes(method);
    const bind=method==='tabs' && ['select','new'].includes(params.action);
    if(!inspect && !(origin && this.endpoint && (bind || ['type','key','eval','fill','select'].includes(method))))return;
    // 只看操作完成时已出现的阻碍；延迟出现的卡片由随后的快照或可达的共享宿主接收。
    const state=(await this.pages()).find(p=>p.tabId===tabId);
    if(!state?.binding)return;
    if(origin && this.endpoint && state.kind!=='reply' && !signal?.aborted){
      this.routes.set(tabId,{origin,binding:state.binding,until:Date.now()+1800000});
      this.schedule();
    }
    if(!inspect || result.assistance || !['login','register','password','reply'].includes(state.kind) ||
        !state.requestId || this.seen.has(state.requestId) || signal?.aborted)return;
    // 先交还可切换的面板引用，避免助手在切换登录方式之前就等待用户。读取快照本身不点击。
    if(state.kind==='login' && (result.login?.state==='account_visible' || result.login?.action==='switch_method'))return;
    const timeout=assistBudgetMs-(Date.now()-started);
    if(timeout<1000)return;
    this.seen.set(state.requestId,Date.now());
    // 保留已执行动作的原回执，绝不因求助超时重试点击。
    try{
      const reply=await dispatchTool('ask',{tabId,focus:false,autoId:state.requestId,timeout,beforeSnapshot:method!=='snapshot'},
        (name,{tabId,...args})=>this.client.call(name,args,{tabId}),signal);
      result.assistance=reply;
      if(reply.state==='page_changed'){
        delete result.login;
        if(reply.login)result.login=reply.login;
        if(reply.login?.action==='inspect_methods')this.seen.delete(state.requestId);
      }
      if(reply.state==='paused'){
        result.status='paused';
        result.resumeRequired=true;
      }
      if(reply.state==='replied'){
        result.userReply=reply.reply;
        result.assistanceId=state.requestId;
      }
    }catch{
      result.assistance={state:'unconfirmed',message:'协助期间连接或页面已变化，请核对原任务，勿重放操作。'};
    }
  }
}
