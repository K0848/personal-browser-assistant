const palette = [
  ['cyan','#168da8'], ['orange','#bf630d'], ['purple','#8557be'], ['green','#278553'],
  ['pink','#b54f85'], ['blue','#406ed0'], ['red','#c24747'], ['yellow','#977600'], ['grey','#697680']
];

export function sessionColor(number) {
  return palette[((number || 1)-1) % palette.length];
}

// 运行在页面的扩展隔离世界里。状态更新时复用同一角标，避免重播动画或遮挡点击。
function draw(enabled,number,color,caption) {
  let host = globalThis.__pbsIndicator;
  if (!enabled) {
    host?.remove();
    delete globalThis.__pbsIndicator;
    return;
  }
  if (!host?.isConnected) {
    host = document.createElement('div');
    host.setAttribute('aria-hidden','true');
    host.style.cssText='all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483646!important';
    const root = host.attachShadow({mode:'open'});
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      .edge { position:absolute; inset:0; box-shadow:inset 0 0 0 2px var(--pbs-color); }
      .badge {
        position:absolute; right:16px; bottom:16px; box-sizing:border-box;
        display:flex; align-items:center; gap:9px; max-width:min(300px,calc(100% - 32px));
        padding:7px 12px; border-radius:99px; background:rgb(22 29 39 / 94%);
        border:1px solid rgb(255 255 255 / 18%); color:#f8fafc;
        box-shadow:0 2px 5px rgb(0 0 0 / 12%),0 6px 18px rgb(0 0 0 / 13%);
        font:500 12px/16px system-ui,"Microsoft YaHei",sans-serif; white-space:nowrap;
        direction:ltr; unicode-bidi:isolate;
      }
      .lamp {
        flex:none; position:relative; isolation:isolate; height:7px; width:7px; border-radius:50%;
        background:color-mix(in srgb,var(--pbs-color) 65%,white);
      }
      .lamp::after {
        content:""; position:absolute; inset:-3px; border-radius:50%; background:var(--pbs-color);
        opacity:.3; z-index:-1;
      }
      @keyframes breathe {
        0%,100% { opacity:.18; transform:scale(.85); }
        50% { opacity:.55; transform:scale(1.25); }
      }
      @media (prefers-reduced-motion:no-preference) {
        .lamp::after { animation:breathe 2.4s ease-in-out infinite; }
      }
      strong { font-weight:650; letter-spacing:.4px; }
      .caption {
        overflow:hidden; text-overflow:ellipsis; color:#dbe3eb;
        border-left:1px solid rgb(255 255 255 / 22%); padding-left:9px;
      }
      .caption:empty { display:none; }
    `);
    root.adoptedStyleSheets = [sheet];
    const edge = document.createElement('div');
    edge.className = 'edge';
    const badge = document.createElement('div');
    badge.className = 'badge';
    const lamp = document.createElement('i');
    lamp.className = 'lamp';
    const text = document.createElement('span');
    text.className = 'caption';
    badge.append(lamp,document.createElement('strong'),text);
    root.append(edge,badge);
    document.documentElement.append(host);
    globalThis.__pbsIndicator = host;
  }
  host.style.setProperty('--pbs-color',color);
  const name = 'PBS ' + number;
  host.shadowRoot.querySelector('strong').textContent = name;
  host.shadowRoot.querySelector('.caption').textContent = caption === name ? '' : caption;
}

export async function showPageMarks(tabId,grant,enabled) {
  const target = grant?.documentId ? {tabId,documentIds:[grant.documentId]} : {tabId};
  const number = grant?.sessionNumber || 1;
  const args = [Boolean(enabled && grant?.owner),number,sessionColor(number)[1],grant?.intent || grant?.label || ''];
  try {
    await chrome.scripting.executeScript({target,func:draw,args});
  } catch (error) {
    // 受限网页或已关闭的文档可能无法注入，标记失败不改变页面认领。
    console.warn('更新网页控制标记失败',error.message);
  }
}

export async function showIndicator(tabId,grant) {
  const {showMarks=true}=await chrome.storage.local.get('showMarks');
  await showPageMarks(tabId,grant,showMarks);
}
