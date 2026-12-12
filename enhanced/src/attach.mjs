import {open} from 'node:fs/promises';
import {basename,isAbsolute} from 'node:path';
export async function attach(args,call) {
  if(typeof args.path!=='string'||!isAbsolute(args.path))throw new Error('需要明确选定文件的绝对路径');
  const file=await open(args.path,'r');
  let id;
  const route=p=>call('upload',{tabId:args.tabId,...p});
  try{
    const info=await file.stat();
    if(!info.isFile())throw new Error('附件必须为普通文件');
    const start=await route({action:'start',fileName:basename(args.path),size:info.size,selector:args.selector,dropSelector:args.dropSelector});
    id=start.id;
    const chunk=Buffer.alloc(192*1024);
    for(;;){
      const {bytesRead}=await file.read(chunk,0,chunk.length,null);
      if(!bytesRead)break;
      await route({id,action:'part',base64:chunk.subarray(0,bytesRead).toString('base64')});
    }
    return await route({id,action:'finish'});
  }finally{
    await file.close();
    if(id)await route({id,action:'clear'}).catch(()=>undefined);
  }
}
