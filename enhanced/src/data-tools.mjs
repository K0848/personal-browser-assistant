import {link, lstat, open, realpath, stat, unlink} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, parse, relative, resolve, sep} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';

async function outputFile(path, producer) {
  if (typeof path!=='string' || !isAbsolute(path) || /[\0-\x1f]/.test(path)) throw new Error('A local absolute savePath is required');
  if (process.platform==='win32' && (!/^[A-Za-z]:[\\/]/.test(path) || path.slice(2).includes(':') ||
    path.slice(3).split(/[\\/]/).some(part=> /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|[. ]$/i.test(part))))
    throw new Error('Expected a regular local file path');
  const target=resolve(path),folder=dirname(target);
  let parent=parse(folder).root;
  for(const part of relative(parent,folder).split(sep).filter(Boolean)){
    parent=join(parent,part);
    if((await lstat(parent)).isSymbolicLink())throw new Error('Destination contains a directory link');
  }
  const actual=await realpath(folder),originalDir=await stat(actual);
  try { await lstat(target); throw new Error('Destination already exists'); }
  catch(error){ if(error.code!=='ENOENT') throw error; }
  const scratch=join(actual,'.pbs-download-'+randomUUID()+'.part');
  const file=await open(scratch,'wx',0o600);
  try {
    const result=await producer(file);
    await file.sync();
    const size=(await file.stat()).size;
    await file.close();
    // 同目录 hard link 只在目标名尚不存在时发布完整文件，避免并发覆盖或留下半个成品。
    const currentDir=await stat(folder);
    if(await realpath(folder)!==actual || currentDir.dev!==originalDir.dev || currentDir.ino!==originalDir.ino)
      throw new Error('Destination directory changed during download');
    await link(scratch,join(actual,basename(target)));
    return {...result,saved:true,savePath:target,bytes:size};
  } finally {await file.close();await unlink(scratch);}
}

async function download(args, call) {
  const {tabId,url,savePath}=args;
  if(!Number.isSafeInteger(args.timeout??120000) || (args.timeout??120000)<1)throw new Error('Expected positive download timeout');
  const end=Date.now()+Math.min(args.timeout??120000,600000);
  if(savePath)return outputFile(savePath,async file=>{
    const {id}=await call('download',{tabId,url,action:'stream'});
    let complete=false;
    try {
      while(Date.now()<end){
        const part=await call('download',{tabId,id,action:'read'});
        if(part.done){complete=true;return {complete:true};}
        if(typeof part.data!=='string' || !Number.isSafeInteger(part.length) || part.length<1 || part.length>192*1024)
          throw new Error('Invalid download chunk');
        const bytes=Buffer.from(part.data,'base64');
        if(bytes.length!==part.length)throw new Error('Incomplete download chunk');
        await file.writeFile(bytes);
      }
      throw new Error('Download timed out before completion');
    } finally { if(!complete)await call('download',{tabId,id,action:'abort'}).catch(()=>undefined); }
  });
  const started=await call('download',{tabId,url,action:'start'});
  while(Date.now()<end){
    const state=await call('download',{tabId,id:started.id,action:'status'});
    if(state.done)return state;
    await pause(150);
  }
  throw new Error('Browser download completion remains unconfirmed (id '+started.id+')');
}

function pagingPlan(pages) {
  if (!pages || typeof pages!=='object' || Array.isArray(pages)) throw new Error('Invalid pages options');
  const numbered=typeof pages.param==='string';
  const keys=numbered?['param','from','step','max']:['cursorParam','cursorPath','max'];
  const name=numbered?pages.param:pages.cursorParam;
  if(Object.keys(pages).some(k=>!keys.includes(k)) || !/^[\w.-]{1,80}$/.test(name??'') ||
    (!numbered && (typeof pages.cursorPath!=='string' || !pages.cursorPath))) throw new Error('Invalid page parameter or cursor path');
  const max=pages.max??10, from=pages.from??1, step=pages.step??1;
  if(!Number.isSafeInteger(max)||max<1||max>50||!Number.isSafeInteger(from)||!Number.isSafeInteger(step)||step===0)
    throw new Error('max must be 1–50; from and nonzero step must be integers');
  return {name,numbered,max,from,step};
}

function withQuery(input,name,value){
  // 只改变当前请求 URL 的查询部分，同源校验由浏览器使用实际授权页的基地址执行。
  const head=input.split('#')[0],pos=head.indexOf('?');
  const params=new URLSearchParams(pos<0?'':head.slice(pos+1));
  params.set(name,String(value));
  return (pos<0?head:head.slice(0,pos))+'?'+params.toString();
}

async function fetchData(args,call) {
  if(args.via && !['page','extension'].includes(args.via))throw new Error('Expected via:page or via:extension');
  if(args.pages && String(args.init?.method||'GET').toUpperCase()==='POST')throw new Error('POST requests cannot be repeated by pagination');
  if(args.binary) {
    if(!args.savePath || args.pages || args.via==='extension' || args.init && Object.keys(args.init).length) throw new Error('Binary reads require savePath and a plain page GET');
    return download(args,call);
  }
  const {pages,savePath,...single}=args;
  const read = async file=>{
    if(!pages) {
      const res=await call('fetch',single);
      if(!file)return res;
      if(!res.ok || !res.bodyAvailable || res.truncated)throw new Error('No complete sanitized JSON response to save');
      await file.writeFile(res.body);
      const {body,...summary}=res;
      return summary;
    }
    const plan=pagingPlan(pages), seenCursors=new Set(),results=[];
    let url=single.url, priorBody, reason='max', received=0, inline=0;
    for(let i=0;i<plan.max;i++){
      if(plan.numbered)url=withQuery(single.url,plan.name,plan.from+i*plan.step);
      const page=await call('fetch',{...single,url,cursorPath:pages.cursorPath});
      const {nextCursor,body,...summary}=page;
      if(!page.ok){reason='http_'+page.status;break;}
      if(!page.bodyAvailable || page.truncated){reason=page.reason??'body_truncated';break;}
      if(!body || body===priorBody){reason=body?'identical':'empty';break;}
      const data=JSON.parse(body);
      if(Array.isArray(data)&&!data.length){reason='empty';break;}
      if(!file && inline+body.length>(args.maxBody??120000)){reason='inline_limit';break;}
      priorBody=body; received++;
      if(file)await file.writeFile(JSON.stringify({page:i+1,...summary,data})+'\n');
      else {results.push({page:i+1,...summary,data});inline+=body.length;}
      if(!plan.numbered){
        if(nextCursor==null || nextCursor===''){reason='empty_cursor';break;}
        if(seenCursors.has(nextCursor)){reason='repeated_cursor';break;}
        seenCursors.add(nextCursor);url=withQuery(single.url,plan.name,nextCursor);
      }
    }
    return {pages:received,stopReason:reason,...(!file?{results}:{})};
  };
  return savePath?outputFile(savePath,read):read(null);
}

export function dispatchDataTool(name,args,call) {
  if(name==='network')return call(name,args);
  if(name==='download')return download(args,call);
  if(name==='fetch')return fetchData(args,call);
  throw new Error('Unknown data tool');
}
