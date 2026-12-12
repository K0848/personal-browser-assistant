// 对话标识只接受 Codex 随 tools/call 注入的宿主元数据，不从页面、工具参数或进程环境猜测。
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

export function codexOrigin(meta) {
  const ctx=meta?.['x-codex-turn-metadata'];
  if (!uuid(meta?.threadId) || !uuid(meta.sessionId) || !uuid(ctx?.turn_id) ||
      meta.threadId!==ctx.thread_id || meta.sessionId!==ctx.session_id) return null;
  return {threadId:meta.threadId,sessionId:meta.sessionId,turnId:ctx.turn_id};
}

export function localServer(value) {
  if (typeof value!=='string' || !/^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(value)) return null;
  try { return new URL(value).href; } catch { return null; }
}

// 只连接使用者指定的本机共享服务，不启动第二个写入同一会话的进程。
export async function wakeCodex(endpoint, origin, tabId, requestId, stillCurrent) {
  if (!localServer(endpoint) || !uuid(origin?.threadId) || !uuid(origin.sessionId) ||
      !uuid(origin.turnId) || !uuid(requestId) || !Number.isSafeInteger(tabId) || tabId<=0) return 'unavailable';
  let socket,submitted=false,seq=0,expire;
  const deadline=new Promise((_,reject)=>{expire=()=>reject(Error('unavailable'));});
  const timeout=setTimeout(expire,6000);
  try {
    socket=new WebSocket(endpoint);
    socket.onerror=socket.onclose=expire;
    await Promise.race([new Promise(ok=>{socket.onopen=ok;}),deadline]);
    function rpc(method,params){
      const id=++seq;
      const result=new Promise((ok,reject)=>{
        socket.onmessage=e=>{
          let msg;
          try{msg=JSON.parse(e.data);}catch{reject(Error('invalid response'));return;}
          if(msg.id!==id || msg.method)return;
          if(msg.error)reject(Error('request refused'));else ok(msg.result);
        };
        socket.send(JSON.stringify({id,method,params}));
      });
      return Promise.race([result,deadline]);
    }
    await rpc('initialize',{clientInfo:{name:'pbs_assistance',version:'1.0.0'}});
    socket.send(JSON.stringify({method:'initialized'}));
    const {threadId,sessionId,turnId}=origin;
    const loaded=await rpc('thread/loaded/list',{limit:100});
    if(!loaded?.data?.includes(threadId))return 'unavailable';
    const {thread}=await rpc('thread/read',{threadId,includeTurns:false});
    if(thread?.id!==threadId || thread.sessionId!==sessionId || thread.canAcceptDirectInput!==true)
      return 'expired';
    // 只传递固定唤醒信号。回复原文保留在原文档，必须由相同会话重新核对后读取。
    const input=[{type:'text',text:'PBS 网页协助回复已到。请对当前会话的原标签 '+tabId+' 调用 snapshot，核对 assistanceId 为 '+requestId+' 且有 userReply 后再继续。若页面或请求已变化请停止。不要重复上一步操作，不代表已登录或授权提交、支付。'}];
    const active=thread.status?.type==='active';
    if(!active && thread.status?.type!=='idle')return 'expired';
    if(active && thread.status.activeFlags?.length)return 'expired';
    if(!active){
      // 空闲时只允许续接刚结束的原轮次，防止旧卡片打断后续无关工作。
      const {data}=await rpc('thread/turns/list',{threadId,limit:1,sortDirection:'desc'});
      if(data?.[0]?.id!==turnId || data[0].status!=='completed')return 'expired';
    }
    if(!await Promise.race([stillCurrent(),deadline]))return 'expired';
    submitted=true;
    // 发送结果不明时不可重试，也不能在 steer 冲突后改成 start。
    if(active){
      const r=await rpc('turn/steer',{threadId,expectedTurnId:turnId,input});
      return r?.turnId===turnId?'accepted':'unknown';
    }
    const r=await rpc('turn/start',{threadId,input});
    return r?.turn?.id && r.turn.id!==turnId?'accepted':'unknown';
  }catch{return submitted?'unknown':'unavailable';}
  finally{clearTimeout(timeout);if(socket)socket.close();}
}
