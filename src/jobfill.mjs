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

// 单独处理本人身份证。请求只携带本次授权和定位信息，避免把号码复制到请求、普通批次及报告中。
function validTarget(url, jobTitle, selector, tabId) {
  if (!Number.isSafeInteger(tabId) || tabId < 1 ||
      ![url, jobTitle, selector].every(s => typeof s === 'string' && s.trim() && s === s.trim()) ||
      !URL.canParse(url)) return false;
  const target = new URL(url);
  return target.protocol === 'https:' && target.href === url && !target.username && !target.password;
}

// 仅由本机中继补入号码。浏览器调用方不能选资料路径，也不能传入任意号码。
export async function residentIdParams(params, tabId) {
  const {expectedUrl, snapshotId, userConfirmed, jobTitle, selector} = params;
  if (!validTarget(expectedUrl, jobTitle, selector, tabId) || userConfirmed !== true ||
      typeof snapshotId !== 'string' || !snapshotId ||
      Object.keys(params).some(k => !['expectedUrl','snapshotId','userConfirmed','jobTitle','selector'].includes(k)))
    throw new Error('缺少原网申目标或授权。');
  const root = jobfillRoot();
  const {default: profile} = await import(pathToFileURL(join(root, 'extension/profile.js')).href);
  const basic = profile.parse(await readFile(join(root, 'data/profile.md'), 'utf8')).basic;
  const number = basic?.idNumber;
  if (typeof number !== 'string' || !/^[1-9]\d{16}[\dX]$/.test(number) ||
      !/^(?:中国-?)?(?:居民)?身份证$/.test(basic.idType) ||
      (basic.birthday && basic.birthday.replaceAll('-', '') !== number.slice(6,14)))
    throw new Error('统一资料中的身份证信息缺失或不一致。');
  return {...params, number};
}

async function fillResidentId(request, client, runId) {
  const {url, jobTitle, selector, snapshotHint, userConfirmed} = request;
  const tabId = snapshotHint?.tabId;
  if (userConfirmed !== true || !validTarget(url, jobTitle, selector, tabId) ||
      Object.keys(request).some(k => !['action','url','jobTitle','selector','snapshotHint','userConfirmed'].includes(k)) ||
      Object.keys(snapshotHint).some(k => k !== 'tabId')) {
    throw new Error('需要本人明确授权、本次网申的完整 HTTPS 地址、岗位、标签和身份证输入框。不能混入其他操作。');
  }
  const call = (method, params) => client.call(method, {expectedUrl:url, ...params}, {tabId});
  const claim = await call('tabs', {action:'select', tabId, requireUnowned:true});
  if (claim?.ownershipVerified !== true || claim.tabId !== tabId) throw new Error('网申标签认领未核实。');
  const snapshot = await call('snapshot', {});
  if (snapshot?.url !== url || !snapshot.snapshotId) throw new Error('无法核实原网申页面。');
  let result;
  try {
    result = await call('jobfillResidentId', {snapshotId:snapshot.snapshotId, jobTitle, selector, userConfirmed});
  } catch (error) {
    if (error.code === 'ID_PROFILE_BLOCKED') throw new Error('请核对中继使用的 Jobfill 目录、本人授权和身份证资料。');
    if (error.code === 'METHOD_DENIED' || error.code === 'UNSUPPORTED_METHOD') throw new Error('请更新并重启 PBS 中继和扩展。');
    const code = error.code === 'ID_FIELD_BLOCKED' ? 'ID_FIELD_BLOCKED' : 'OUTCOME_UNKNOWN';
    throw Object.assign(new Error(code === 'ID_FIELD_BLOCKED' ? '网申岗位、证件类型、字段或已有值不匹配，未写入。' :
      '身份证填写结果未知，请先核对原页面，勿重复填写。'), {code});
  }
  if (result?.matched !== true || typeof result.changed !== 'boolean') {
    throw new Error('无法核实身份证填写结果，请先核对原页面，勿重复填写。');
  }
  const status = result.changed ? 'attempted' : 'skipped_existing';
  return {runId, tab:{tabId}, items:[{sourceKey:'profile.basic.idNumber', status, readback:'matched'}],
    summary:{[status]:1}, stopReason:null};
}

export async function runJobfill(requestFile, { client, root = jobfillRoot() } = {}) {
  if (!root) throw new Error('请用 JOBFILL_SKILL_ROOT 指定已安装的 Jobfill 目录');
  if (typeof requestFile !== 'string' || !isAbsolute(requestFile) || !(await stat(requestFile)).isFile()) {
    throw new TypeError('requestFile 需要是用户指定的本机 JSON 文件的绝对路径');
  }
  const request = JSON.parse((await readFile(requestFile, 'utf8')).replace(/^\uFEFF/, ''));
  const runId = randomUUID();
  const link = client || new BridgeClient({ sessionId: 'jobfill:' + runId, client: 'jobfill', label: 'Jobfill' });
  // 草稿继承 MCP 已认领的标签。另起会话可能与调用者自己的认领冲突。
  const bridge = createTransport({ client: link, expectedUrl: request.url });
  try {
    if (link.ws?.readyState !== 1) await link.connect();
    if (request.action === 'fillConfirmedResidentId') return await fillResidentId(request, link, runId);
    const { runBatch } = await import(pathToFileURL(join(root, 'tools/jobfill-batch-cli.js')).href);
    return await runBatch(request, { rootDir: root, runIdFactory: () => runId, bridge });
  } finally {
    if (!client) await link.close();
  }
}
