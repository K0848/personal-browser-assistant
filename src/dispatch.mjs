import {writeFile} from 'node:fs/promises';
import {dispatchDataTool} from './data-tools.mjs';
import {attach} from './attach.mjs';
import {isAbsolute} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {assistBudgetMs,pausedAssistance} from '../extension/assist-policy.js';

export async function dispatchTool(name, args, call, signal) {
  if(name==='act'){
    const {runBatchActions}=await import('./batch.mjs');
    return runBatchActions(args,(method,params)=>call(method,{...params,tabId:args.tabId}));
  }
  if(['fetch','network','download'].includes(name))return dispatchDataTool(name,args,call);
  if(name==='upload')return attach(args,call);
  if(name==='ask'){
    const timeout=Math.min(assistBudgetMs,Math.max(1000,args.timeout??assistBudgetMs));
    const deadline=Date.now()+timeout;
    const start=await call(name,{...args,action:'start',deadline});
    if(start.state!=='pending')return start;
    const target={tabId:start.tabId??args.tabId,id:start.id};
    let outcome,closed;
    try{
      while(Date.now()<deadline){
        await pause(Math.max(1,Math.min(350,deadline-Date.now())),undefined,{signal});
        if(Date.now()>=deadline)break;
        const state=await call(name,{...target,action:'poll'});
        if(state.state!=='pending'){outcome=state;break;}
      }
    } finally {
      // 最后一次轮询和截止之间仍可能收到有效回复。由原文档决定哪个状态先成立。
      closed=await call(name,{...target,action:'close',cancelled:signal?.aborted===true,
        expired:!outcome && Date.now()>=deadline}).catch(()=>undefined);
    }
    let final=outcome??closed??{state:'unconfirmed',id:start.id,tabId:target.tabId,message:'无法确认网页状态，请重新核对原标签。'};
    if(['pending','paused','timeout'].includes(final.state))final=pausedAssistance({...start,...target});
    return start.focusSuppressed ? {...final,focusSuppressed:true} : final;
  }
  if(name==='screenshot' && args.savePath && !isAbsolute(args.savePath))throw new Error('保存文件需要绝对路径');
  const result=await call(name,args);
  if(args.savePath && name==='screenshot'){
    const data=Buffer.from(result.image,'base64');
    await writeFile(args.savePath,data,{flag:'wx'});
    result.savePath=args.savePath;
  }
  return result;
}
