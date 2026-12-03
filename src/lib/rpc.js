// MCP server 侧的桥客户端：确保桥活着（不在就拉起），连上，发 cmd 收 res。
//
// 「确保桥活着」是这里最容易写错的地方：N 个 agent 会话可能同时冷启动，
// 都发现桥没跑、都去 spawn，就会有 N-1 个进程撞 EADDRINUSE 后死掉，
// 顺带把 bridge.json 里的 token 写乱。用排它文件锁把启动权收敛到一个进程。
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { WebSocket } from 'ws';
import { DEFAULT_PORT, LOCK_FILE, LOG_FILE, readBridgeInfo, ensureHome } from './paths.js';
import { VERSION } from './version.js';
import { BRIDGE_PRODUCT } from '../../extension/bridge-config.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.js');

// 会话身份。扩展用它认领「我的受控标签页」，所以它必须比桥活得久——
// 桥会因为版本换代、空闲自杀、崩溃而重启，而每次重启都会让桥自己的连接序号
// 从 1 重新数起。以前拿那个序号当身份，结果是：桥一重启，所有会话的受控标签页
// 集体丢失，然后各自去继承「最近被谁碰过的那个 tab」——两个 agent 撞进同一个
// 页面，或落在一个陌生页面上。
//
// 用父进程 pid：同一个 Claude Code 窗口里 MCP server 重启也不变，
// 不同窗口天然互异，而且不需要落盘。pid 被系统回收复用时会跟一个早已结束的
// 会话撞号——但那个会话已经不在线，它的标签页本来就该可被继承，
// 撞上的后果和今天的默认行为一样，不额外制造问题。
function makeSessionId(client) {
  const ppid = process.ppid;
  if (!ppid || ppid <= 1) return `${client}:r${Math.random().toString(36).slice(2, 10)}`;
  return `${client}:p${ppid}`;
}

export class BridgeClient {
  // sessionId 可以由调用方指定：宿主如果自己有一个稳定的会话标识，那个比
  // 从 ppid 猜出来的更准。不指定就用默认那套。
  constructor({ client = 'unknown', sessionId, label } = {}) {
    this.client = client;
    this.label = label;
    this.pinnedSid = !!sessionId;
    this.sessionId = sessionId || makeSessionId(client);
    this.ws = null;
    this.seq = 0;
    this.waiting = new Map();
    this.extensionOnline = false;
    this.onEvent = () => {};
  }

  // 宿主的真名要到 MCP initialize 之后才知道（见 src/lib/host.js），而桥要到
  // 第一条命令才连——中间这段窗口允许改口。连上之后 sid 已经在扩展那边认领了
  // 标签页，再改就是换了个人，所以连上后一律拒绝。
  identify(client, label) {
    if (this.ws) return false;
    this.client = client;
    this.label = label;
    if (!this.pinnedSid) this.sessionId = makeSessionId(client);
    return true;
  }

  async connect({ timeoutMs = 15000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let spawned = false;
    while (Date.now() < deadline) {
      const info = readBridgeInfo();
      if (info?.product === BRIDGE_PRODUCT) {
        try {
          await this.#open(info);
          return this;
        } catch (error) {
          // 用已握手的桥版本判断，磁盘记录里的 PID 可能已被别的进程复用。
          if (error.code === 'BRIDGE_VERSION') throw error;
        }
      }
      if (!spawned) spawned = tryStartBridge();
      await sleep(250);
    }
    throw new Error('连不上 personal-charming 桥。运行 `node src/cli.js doctor` 检查连接');
  }

  #open(info) {
    return new Promise((resolve, reject) => {
      // Node 客户端省略 Origin，并用桥 token 表明 Agent 身份。
      const ws = new WebSocket(`ws://127.0.0.1:${info.port || DEFAULT_PORT}`);
      const fail = (error) => {
        clearTimeout(timer);
        ws.close();
        reject(error instanceof Error ? error : new Error('桥连接失败'));
      };
      const timer = setTimeout(() => fail(new Error('握手超时')), 4000);

      ws.onerror = fail;
      ws.onclose = () => fail(new Error('桥在握手时关闭连接'));
      ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', role: 'agent', token: info.token, client: this.client, label: this.label, sessionId: this.sessionId, v: 1 }));
      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return fail(new Error('桥的握手响应不是有效 JSON'));
        }
        if (msg?.type !== 'welcome' || msg.product !== BRIDGE_PRODUCT) {
          return fail(new Error('桥的握手响应不属于 personal-charming'));
        }
        if (msg.bridge !== VERSION) {
          const error = new Error(`桥版本 v${msg.bridge} 与 CLI v${VERSION} 不一致。关闭当前 personal-charming 桥后，运行 \`node src/cli.js doctor\`。`);
          error.code = 'BRIDGE_VERSION';
          return fail(error);
        }
        clearTimeout(timer);
        this.ws = ws;
        this.extensionOnline = !!msg.extensionOnline;
        this.extensionVersion = msg.extensionVersion;
        this.versionMismatch = !!msg.versionMismatch;
        ws.onmessage = (e2) => this.#dispatch(JSON.parse(e2.data));
        ws.onclose = () => { this.ws = null; this.#failAll('桥连接已断开'); };
        ws.onerror = () => {};
        return resolve(this);
      };
    });
  }

  #dispatch(msg) {
    if (msg.type === 'res') {
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      clearTimeout(w.timer);
      if (msg.ok) {
        w.resolve(msg.data ?? {});
      } else {
        const error = new Error(msg.error?.message || '命令失败');
        error.code = msg.error?.code || 'INTERNAL';
        for (const key of ['next', 'mayHaveExecuted', 'observation', 'postcondition']) {
          if (msg.error?.[key] !== undefined) error[key] = msg.error[key];
        }
        w.reject(error);
      }
      return;
    }
    if (msg.type === 'event') {
      if (msg.event === 'extension_online') this.extensionOnline = true;
      if (msg.event === 'extension_offline') this.extensionOnline = false;
      this.onEvent(msg);
    }
  }

  // 主动断开。少了这个方法，进程会被一条开着的 WebSocket 一直吊着不退出——
  // 测试跑完不返回、MCP server 关不干净，都是这个原因。
  close() {
    this.#failAll('客户端主动关闭');
    try { this.ws?.close(1000, 'bye'); } catch { /* 已经断了 */ }
    this.ws = null;
  }

  #failAll(reason) {
    for (const [, w] of this.waiting) {
      clearTimeout(w.timer);
      w.reject(Object.assign(new Error(reason), { code: 'INTERNAL' }));
    }
    this.waiting.clear();
  }

  // 桥侧已有 30s 超时兜底；这里的 35s 只防「桥自己也没了」的情况
  async call(cmd, params = {}, { tabId, timeoutMs = 35000 } = {}) {
    if (!this.ws) await this.connect();
    const id = 'c' + ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(Object.assign(new Error('桥无响应'), { code: 'TIMEOUT' }));
      }, timeoutMs);
      this.waiting.set(id, { resolve, reject, timer });
      // 桥侧也要知道这条命令能等多久，否则它按默认 30s 就把慢命令判死了
      this.ws.send(JSON.stringify({ type: 'cmd', id, cmd, params, tabId, timeout: timeoutMs - 3000 }));
    });
  }
}

// 抢锁开桥：拿到锁的那个进程 spawn，其余的什么都不做、轮询等它起来
export function tryStartBridge() {
  ensureHome();
  let fd;
  try {
    fd = fs.openSync(LOCK_FILE, 'wx'); // O_EXCL：只有一个进程能建成功
  } catch {
    const age = Date.now() - (fs.statSync(LOCK_FILE).mtimeMs || 0);
    if (age > 30000) { try { fs.unlinkSync(LOCK_FILE); } catch {} } // 上次崩在这儿留下的死锁
    return false;
  }
  try {
    const out = fs.openSync(LOG_FILE, 'a');
    const child = spawn(process.execPath, [CLI, 'bridge'], {
      detached: true,
      stdio: ['ignore', out, out],
    });
    child.unref();
    return true;
  } finally {
    fs.closeSync(fd);
    setTimeout(() => { try { fs.unlinkSync(LOCK_FILE); } catch {} }, 3000).unref?.();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
