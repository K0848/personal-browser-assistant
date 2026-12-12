import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { BridgeClient, localHome } from './lib/rpc.js';
import { ensureNativeConnection } from './native-connect.mjs';

export const productRoot = dirname(dirname(fileURLToPath(import.meta.url)));
export const transportPath = join(productRoot, 'src', 'jobfill-transport.cjs');

export async function startBrowserAssistant() {
  const relay = await ensureRelay();
  try {
    const native = await ensureNativeConnection();
    return {...relay, browserConnection:native.status};
  } catch (error) {
    // 受管理的电脑可能禁止登记本机通信，保留已有连接和手动连接入口。
    process.stderr.write('PBS 自动连接入口未就绪：' + error.message + '\n');
    return {...relay, browserConnection:'manual'};
  }
}

export async function probeRelay() {
  const probe = new BridgeClient({ client: 'doctor' });
  try {
    await probe.connect();
    return { running: true, connectionHistory:probe.connectionHistory, extensionOnline: probe.extensionOnline, extensionVersion:probe.extensionVersion, extensionEdition:probe.extensionEdition, extensionConnection:probe.extensionConnection, endpoint: probe.endpoint };
  } finally {
    probe.close();
  }
}

async function probeIfRunning() {
  try { return await probeRelay(); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') return null;
    throw error;
  }
}

export async function ensureRelay() {
  const running = await probeIfRunning();
  if (running) return running;
  const child = spawn(process.execPath, [join(productRoot, 'src', 'relay.mjs')], {
    detached: true, windowsHide: true, stdio: 'ignore'
  });
  let launchError;
  child.once('error', error => { launchError = error; });
  child.unref();
  // 并行启动可能有一个子进程因目录已被占用而退出；只以带凭据握手的结果判定成功。
  for (let attempt = 0; attempt < 45; attempt++) {
    if (launchError) throw launchError;
    await delay(80);
    const ready = await probeIfRunning();
    if (ready) return ready;
  }
  throw Object.assign(new Error('Relay did not start. Run node src/relay.mjs in a terminal to inspect the startup error.'), { code: 'RELAY_START_FAILED' });
}

export async function stopRelay() {
  const running = await probeIfRunning();
  if (!running) return { stopped: false, running: false };
  const config = JSON.parse(await readFile(join(localHome(), 'client.json'), 'utf8'));
  if (config.endpoint !== running.endpoint) throw new Error('Relay endpoint changed during shutdown');
  const response = await fetch(running.endpoint + '/client/shutdown', {
    method: 'POST', headers: { authorization: 'Bearer ' + config.clientToken, 'content-type': 'application/json' },
    body: '{}', redirect: 'error', signal: AbortSignal.timeout(5000)
  });
  if (!response.ok) throw new Error('Authenticated relay shutdown failed: ' + response.status);
  for (let i = 0; i < 30; i++) {
    if (!(await probeIfRunning())) return { stopped: true, running: false };
    await delay(50);
  }
  throw new Error('Relay acknowledged shutdown but remains reachable');
}

export async function doctor() {
  const status = await probeIfRunning();
  const runtime = process.env.JOBFILL_SKILL_ROOT;
  const root = process.env.PERSONAL_CHARMING_ROOT;
  const adapter = process.env.JOBFILL_BRIDGE_MODULE;
  const samePath = (a, b) => process.platform === 'win32'
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
  return {
    node: process.versions.node, root: productRoot, stateDirectory: localHome(),
    relay: status ?? { running: false, extensionOnline: false },
    jobfill: {
      personalCharmingRoot: root ?? null, rootMatches: Boolean(root && samePath(root, productRoot)),
      bridgeModule: adapter ?? null, bridgeMatches: Boolean(adapter && samePath(adapter, transportPath)),
      runtimeRoot: runtime ?? null,
      runtimeEntryExists: Boolean(runtime && existsSync(join(runtime, 'tools', 'jobfill-batch-cli.js')))
    }
  };
}
