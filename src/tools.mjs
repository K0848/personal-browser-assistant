import {listTools,validateCall} from './catalog.mjs';
import {notes} from './notes.mjs';
import {runJobfill} from './jobfill.mjs';
import {dispatchTool} from './dispatch.mjs';

export function createHandler(client, assistance) {
  let initialized = false;
  let selected;
  const owned=new Set();
  return async function handle(request, signal) {
    const started=Date.now();
    const validId = request && (typeof request.id === 'string' || Number.isSafeInteger(request.id));
    const envelope = { jsonrpc: '2.0', id: validId ? request.id : null };
    const fail = (code, message) => ({ ...envelope, error: { code, message } });
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
      ('id' in request && !validId)) return fail(-32600, 'Invalid request');
    if (!validId) return;
    if (request.method === 'initialize') {
      if (initialized || typeof request.params?.protocolVersion !== 'string') return fail(-32602, 'Invalid initialization');
      initialized = true;
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      const requested = request.params.protocolVersion;
      return { ...envelope, result: { protocolVersion: versions.includes(requested) ? requested : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'personal-charming', version: '0.5.3' } } };
    }
    if (request.method === 'ping') return { ...envelope, result: {} };
    if (!initialized) return fail(-32002, 'Initialize first');
    if (request.method === 'tools/list') return { ...envelope, result: { tools: listTools() } };
    if (request.method !== 'tools/call') return fail(-32601, 'Method not found');
    const { name, arguments: args } = request.params ?? {};
    try {
      validateCall(name, args ?? {});
    } catch (error) {
      return fail(-32602, error.message);
    }
    try {
      const options = args || {};
      let data;
      if (name === 'learnings') data = await notes(options);
      else if (name === 'jobfill_draft') {
        // 草稿与普通工具共用会话。失败时清除隐式目标，防止下一次写入使用草稿之前的页面。
        selected = null;
        if (client.ws?.readyState !== 1) owned.clear();
        data = await runJobfill(options.requestFile, {client});
        if (!data.stopReason && Number.isSafeInteger(data.tab?.tabId)) {
          selected = data.tab.tabId;
          owned.add(selected);
        }
      }
      else {
        if (client.ws?.readyState !== 1) { await client.connect(); selected = undefined; owned.clear(); }
        const call = async (method, values) => {
          const {tabId: explicit, ...params} = values;
          const target = explicit ?? selected;
          if(target === null && !(method === 'tabs' && ['list','new'].includes(params.action)) && !['status','reload'].includes(method))
            throw new Error('当前没有已核验的目标，请先明确选页');
          if (explicit && method!=='tabs' && !owned.has(explicit)) {
            const visible=await client.call('tabs',{action:'list'});
            const tab=visible.tabs?.find(t=>t.tabId===explicit);
            if (tab && !tab.occupiedByAnotherSession) {
              const claim=await client.call('tabs',{action:'select',tabId:explicit,expectedUrl:tab.url,requireUnowned:true},{tabId:explicit});
              if(claim.ownershipVerified!==true)throw new Error('标签页认领未得到核验');
              owned.add(explicit);selected=explicit;
            }
          }
          if (method === 'tabs' && ['select','close','releaseTab'].includes(params.action)) params.tabId = target;
          if (method === 'tabs' && params.action === 'select' && !params.expectedUrl) {
            const list = await client.call('tabs',{action:'list'});
            params.expectedUrl = list.tabs.find(t=>t.tabId===target)?.url;
          }
          const result = await client.call(method,params,{tabId:target});
          // 新开页失败时旧页仍可能归本会话持有；后续无编号的写入不能落回旧页。
          if (result.navigationStatus && result.ownershipVerified === false) {
            owned.delete(result.tabId);
            selected=null;
          }
          if (method === 'tabs' && result.ownershipVerified === true) {selected = result.tabId;owned.add(result.tabId);}
          if (method === 'tabs' && (params.action === 'close' || (params.action === 'releaseTab' && result.released === true))) {
            owned.delete(target);
            if (selected === target) selected = null;
          }
          return result;
        };
        data = await dispatchTool(name, options, call,signal);
        if(assistance){
          // 辅助通道失败不能把已经完成的网页操作伪装成失败，更不能促使调用方重复写入。
          try{
            await assistance.after({method:name,params:options,tabId:data?.tabId??options.tabId??selected,
              result:data,meta:request.params._meta,signal,started});
          } catch { /* 旧扩展不提供 assistState，沿用原工具结果和显式 ask。 */ }
        }
      }
      const result = {content:[{type:'text',text:JSON.stringify(data)}], structuredContent:data};
      if (data.navigationStatus && data.ownershipVerified === false) result.isError = true;
      if (name === 'jobfill_draft' && data.stopReason) result.isError = true;
      if (name === 'screenshot' && data.image) {
        const { image, ...metadata } = data;
        result.content = [{type:'image',data:image,mimeType:metadata.mimeType}];
        result.structuredContent = metadata;
      }
      return {...envelope,result};
    } catch (error) {
      // 失去回执的写入可能已经执行。向调用方返回错误，不自动重放。
      return { ...envelope, result: { isError: true, content: [{ type: 'text', text: String(error.code || 'BROWSER_ERROR') + ' ' + error.message }] } };
    }
  };
}
