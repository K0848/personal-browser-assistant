import assert from 'node:assert/strict';
import {readFile, unlink} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';

const payload=Buffer.alloc(1700000,0x37);
let receivedPosts=0;
export function serveDataFixture(req,res){
  const url=new URL(req.url,'http://127.0.0.1');
  const json=value=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));};
  if(url.pathname==='/pbs-observed-api'){
    json([{count:8,token:'redact-observed-token'}]);
  } else if(url.pathname==='/pbs-late-network'){
    json({count:63,token:'private-delay-token'});
  } else if(url.pathname==='/pbs-post-count'){
    json({count:receivedPosts});
  } else if(url.pathname==='/pbs-late-post' && req.method==='POST'){
    receivedPosts++;
    const timer=setTimeout(()=>json({count:1}),13500);
    res.on('close',()=>clearTimeout(timer));
  } else if(url.pathname==='/pbs-post' && req.method==='POST'){
    receivedPosts++;
    const chunks=[];
    req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>{
      const body=Buffer.concat(chunks).toString();
      const count=req.headers['content-type']?.includes('application/json')?JSON.parse(body).count:Number(new URLSearchParams(body).get('count'));
      json({count,kind:(req.headers.origin||'').startsWith('chrome-extension:')?'extension':'page'});
    });
  } else if(url.pathname==='/pbs-api'){
    const page=Number(url.searchParams.get('page')||1);
    json(page<=2?[{count:page,email:'fixture@example.invalid',token:'redact-me'}]:[]);
  } else if(url.pathname==='/pbs-cursor'){
    json({count:url.searchParams.has('after')?2:1,next:url.searchParams.has('after')?null:'page-2'});
  } else if(url.pathname==='/pbs-file.bin'){
    res.writeHead(200,{'content-type':'application/octet-stream','content-length':payload.length});res.end(payload);
  } else if(url.pathname==='/pbs-redirect'){
    res.writeHead(302,{location:'http://localhost:'+req.socket.localPort+'/pbs-api'});res.end();
  } else return false;
  return true;
}

export async function checkDataTools({call,target,context,tabId,runtime,targetUrl,downloads=true,setPost,testDeadline=false}) {
  const data=(name,args)=>call(name,{tabId,...args});
  const checks=[];
  const json=await data('fetch',{url:'/pbs-api',pages:{param:'page',max:5}});
  assert.equal(json.pages,2);assert.equal(json.stopReason,'empty');
  assert.equal(json.results[1].data[0].count,2);
  assert.equal(json.results[0].data[0].email,'[redacted]');
  assert.ok(!JSON.stringify(json).includes('redact-me'));
  const cursor=await data('fetch',{url:'/pbs-cursor',pages:{cursorParam:'after',cursorPath:'next',max:6}});
  assert.equal(cursor.pages,2);assert.equal(cursor.stopReason,'empty_cursor');
  const post={url:'/pbs-post',init:{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({count:18})}};
  const count=async()=>JSON.parse((await data('fetch',{url:'/pbs-post-count'})).body).count;
  const before=await count();
  if(setPost) {
    await setPost(false);
    await assert.rejects(data('fetch',post));assert.equal(await count(),before);
    await setPost(true);
  }
  assert.deepEqual(JSON.parse((await data('fetch',post)).body),{count:18,kind:'page'});
  const formPost={url:'/pbs-post',via:'extension',init:{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({count:19}).toString()}};
  assert.deepEqual(JSON.parse((await data('fetch',formPost)).body),{count:19,kind:'extension'});
  await assert.rejects(data('fetch',{...post,pages:{param:'page',max:2}}));
  await assert.rejects(data('fetch',{...post,init:{...post.init,headers:{...post.init.headers,Authorization:'fake'}}}));
  assert.equal(await count(),before+2);
  if(testDeadline){
    await assert.rejects(data('fetch',{...post,url:'/pbs-late-post'}),/attempted once|OUTCOME_UNKNOWN/);
    assert.equal(await count(),before+3);
    checks.push('deadline after received POST yields unknown outcome and exactly one server request');
  }
  await assert.rejects(data('fetch',{url:'/pbs-redirect'}));
  await assert.rejects(data('fetch',{url:'http://localhost:'+new URL(targetUrl).port+'/pbs-api'}));
  checks.push('GET pagination, cursor, redaction and origin/redirect rejection');
  checks.push('authorized one-shot JSON/form POST and real extension principal');
  // 先建立观察，再让网页仅请求一次独立路径。只轮询已经观测到的记录。
  await data('network',{match:'/pbs-observed-api'});
  await target.evaluate(async()=>{await (await fetch('/pbs-observed-api?sample=1')).json();});
  async function capturedResponse(path) {
    const until=Date.now()+2500;
    while(Date.now()<until) {
      const list=await data('network',{match:path});
      assert.ok(list.resources.every(x=>!x.url.includes('?')));
      if(list.requests.some(x=>x.source==='observed-request' && x.status===200 && x.bodyAvailable))
        return data('network',{body:path});
      await new Promise(done=>setTimeout(done,60));
    }
    throw new Error('No completed document response for '+path);
  }
  const captured=await capturedResponse('/pbs-observed-api');
  assert.equal(captured.source,'observed-request');assert.equal(JSON.parse(captured.body)[0].token,'[redacted]');
  await target.evaluate(()=>{window.__pbsSlowDone=false;setTimeout(async()=>{
    await (await fetch('/pbs-late-network')).json();window.__pbsSlowDone=true;
  },1450);});
  await target.waitForFunction(()=>window.__pbsSlowDone);
  const delayed=await capturedResponse('/pbs-late-network');
  assert.deepEqual(JSON.parse(delayed.body),{count:63,token:'[redacted]'});
  checks.push('response first requested 1.45 seconds after the preceding network command returned');
  checks.push('real page-generated XHR/fetch response and resource metadata');
  if(!downloads)return checks;
  const explicit=join(runtime,'network-explicit.bin');
  try {
    const saved=await data('download',{url:'/pbs-file.bin',savePath:explicit});
    assert.equal(saved.bytes,payload.length);assert.ok((await readFile(explicit)).equals(payload));
    await assert.rejects(data('download',{url:'/pbs-file.bin',savePath:explicit}));
  } finally {await unlink(explicit).catch(e=>{if(e.code!=='ENOENT')throw e;});}
  const cdp=await context.browser().newBrowserCDPSession();
  let confirmedFile;
  try {
    // 两个调用者都用临时持久配置启动 Chrome，下载属于默认浏览器上下文。
    await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:runtime});
    const native=await data('download',{url:'/pbs-file.bin',timeout:12000});
    assert.equal(native.done,true);assert.equal(dirname(native.savePath),runtime);
    assert.match(basename(native.savePath),/^(pbs-file\.bin|[a-f0-9-]{36})$/i);
    assert.ok((await readFile(native.savePath)).equals(payload));
    confirmedFile=native.savePath;
  } finally {
    if(confirmedFile)await unlink(confirmedFile);
    await cdp.detach();
  }
  checks.push('browser default folder and explicit 1.7 MB verified files');
  return checks;
}
