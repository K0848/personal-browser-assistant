import http from 'node:http';
import net from 'node:net';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { localHome, PROTOCOL_VERSION } from './lib/rpc.js';
import { residentIdParams } from './jobfill.mjs';
import { isParallelLimit, parallelLimitOrDefault } from '../extension/parallel-limit.js';

const LOOPBACK = '127.0.0.1';
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const INSTANCE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BROWSER_METHODS = new Set([
  'tabs', 'snapshot', 'fill', 'jobfillResidentId', 'type', 'select', 'click', 'query', 'read_text', 'scroll', 'wait',
  'key', 'eval', 'screenshot', 'network', 'fetch', 'upload', 'navigate', 'download', 'ask', 'status', 'reload'
]);
const secret = () => randomBytes(32).toString('base64url');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

function readOptional(path) {
  try { return readFileSync(path, 'utf8').trim(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return undefined; }
}

function json(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function bodyOf(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw fail(415, 'JSON_REQUIRED', 'Use application/json');
  let length = 0;
  const parts = [];
  for await (const part of req) {
    length += part.length;
    if (length > 4 * 1024 * 1024) throw fail(413, 'BODY_TOO_LARGE', 'Request exceeds 4 MiB');
    parts.push(part);
  }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (record(value)) return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw fail(400, 'INVALID_JSON', 'Expected a JSON object');
}

function listen(server, options) {
  return new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(options, () => { server.off('error', reject); accept(); });
  });
}

export async function startRelay({
  home = localHome(), port = Number(process.env.PBS_PORT ?? 19441),
  pollMs = 8000, staleMs = 12000, jobMs = 20000
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid relay port');
  mkdirSync(home, { mode: 0o700, recursive: true });
  const root = realpathSync(home);
  // 同一配置目录中的端口和凭据只允许由一个活进程发布，进程退出时操作系统回收锁。
  const homeKey = process.platform === 'win32' ? root.toLowerCase() : root;
  const tag = 'pbs-independent-' + createHash('sha256').update(homeKey).digest('hex').slice(0, 32);
  const ipc = process.platform === 'win32' ? '\\\\.\\pipe\\' + tag :
    process.platform === 'linux' ? '\0' + tag : join(root, '.relay.sock');
  const lock = net.createServer(socket => socket.destroy());
  await listen(lock, ipc);

  const clientToken = secret();
  let extensionKey, owner, endpoint, waiter, lastSeen = 0, stopping = false;
  let extensionVersion=null, extensionEdition=null, extensionConnection=null;
  // 仅保存最近的连接生命周期时间，doctor 可在恢复后核对；不记录任务或页面内容。
  const connectionHistory = {lastPollAt:null,lastPollClosedAt:null,firstPollAfterCloseAt:null};
  const pending = [];
  // 每次只保留一个领取请求，独立标签的操作可以先后领取、乱序完成。
  const inFlight = new Map();
  const sessions = new Map();
  const sockets = new Map();
  let hadMcpClient = false;
  const ownerPath = join(root, 'extension.owner');
  // 断线立即显示离线，但不能立即判定原扩展已卸载。重启后也给原实例一个恢复窗口。
  let lastOwnerActivity = Date.now();
  const online = () => Boolean(waiter || Date.now() - lastSeen < staleMs || inFlight.size);

  function finish(job, status, payload) {
    clearTimeout(job.timer);
    clearTimeout(job.resume);
    clearTimeout(job.wait?.expiry);
    inFlight.delete(job.wire.id);
    const i = pending.indexOf(job);
    if (i !== -1) pending.splice(i, 1);
    if (job.res) json(job.res, status, payload);
    dispatch();
  }

  function targetTab(wire) {
    // list、new 和 release 可能携带调用方上一次选中的编号，实际目标并非该标签。
    if (wire.method === 'tabs' && ['new','list','release'].includes(wire.params.action)) return null;
    return wire.tabId ?? wire.params.tabId;
  }

  function dispatch() {
    if (stopping || !waiter || !pending.length || inFlight.size >= waiter.limit) return;
    const active = [...inFlight.values()];
    if (active.some(job => job.wire.method === 'reload')) return;
    const barrier = pending.findIndex(job => job.wire.method === 'reload');
    const ready = pending.findIndex((job,index) => {
      if (job.resume || (barrier !== -1 && index > barrier)) return false;
      if (job.wire.method === 'reload') return index === 0 && !active.length;
      const tabId = targetTab(job.wire);
      return !active.some(other => other.session === job.session ||
        (tabId != null && tabId === targetTab(other.wire)));
    });
    if (ready === -1) return;
    const [current] = pending.splice(ready, 1);
    inFlight.set(current.wire.id,current);
    current.delivered = true;
    if (current.wait && !current.wait.deadline) current.wait.deadline = Date.now() + current.wait.timeout;
    if (current.wire.method !== 'tabs' || ['select','new'].includes(current.wire.params.action))
      current.session.touched = true;
    waiter.send({job:current.wire, limit:waiter.limit});
  }

  // 等待条件时让出网页操作通道。只接受只读探测明确返回的 WAIT_TIMEOUT，
  // 每次使用新请求 ID，迟到的回执不能结束下一次探测或触发写操作重放。
  function deferWait(job) {
    const remaining = job.wait.deadline - Date.now();
    if (remaining <= 0 || sessions.get(job.session.id) !== job.session) return false;
    // 借出通道后另一个会话可能正在导航，原会话的等待期限仍独立生效。
    job.wait.expiry ??= setTimeout(() => finish(job,422,{
      error:{code:'WAIT_TIMEOUT',message:'等待超时，尚未观察到目标条件'}
    }), remaining);
    inFlight.delete(job.wire.id);
    job.delivered = false;
    job.wire.id = randomUUID();
    job.resume = setTimeout(() => {
      job.resume = undefined;
      dispatch();
    }, Math.min(job.wait.interval, remaining));
    job.wait.interval = Math.min(150, job.wait.interval * 2);
    pending.push(job);
    dispatch();
    return true;
  }

  function enqueue(session, method, params, tabId, res) {
    const wire = { id: randomUUID(), sessionId: session.wireId, method, params, tabId: tabId ?? null,
      expiresAt: Date.now() + jobMs };
    const job = { wire, res, session };
    const timeout = params.timeout ?? 10000;
    if (method === 'wait' && ['selector','text','dom_idle'].includes(params.for) &&
        Number.isFinite(timeout) && timeout > 0 && timeout <= 15000) {
      // 老版本扩展也支持 timeout=0 的单次检查。网络空闲等待需要连续的调试会话。
      wire.params = {...params, timeout:0};
      job.wait = {timeout, interval:params.for === 'dom_idle' ? 150 : 35};
    }
    job.timer = setTimeout(() => {
      const code = job.delivered ? 'OUTCOME_UNKNOWN' : 'QUEUE_TIMEOUT';
      const message = job.delivered ? 'No extension reply. Inspect the page before retrying.' : 'Job expired before delivery';
      finish(job, 504, { error: { code, message } });
    }, jobMs);
    pending.push(job);
    dispatch();
  }

  function disconnect(session) {
    if (sessions.get(session.id) !== session) return;
    sockets.delete(session.socket);
    sessions.delete(session.id);
    // 队列中尚未交付的请求可以取消。已交付的请求等待结果，不确认浏览器已撤销它。
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].session !== session) continue;
      clearTimeout(pending[i].timer);
      clearTimeout(pending[i].resume);
      clearTimeout(pending[i].wait?.expiry);
      pending.splice(i, 1);
    }
    if (session.touched && !stopping) enqueue(session, 'tabs', { action: 'release' }, null);
  }

  function validate(req, res) {
    const route = req.url;
    const ext = ['/extension/poll','/extension/reply','/extension/wake','/extension/status'].includes(route);
    if (req.headers.host !== new URL(endpoint).host || req.socket.remoteAddress !== LOOPBACK)
      throw fail(403, 'INVALID_HOST', 'Expected loopback host');
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!ext || !EXTENSION_ORIGIN.test(origin)) throw fail(403, 'ORIGIN_DENIED', 'Origin denied');
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
    }
    if (req.method === 'OPTIONS' && ext && origin) {
      res.writeHead(204, { 'access-control-allow-methods': 'POST',
        'access-control-allow-headers': 'Authorization, Content-Type, X-PBS-Instance, X-PBS-Version, X-PBS-Edition, X-PBS-Connection' });
      res.end();
      return false;
    }
    if (!ext && !['/client/connect', '/client/call', '/client/shutdown'].includes(route)) throw fail(404, 'NOT_FOUND', 'Unknown route');
    if (req.method !== 'POST') throw fail(405, 'METHOD_DENIED', 'Use POST');
    const expected = Buffer.from('Bearer ' + (ext ? extensionKey : clientToken));
    const actual = Buffer.from(req.headers.authorization || '');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw fail(401, 'UNAUTHORIZED', 'Invalid credentials');
    if (ext) {
      const instance = req.headers['x-pbs-instance'];
      if (typeof instance !== 'string' || !INSTANCE.test(instance)) throw fail(400, 'INSTANCE_REQUIRED', 'Expected a valid extension instance ID');
      if (owner && instance !== owner && route !== '/extension/poll')
        throw fail(409, 'INSTANCE_CONFLICT', 'Another extension instance owns this relay');
      if (!owner && route !== '/extension/poll') throw fail(409, 'NOT_PAIRED', 'Poll to pair the extension');
    }
    return true;
  }

  function recoverOwner(req, data, instance) {
    const conflict = fail(409, 'INSTANCE_CONFLICT', 'Another extension instance owns this relay');
    const {issuedAt, proof} = data.recovery ?? {};
    const now = Date.now();
    // 证明绑定当前桥接进程、旧绑定和新实例。30 秒覆盖离线宽限和一次重试，不能当成长期配对码。
    if (req.headers['x-pbs-connection'] !== 'native' || data.probe !== true ||
        !Number.isSafeInteger(issuedAt) || issuedAt > now || now - issuedAt > 30000 ||
        typeof proof !== 'string' || !/^[\w-]{43}$/.test(proof)) throw conflict;
    const expected = createHmac('sha256', clientToken)
      .update(JSON.stringify(['pbs-rebind', owner, instance, issuedAt])).digest('base64url');
    if (!timingSafeEqual(Buffer.from(expected), Buffer.from(proof)) ||
        stopping || waiter || inFlight.size || pending.length || lastOwnerActivity > issuedAt) throw conflict;
    const remaining = staleMs - (now - lastOwnerActivity);
    if (remaining > 0)
      throw Object.assign(fail(409, 'OWNER_GRACE', 'Waiting for the previous extension'), {retryAfterMs:remaining});
    // 核验和原子落盘之间不让出事件循环，只有一个新实例能接手。
    const file = ownerPath + '.' + randomUUID() + '.tmp';
    writeFileSync(file, instance + '\n', {mode:0o600, flag:'wx'});
    try { renameSync(file,ownerPath); }
    catch(error) { unlinkSync(file); throw error; }
    owner = instance;
    // 旧客户端可能缓存了上一个浏览器的标签编号，必须重新握手，不能转发旧页面操作或释放任务。
    for (const session of sessions.values()) session.socket.destroy();
    sessions.clear();
    sockets.clear();
    hadMcpClient = false;
  }

  function pair(req, data) {
    const instance = req.headers['x-pbs-instance'];
    if (owner && owner !== instance) recoverOwner(req, data, instance);
    if (!owner) {
      writeFileSync(ownerPath, instance + '\n', { mode: 0o600, flag: 'wx' });
      owner = instance;
    }
    const version=req.headers['x-pbs-version'], edition=req.headers['x-pbs-edition'];
    extensionVersion=typeof version==='string'&&/^\d+(\.\d+){1,3}$/.test(version)?version:null;
    extensionEdition=['standard','enhanced'].includes(edition)?edition:null;
    extensionConnection=['native','manual'].includes(req.headers['x-pbs-connection'])?req.headers['x-pbs-connection']:null;
    lastOwnerActivity = lastSeen = Date.now();
  }

  async function handle(req, res) {
    if (!validate(req, res)) return;
    const data = await bodyOf(req);
    // 请求体到达期间可能已换绑，旧实例迟到的唤醒、查询和回执都要重新核对归属。
    if (req.url.startsWith('/extension/') && req.url !== '/extension/poll' && owner !== req.headers['x-pbs-instance'])
      throw fail(409, 'INSTANCE_CONFLICT', 'Another extension instance owns this relay');
    if (req.url === '/client/shutdown') {
      res.once('finish', () => { void relay.close(); });
      json(res, 200, { stopping: true });
      return;
    }
    if (req.url === '/extension/status') {
      // 只观察现有连接。诊断进程的短连接和弹窗自己的探测都不能使链路变为在线。
      const connected = [...sessions.values()].some(session => session.controller && !session.socket.destroyed);
      json(res,200,{online:online(),clientConnected:connected,clientDisconnected:hadMcpClient && !connected});
      return;
    }
    if (req.url === '/extension/wake') {
      if (waiter) waiter.send({job:null});
      json(res, 200, {ok:true});
      return;
    }
    if (req.url === '/extension/poll') {
      if (data.parallel === true && data.limit !== undefined && !isParallelLimit(data.limit))
        throw fail(400,'INVALID_LIMIT','并发上限超出可选范围');
      pair(req, data);
      if (waiter) throw fail(409, 'POLL_IN_PROGRESS', 'Only one outstanding poll is supported');
      connectionHistory.lastPollAt=Date.now();
      if(connectionHistory.lastPollClosedAt && !connectionHistory.firstPollAfterCloseAt)
        connectionHistory.firstPollAfterCloseAt=connectionHistory.lastPollAt;
      const entry = {
        limit: data.parallel === true ? parallelLimitOrDefault(data.limit) : 1,
        send(value) { clearTimeout(entry.timer); waiter = undefined; lastOwnerActivity = lastSeen = Date.now(); json(res, 200, value); }
      };
      connectionHistory.lastPollLimit = entry.limit;
      entry.timer = setTimeout(() => entry.send({ job: null }), Math.min(pollMs, 10000));
      waiter = entry;
      res.once('close', () => {
        if (waiter === entry) { clearTimeout(entry.timer); waiter = undefined; lastSeen = 0; lastOwnerActivity=connectionHistory.lastPollClosedAt=Date.now(); connectionHistory.firstPollAfterCloseAt=null; }
      });
      dispatch();
      // 首次连接和故障恢复只需一次真实握手，空闲时也及时确认在线。
      if (data.probe === true && waiter === entry) entry.send({job:null});
      return;
    }
    if (req.url === '/extension/reply') {
      const done = inFlight.get(data.id);
      if (!done) throw fail(409, 'STALE_REPLY', 'Job expired or already completed');
      const hasResult = Object.hasOwn(data, 'result');
      const hasError = Object.hasOwn(data, 'error');
      if (hasResult === hasError || (hasError && !(record(data.error) && typeof data.error.code === 'string' && typeof data.error.message === 'string')))
        throw fail(400, 'INVALID_REPLY', 'Expected exactly one result or structured error');
      lastOwnerActivity = lastSeen = Date.now();
      if (done.wait && hasError && data.error.code === 'WAIT_TIMEOUT' && deferWait(done)) {
        json(res, 200, {ok:true});
        return;
      }
      if (!hasError && done.wire.method === 'tabs' && done.wire.params.action === 'release') done.session.touched = false;
      finish(done, hasError ? 422 : 200, hasError ? { error: data.error } : { result: data.result });
      json(res, 200, { ok: true });
      return;
    }
    if (req.url === '/client/connect') {
      if (data.version !== PROTOCOL_VERSION) throw fail(409, 'VERSION_MISMATCH', 'Unsupported protocol');
      const id = data.sessionId;
      if (typeof id !== 'string' || !id.trim() || id.length > 128 || /[\x00-\x1f]/.test(id))
        throw fail(400, 'INVALID_SESSION', 'Expected a nonempty session ID up to 128 characters');
      if (sessions.has(id) || sockets.has(req.socket)) throw fail(409, 'SESSION_CONFLICT', 'This session is in use');
      // 每次连接的扩展侧会话都有独立后缀，迟到的交还操作不能释放后来者的标签。
      const controller = data.label === 'MCP' || data.client === 'codex' || data.client === 'mcp';
      if (controller) hadMcpClient = true;
      const session = { id, wireId: id + '/' + randomUUID(), socket: req.socket, touched: false, controller };
      sessions.set(id, session);
      sockets.set(req.socket, session);
      req.socket.once('close', () => disconnect(session));
      json(res, 200, { extensionOnline: online(), version: PROTOCOL_VERSION, extensionVersion, extensionEdition, extensionConnection, connectionHistory });
      return;
    }
    const session = sockets.get(req.socket);
    if (!session) throw fail(409, 'STALE_SESSION', 'Connect on this socket first');
    if (!BROWSER_METHODS.has(data.method)) throw fail(400, 'METHOD_DENIED', 'Unsupported browser method');
    if (!record(data.params)) throw fail(400, 'INVALID_PARAMS', 'Parameters must be an object');
    if (data.method === 'jobfillResidentId') {
      try { data.params = await residentIdParams(data.params, data.tabId); }
      catch { throw fail(400, 'ID_PROFILE_BLOCKED', '请核对网申授权和本机统一资料。'); }
      if (sockets.get(req.socket) !== session || req.socket.destroyed) throw fail(409, 'STALE_SESSION', 'Session changed');
    }
    // 独立的 Jobfill 和命令行客户端在实际调用浏览器时也算已接入。
    session.controller = true;
    if (!online()) throw fail(503, 'EXTENSION_OFFLINE', 'Paired extension is offline');
    enqueue(session, data.method, data.params, data.tabId, res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => {
      const detail = error.status ? { code: error.code, message: error.message, retryAfterMs:error.retryAfterMs } : { code: 'RELAY_ERROR', message: 'Local relay error' };
      json(res, error.status ?? 500, { error: detail });
    });
  });
  // 用户阅读网页期间保持已建立的会话。进程断开由 socket close 交还，单个任务仍有截止时间。
  server.keepAliveTimeout = 0;
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  try {
    await listen(server, { host: LOOPBACK, port });
    endpoint = 'http://' + LOOPBACK + ':' + server.address().port;
    const keyPath = join(root, 'extension.key');
    extensionKey = readOptional(keyPath);
    if (extensionKey === undefined) {
      extensionKey = secret();
      writeFileSync(keyPath, extensionKey + '\n', { mode: 0o600, flag: 'wx' });
    }
    owner = readOptional(ownerPath);
    if (!/^[\w-]{43}$/.test(extensionKey) || (owner !== undefined && !INSTANCE.test(owner))) throw new Error('Invalid saved extension pairing');
    const config = { endpoint, clientToken, version: PROTOCOL_VERSION };
    const temp = join(root, 'client.' + randomUUID() + '.tmp');
    writeFileSync(temp, JSON.stringify(config) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, join(root, 'client.json'));
  } catch (error) {
    server.close(); lock.close(); throw error;
  }
  const relay = {
    endpoint, extensionKey,
    async close() {
      if (stopping) return;
      stopping = true;
      if (waiter) waiter.send({ job: null });
      for (const job of [...pending, ...inFlight.values()])
        finish(job, 503, { error: { code: job.delivered ? 'OUTCOME_UNKNOWN' : 'RELAY_CLOSED', message: 'Relay stopped' } });
      const closed = new Promise(accept => server.close(accept));
      server.closeAllConnections();
      await closed;
      await new Promise(accept => lock.close(accept));
    }
  };
  return relay;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const relay = await startRelay();
    console.log('PBS relay: ' + relay.endpoint);
    console.log('Extension pairing key: ' + relay.extensionKey);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => relay.close());
  } catch (error) {
    console.error('Could not start PBS relay: ' + error.message);
    process.exitCode = 1;
  }
}
