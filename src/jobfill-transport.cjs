'use strict';
const { randomUUID } = require('node:crypto');

// Jobfill 的旧入口用同步 require() 创建 transport，第一条命令才握手。
module.exports = function createTransport({ client: sharedClient, expectedUrl } = {}) {
  const sessionId = sharedClient?.sessionId ?? 'jobfill:' + randomUUID();
  const clientName = sharedClient?.client ?? 'jobfill-' + process.pid;
  let client = sharedClient, connecting, closed = false;
  let observed = new Map();
  async function open() {
    if (closed) throw Object.assign(new Error('Jobfill session closed'), { code: 'SESSION_LOST' });
    if (!client) {
      const [{ startBrowserAssistant }, { BridgeClient }] = await Promise.all([import('./launcher.mjs'), import('./lib/rpc.js')]);
      await startBrowserAssistant();
      if (closed) throw Object.assign(new Error('Jobfill session closed'), { code: 'SESSION_LOST' });
      client = new BridgeClient({ client: clientName, sessionId, label: 'Jobfill' });
    }
    if (client.ws.readyState !== 1) await client.connect();
    return client;
  }
  async function request(method, args = {}) {
    if (method === 'jobfillResidentId') throw new Error('普通网申批次不能调用身份证专用操作。');
    try {
      connecting ??= open();
      const bridge = await connecting;
      if (closed || bridge.ws.readyState !== 1) throw Object.assign(new Error('Jobfill session closed'), { code: 'SESSION_LOST' });
      const { tabId, ...params } = args;
      if (method === 'tabs' && params.action === 'select') {
        params.tabId = tabId;
        params.requireUnowned = true;
        // MCP 有请求指定的地址；旧 CLI 只传编号时使用同次列表里的地址。
        params.expectedUrl ??= expectedUrl ?? observed.get(tabId);
        if (!params.expectedUrl) throw Object.assign(new Error('List the authorized page before selecting it'), { code: 'TARGET_CLOSED' });
      }
      const result = await bridge.call(method, params, { tabId });
      if (method === 'tabs' && params.action === 'new' && result?.ownershipVerified === false) {
        // 两套 Jobfill 都会凭新标签编号继续读写；未绑定时应在这里交还实际原因。
        const status = result.navigationStatus || (result.requiresAuthorization ? 'authorization_required' : 'unverified');
        const code = status === 'authorization_required' ? 'PERMISSION_DENIED' :
          status === 'load_timeout' ? 'TIMEOUT' : 'TARGET_CLOSED';
        throw Object.assign(new Error(`新标签 ${result.tabId} 未绑定（${status}），请核对目标页。`), { code });
      }
      if (method === 'tabs' && params.action === 'list') {
        const tabs = Array.isArray(result) ? result : result?.tabs;
        if (!Array.isArray(tabs)) throw new Error('Invalid tab list from extension');
        observed = new Map(tabs.map(tab => [tab.tabId ?? tab.id, tab.url]));
      }
      return result;
    } catch (error) {
      if (error.code === 'TAB_OCCUPIED' && args.requireUnowned) throw error;
      // Jobfill 遇到 SESSION_LOST 会终止整批。给出稳定的读回提示，不让中继文案改变重试决策。
      if (error.code === 'OUTCOME_UNKNOWN' || error.code === 'CLIENT_TIMEOUT') {
        throw Object.assign(new Error(`${error.code}：操作结果未知，已停止本批次。请先读回页面，再决定是否继续。`, { cause: error }), { code: 'SESSION_LOST' });
      }
      const codes = {
        EXTENSION_OFFLINE: 'NO_EXTENSION',
        CLIENT_CLOSED: 'SESSION_LOST', ECONNRESET: 'SESSION_LOST', STALE_SESSION: 'SESSION_LOST',
        TAB_CHANGED: 'TARGET_CLOSED', URL_MISMATCH: 'TARGET_CLOSED', NOT_AUTHORIZED: 'PERMISSION_DENIED',
        TAB_OCCUPIED: 'PERMISSION_DENIED', RELAY_START_FAILED: 'BRIDGE_UNAVAILABLE'
      };
      if (codes[error.code]) throw Object.assign(new Error(error.code + ': ' + error.message, { cause: error }), { code: codes[error.code] });
      throw error;
    }
  }
  const transport = {
    request,
    get connected() { return closed ? false : client ? client.ws.readyState === 1 : undefined; },
    get state() { return { connected: this.connected, closed, kind: 'connected' }; },
    get connectionMetadata() { return { client: clientName, sessionId, bridgeVersion: 1, extensionOnline: client?.extensionOnline === true }; },
    async readBack({ tabId, field }) {
      const result = await request('query', { tabId, selector: field.selector || field.css,
        ref: field.ref, snapshotId: field.snapshotId, readback: true });
      if (!result || !Object.hasOwn(result, 'value')) throw new Error('Extension did not return field readback');
      return result.value;
    },
    close() { closed = true; if (!sharedClient) client?.close(); }
  };
  for (const method of ['tabs', 'snapshot', 'eval', 'fill', 'select', 'click', 'type']) {
    transport[method] = args => request(method, args);
  }
  return transport;
};
