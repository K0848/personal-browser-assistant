export function pageSwitch(page, onError) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "page-switch";
  button.textContent = [page.label,page.title || new URL(page.url).hostname].filter(Boolean).join(" · ");
  button.title = "切换到原标签页 · " + button.textContent;
  button.addEventListener("click", async () => {
    try {
      // 用原标签 ID 切换，保留表单编辑状态，也能区分地址相同的两个标签。
      const target = await chrome.tabs.get(page.tabId);
      if (target.url !== page.url || (target.pendingUrl && !page.owner)) throw new Error();
      const active = await chrome.tabs.update(page.tabId,{active:true});
      await chrome.windows.update(active.windowId,{focused:true});
    } catch {
      onError("无法切换到这个标签页，它可能已关闭或已跳转。");
    }
  });
  return button;
}

export function sessionNumber(page,pages) {
  if (page.sessionNumber) return page.sessionNumber;
  const owners = [...new Set(pages.map(item => item.owner).filter(Boolean))].sort();
  return owners.indexOf(page.owner) + 1;
}

export function selectionLabel(page,pages) {
  if (!page.owner) return "空闲";
  const state = page.selected ? "会话选中" : "会话使用中";
  return '会话 ' + sessionNumber(page,pages) + ' · ' + state;
}
