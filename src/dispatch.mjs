import {writeFile} from 'node:fs/promises';
import {dispatchDataTool} from './data-tools.mjs';
import {attach} from './attach.mjs';
import {isAbsolute} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';

export async function dispatchTool(name, args, call) {
  if(name==='act'){
    const {runBatchActions}=await import('./batch.mjs');
    return runBatchActions(args,(method,params)=>call(method,{...params,tabId:args.tabId}));
  }
  if(['fetch','network','download'].includes(name))return dispatchDataTool(name,args,call);
  if(name==='upload')return attach(args,call);
  if(name==='ask'){
    const start=await call(name,{...args,action:'start'});
    const end=Date.now()+Math.min(600000,Math.max(1000,args.timeout??300000));
    try{
      while(Date.now()<end){
        await pause(350);
        const state=await call(name,{tabId:args.tabId,action:'poll',id:start.id});
        if(state.state!=='pending')return state;
      }
      return {state:'timeout',id:start.id};
    } finally {await call(name,{tabId:args.tabId,action:'close',id:start.id}).catch(()=>undefined);}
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
