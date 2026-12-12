import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { BridgeClient } from './lib/rpc.js';
import { createHandler } from './tools.mjs';
import { CodexAssistance } from './codex-assistance.mjs';
import { codexOrigin } from './codex-return.mjs';

const client = new BridgeClient({ client: process.env.PBS_CLIENT || 'mcp', label: 'MCP', sessionId: randomUUID() });
// 未提供 Codex 线程元数据的宿主也走标准等待与暂停，不能据此猜测宿主对话或唤醒它。
const localHelp=new CodexAssistance(client,'');
const handle = createHandler(client,localHelp);
const threads=new Map(), requests=new Map();
function threadKey(request){
  const thread=request?.params?._meta?.threadId;
  return process.env.PBS_CLIENT==='codex' && request?.method==='tools/call' &&
    typeof thread==='string' && /^[0-9a-f-]{36}$/i.test(thread)?thread:null;
}
let init;
async function route(request,signal){
  if (request?.method==='initialize'){
    const response=await handle(request);
    if(response?.result)init=request;
    return response;
  }
  const meta=request?.params?._meta;
  // 新版 Codex 会共享 MCP 进程。选页、认领和回传始终按宿主线程隔离。
  if(!init || !threadKey(request))return handle(request,signal);
  const origin=codexOrigin(meta);
  let entry=threads.get(meta.threadId);
  if(entry && origin && entry.session && origin.sessionId!==entry.session){
    entry.helper.close();entry.client.close();entry=null;
  }
  if(!entry){
    const c=new BridgeClient({client:'codex',label:'MCP'});
    const helper=new CodexAssistance(c);
    entry={client:c,helper,handle:createHandler(c,helper)};
    await entry.handle(init);
    threads.set(meta.threadId,entry);
  }
  if(origin)entry.session=origin.sessionId;
  return entry.handle(request,signal);
}
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const queues=new Map();
function cancelAll(){for(const controller of requests.values())controller.abort();}
input.on('close',cancelAll);
try {
  // 继续按顺序执行普通命令，但不能让等待用户的请求挡住取消通知。
  for await (const line of input) {
    if (!line.trim()) continue;
    let request;
    try{request=JSON.parse(line);}catch{request=undefined;}
    if(request?.method==='notifications/cancelled'){
      requests.get(request.params?.requestId)?.abort();
      continue;
    }
    const controller=new AbortController();
    if(request?.id!=null)requests.set(request.id,controller);
    const key=threadKey(request)??'default';
    // 同一线程保持顺序。独立线程不应排在另一条对话的人工等待之后。
    const previous=queues.get(key) || Promise.resolve();
    const tail=previous.then(async()=>{
      let response;
      try{
        if(controller.signal.aborted)return;
        response=request===undefined?{jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}}:
          await route(request,controller.signal);
      }catch{response={jsonrpc:'2.0',id:request?.id??null,error:{code:-32603,message:'Internal error'}};}
      finally{if(request?.id!=null)requests.delete(request.id);}
      if(response && !controller.signal.aborted && !process.stdout.write(JSON.stringify(response)+'\n'))await once(process.stdout,'drain');
    });
    queues.set(key,tail);
    tail.then(()=>{if(queues.get(key)===tail)queues.delete(key);});
  }
  await Promise.all(queues.values());
} finally {
  localHelp.close();
  for(const entry of threads.values()){entry.helper.close();entry.client.close();}
  await client.close();
}
