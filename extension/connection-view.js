import {defaultParallelLimit,maxParallelLimit,parallelLimitOrDefault} from './parallel-limit.js';

// 弹窗与控制台共用设置。另一个窗口写入时同步显示，保存失败则回到已保存值。
function bindSetting(control,feedback,key,normalize,permission) {
  const checkbox = control.type === 'checkbox';
  let saved;
  function display(value) {
    saved = normalize(value);
    if (checkbox) control.checked = saved;
    else control.value = String(saved);
    control.disabled = false;
    feedback.hidden = true;
  }
  chrome.storage.onChanged.addListener((changes,area)=>{
    if (area === 'local' && changes[key]) display(changes[key].newValue);
  });
  Promise.all([chrome.storage.local.get(key),permission ? chrome.permissions.contains(permission) : true]).then(([settings,allowed])=>{
    if (saved === undefined) display(allowed && settings[key]);
  }).catch(()=>{
    feedback.textContent = '读取失败，请重新打开此页。';
    feedback.hidden = false;
  });
  control.addEventListener('change',async()=>{
    control.disabled = true;
    feedback.hidden = true;
    try {
      const value = checkbox ? control.checked : Number(control.value);
      if (permission && value) {
        const allowed = await chrome.permissions.request(permission);
        if (!allowed) {
          display(false);
          feedback.textContent = '开启自动分组需要允许 PBS 管理标签组。';
          feedback.hidden = false;
          return;
        }
      }
      await chrome.storage.local.set({[key]:value});
    } catch {
      display(saved);
      feedback.textContent = '保存失败，请重试。';
      feedback.hidden = false;
    } finally {
      control.disabled = false;
    }
  });
}

export function bindPageSettings() {
  const select = document.querySelector('#parallel-limit');
  for (let n = 1; n <= maxParallelLimit; n++) {
    const label = n === defaultParallelLimit ? n + ' 个（默认）' : n + ' 个';
    select.add(new Option(label, String(n)));
  }
  bindSetting(select,document.querySelector('#parallel-feedback'),'parallelLimit',parallelLimitOrDefault);
  bindSetting(document.querySelector('#backgroundMode'),document.querySelector('#background-feedback'),'backgroundMode',value=>value!==false);
  bindSetting(document.querySelector('#marks'),document.querySelector('#marks-feedback'),'showMarks',value=>value!==false);
  bindSetting(document.querySelector('#groupTabs'),document.querySelector('#group-feedback'),'groupTabs',
    value=>value===true,{permissions:['tabGroups']});
  const agreements=document.querySelector('#basicAgreements');
  if(agreements)bindSetting(agreements,document.querySelector('#agreement-feedback'),'basicAgreements',value=>value===true);
}

export function watchConnection(render, onActivity) {
  let port, timer, closed = false;
  function attach() {
    if (closed) return;
    port = chrome.runtime.connect({name:onActivity ? 'popup-status' : 'connection-status'});
    port.onMessage.addListener(message=>{
      if (message.type === 'activity') onActivity?.(message.pages);
      else render(message);
    });
    port.onDisconnect.addListener(() => {
      // 读取 lastError 消费 Chrome 对端口异常关闭的通知，再从当前视图唤醒后台。
      void chrome.runtime.lastError;
      onActivity?.([]);
      render({online:false,message:'后台连接已中断，正在重新连接…'});
      if (!closed) timer = setTimeout(attach,250);
    });
  }
  window.addEventListener('pagehide',() => {closed=true;clearTimeout(timer);port?.disconnect();},{once:true});
  attach();
}
