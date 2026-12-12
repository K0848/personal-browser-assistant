import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { BridgeClient } from './lib/rpc.js';
import createTransport from './jobfill-transport.cjs';

export function jobfillRoot() {
  const folder = process.env.JOBFILL_SKILL_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../../jobfill');
  return existsSync(join(folder, 'tools/jobfill-batch-cli.js')) ? resolve(folder) : null;
}

export async function runJobfill(requestFile, { client, root = jobfillRoot() } = {}) {
  if (!root) throw new Error('请用 JOBFILL_SKILL_ROOT 指定已安装的 Jobfill 目录');
  if (typeof requestFile !== 'string' || !isAbsolute(requestFile) || !(await stat(requestFile)).isFile()) {
    throw new TypeError('requestFile 需要是用户指定的本机 JSON 文件的绝对路径');
  }
  const request = JSON.parse((await readFile(requestFile, 'utf8')).replace(/^\uFEFF/, ''));
  const { runBatch } = await import(pathToFileURL(join(root, 'tools/jobfill-batch-cli.js')).href);
  const runId = randomUUID();
  const link = client || new BridgeClient({ sessionId: 'jobfill:' + runId, client: 'jobfill', label: 'Jobfill' });
  // 草稿继承 MCP 已认领的标签。另起会话可能与调用者自己的认领冲突。
  const bridge = createTransport({ client: link, expectedUrl: request.url });
  try {
    if (link.ws?.readyState !== 1) await link.connect();
    return await runBatch(request, { rootDir: root, runIdFactory: () => runId, bridge });
  } finally {
    if (!client) await link.close();
  }
}
