export function handleAttachment(grant,params,inject) {
  return inject(grant,(p,owner)=>{
    const items=globalThis.__pbsTransfers??=new Map();
    if(p.action==='start'){
      const targets=document.querySelectorAll(p.dropSelector||p.selector||'input[type=file]');
      if(targets.length!==1)throw new Error('需要唯一的文件控件或拖放区域');
      const el=targets[0];
      if(!p.dropSelector&&(!(el instanceof HTMLInputElement)||el.type!=='file'||el.disabled))throw new Error('无法使用此文件控件');
      const id=crypto.randomUUID();
      for(const [key,value] of items)if(value.owner===owner)items.delete(key);
      items.set(id,{owner,el,name:p.fileName,size:p.size,parts:[],offset:0,drop:Boolean(p.dropSelector)});
      return {id};
    }
    const state=items.get(p.id);
    if(!state||state.owner!==owner)throw new Error('附件传输已失效');
    if(p.action==='clear'){items.delete(p.id);return {closed:true};}
    if(!state.el.isConnected)throw new Error('文件控件已被替换');
    if(p.action==='part'){
      const bytes=Uint8Array.from(atob(p.base64),c=>c.charCodeAt(0));
      if(state.offset+bytes.length>state.size)throw new Error('附件长度已改变');
      state.parts.push(new Blob([bytes]));state.offset+=bytes.length;return {received:state.offset};
    }
    if(p.action!=='finish'||state.offset!==state.size)throw new Error('附件传输不完整');
    const ext=state.name.split('.').pop().toLowerCase();
    const mime={txt:'text/plain',pdf:'application/pdf',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',json:'application/json',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'}[ext]||'application/octet-stream';
    const file=new File(state.parts,state.name,{type:mime});
    const transfer=new DataTransfer();transfer.items.add(file);
    if(state.drop){
      state.el.dispatchEvent(new DragEvent('drop',{dataTransfer:transfer,bubbles:true,cancelable:true}));
      return {fileName:file.name,size:file.size,dropDispatched:true,verified:false};
    }
    state.el.files=transfer.files;state.el.dispatchEvent(new Event('input',{bubbles:true}));state.el.dispatchEvent(new Event('change',{bubbles:true}));
    const actual=state.el.files[0];
    return {fileName:actual?.name,size:actual?.size,verified:actual?.name===state.name&&actual?.size===state.size};
  },params,grant.binding);
}
