import {watchConnection,bindPageSettings} from './connection-view.js';
import {pageSwitch,selectionLabel} from "./page-switch.js";

const tokenInput = document.querySelector("#token");
const connect = document.querySelector("#connect");
const disconnect = document.querySelector("#disconnect");
const status = document.querySelector("#status");
bindPageSettings();

async function showGrants() {
  const {grants = {}} = await chrome.storage.session.get("grants");
  const list = document.querySelector("#grants");
  list.replaceChildren();
  if (!Object.keys(grants).length) {
    const item = document.createElement("li");
    item.textContent = "尚未选用网页";
    list.append(item);
  }
  const pages = Object.values(grants);
  for (const grant of pages) {
    const item = document.createElement("li");
    const state = document.createElement("span");
    state.textContent = selectionLabel(grant,pages);
    item.append(pageSwitch(grant,message => {status.textContent = message;}), " · ", state);
    const revoke = document.createElement("button");
    revoke.className = "secondary";
    revoke.textContent = "暂停此页";
    revoke.addEventListener("click", async () => {
      const response = await chrome.runtime.sendMessage({type: "revoke", tabId: grant.tabId});
      if (response.error) status.textContent = response.error.message;
    });
    item.append(revoke);
    list.append(item);
  }
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.grants) showGrants();
});
showGrants();
watchConnection(state=>{
  status.textContent=state.message;
  connect.disabled=state.online;
  document.querySelector('#reconnect').hidden=state.online || state.checking===true;
});
async function showPause(){
  disconnect.disabled=(await chrome.storage.local.get('connectionPaused')).connectionPaused===true;
}
document.querySelector('#reconnect').addEventListener('click',async()=>{
  const res=await chrome.runtime.sendMessage({type:'reconnect'});if(res?.error)status.textContent=res.error.message;
});
chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&changes.connectionPaused)showPause();});
document.querySelector('#pair').addEventListener('submit',async event=>{
  event.preventDefault();const token=tokenInput.value.trim();tokenInput.value='';
  const res=await chrome.runtime.sendMessage({type:'pair',token});if(res.error)status.textContent=res.error.message;
});
disconnect.addEventListener('click',async()=>{const res=await chrome.runtime.sendMessage({type:'disconnect'});if(res.error)status.textContent=res.error.message;});
showPause();
