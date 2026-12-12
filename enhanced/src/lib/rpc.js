import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PROTOCOL_VERSION = 1;
export const localHome = () => process.env.PBS_HOME || join(homedir(), '.pbs-independent');

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

export class BridgeClient {
  constructor({ client = 'local', sessionId, label = '' } = {}) {
    this.client = client;
    this.sessionId = sessionId ?? crypto.randomUUID();
    this.label = label;
    this.ws = { readyState: 3 };
    this.extensionOnline = false;
    this.versionMismatch = false;
    this.requests = new Set();
  }

  async connect() {
    if (this.ws.readyState === 1) return this;
    if (this.connecting) return this.connecting;
    this.connecting = this.open();
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  async open() {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1, timeout: 0 });
    this.agent = agent;
    this.ws.readyState = 0;
    try {
      const configPath = join(localHome(), 'client.json');
      const config = JSON.parse(await readFile(configPath, 'utf8'));
      const url = new URL(config.endpoint);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password ||
          url.search || url.hash || url.pathname !== '/' || !/^[\w-]{43}$/.test(config.clientToken)) {
        throw failure('INVALID_CONFIG', 'Invalid loopback relay configuration');
      }
      if (this.agent !== agent) throw failure('CLIENT_CLOSED', 'Client closed during connect');
      this.endpoint = url.origin;
      this.token = config.clientToken;
      const hello = {
        client: this.client, sessionId: this.sessionId, label: this.label, version: PROTOCOL_VERSION
      };
      let result;
      try {
        result = await this.request('/client/connect', hello);
      } catch (error) {
        // 同端口重启时，第一次读取可能恰好早于新配置的原子发布。
        // 仅在本次握手被拒且本机已发布新凭据时再握手一次。网页任务不走此分支。
        if (error.code !== 'UNAUTHORIZED') throw error;
        const updated = JSON.parse(await readFile(configPath,'utf8'));
        if (this.agent !== agent || updated.endpoint !== config.endpoint ||
            updated.clientToken === this.token || !/^[\w-]{43}$/.test(updated.clientToken)) throw error;
        this.token = updated.clientToken;
        result = await this.request('/client/connect', hello);
      }
      this.versionMismatch = result.version !== PROTOCOL_VERSION;
      if (this.versionMismatch) throw failure('VERSION_MISMATCH', 'Unsupported relay protocol');
      if (this.agent !== agent) throw failure('CLIENT_CLOSED', 'Relay connection closed');
      this.connectionHistory = result.connectionHistory;
      this.extensionOnline = result.extensionOnline;
      this.extensionVersion = result.extensionVersion ?? null;
      this.extensionEdition = result.extensionEdition ?? null;
      this.extensionConnection = result.extensionConnection ?? null;
      this.ws.readyState = 1;
      return this;
    } catch (error) {
      if (error.code === 'VERSION_MISMATCH') this.versionMismatch = true;
      if (this.agent === agent) this.close();
      throw error;
    }
  }

  async call(method, params = {}, { tabId } = {}) {
    if (this.ws.readyState !== 1) throw failure('CLIENT_CLOSED', 'Connect before calling the relay');
    try {
      const reply = await this.request('/client/call', { method, params, tabId });
      this.extensionOnline = true;
      return reply.result;
    } catch (error) {
      if (error.code === 'EXTENSION_OFFLINE') this.extensionOnline = false;
      throw error;
    }
  }

  request(path, body) {
    const agent = this.agent;
    return new Promise((resolve, reject) => {
      const request = http.request(this.endpoint + path, {
        agent, method: 'POST',
        headers: { authorization: 'Bearer ' + this.token, 'content-type': 'application/json' }
      }, response => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { data += chunk; });
        response.on('error', reject);
        response.on('end', () => {
          try {
            const value = JSON.parse(data);
            if (response.statusCode !== 200) throw failure(value.error.code, value.error.message);
            resolve(value);
          } catch (error) {
            reject(error);
          }
        });
      });
      this.requests.add(request);
      // 包含等待套接字的时间。断线后的操作结果可能未知，绝不重发填表请求。
      const timer = setTimeout(() => request.destroy(failure('CLIENT_TIMEOUT', 'Relay request timed out')), 25000);
      request.once('socket', socket => {
        if (path === '/client/connect') {
          socket.once('close', () => { if (this.agent === agent) this.close(); });
        }
      });
      request.once('close', () => {
        clearTimeout(timer);
        this.requests.delete(request);
      });
      request.once('error', reject);
      request.end(JSON.stringify(body));
    });
  }

  close() {
    this.ws.readyState = 3;
    this.extensionOnline = false;
    const agent = this.agent;
    this.agent = undefined;
    for (const request of this.requests) request.destroy(failure('CLIENT_CLOSED', 'Client closed'));
    agent?.destroy();
  }
}
