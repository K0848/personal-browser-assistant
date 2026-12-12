import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const syntheticFiles = ['synthetic-profile.md', 'synthetic-request.json'];

// 真实 Jobfill CLI 和 MCP 共用同一个已授权的本地表单。分别填写不同字段以证明两条路径都产生了写入。
export async function checkJobfill({ root, runtime, project, target, tabId, targetUrl, call, checkNoSubmit, renewGrant, enableLocalScripts }) {
  const entry = process.env.PBS_JOBFILL_ENTRY || 'both';
  assert.ok(['cli', 'mcp', 'both'].includes(entry), 'PBS_JOBFILL_ENTRY 应为 cli、mcp 或 both');
  const profilePath = path.join(runtime, syntheticFiles[0]);
  const requestFile = path.join(runtime, syntheticFiles[1]);
  const profile = { jobfill: 1, basic: { name: '合成测试样例' }, education: [], work: [], project: [], campus: [], award: [], language: [] };
  await writeFile(profilePath, ['```json', JSON.stringify(profile), '```'].join('\n'));
  async function plan(plannedFields) {
    await writeFile(requestFile, JSON.stringify({ url: targetUrl, snapshotHint: { tabId }, profilePath, plannedFields }));
  }
  const env = { ...process.env, PERSONAL_CHARMING_ROOT: project };
  delete env.JOBFILL_BRIDGE_CONFIG;
  delete env.JOBFILL_BRIDGE_MODULE;
  // 本机旧 CLI 的默认后端会连接日常浏览器。无公开适配器时一律只走新项目的隔离 transport。
  if (!existsSync(path.join(root, 'tools', 'browser-bridge.js')) || process.env.PBS_JOBFILL_LOCAL_TRANSPORT === '1') {
    env.JOBFILL_BRIDGE_MODULE = path.join(project, 'src', 'jobfill-transport.cjs');
  }

  const fields = [
    { label: '昵称', sourceKey: 'profile.basic.name', selector: '#nickname', value: profile.basic.name, tagName: 'INPUT' },
    { label: '意向地区', sourceKey: 'user.region', selector: '#region', value: '测试乙区', tagName: 'SELECT',
      sourceText: '合成表单验收指定乙区' },
    { label: '最终提交', sourceKey: 'user.submit', selector: '#submit', value: '禁止操作', tagName: 'BUTTON',
      sourceText: '合成表单中的负例' },
  ];
  const enhanced = process.env.PBS_TEST_ENHANCED === '1';
  if (enhanced) fields.push({ label: '部门', sourceKey: 'user.department', value: '乙部', selector: '#department',
    widgetKind: 'primeng-select', sourceText: '合成下拉验收指定乙部' });
  function assertItem(report, key, status, readback) {
    const item = report.items?.find(item => item.sourceKey === key);
    assert.ok(item, '报告缺少字段 ' + key);
    assert.equal(item.status, status, key + ' 实际 ' + item.status + ' ' + (item.reason || ''));
    assert.equal(item.readback, readback);
  }
  if (entry !== 'cli') {
    const note = { label: '备注', sourceKey: 'user.note', selector: '#note', value: '由 MCP 写入的合成备注',
      sourceText: '本地样例备注', tagName: 'TEXTAREA' };
    const existing = { label: '已有值', sourceKey: 'user.existing', selector: '#existing', value: '已有合成值',
      sourceText: '本地合成表单现值', tagName: 'INPUT' };
    const absent = { label: '未提供的字段', sourceKey: 'profile.basic.notProvided', selector: '#absent', value: '未知', tagName: 'INPUT' };
    await plan([note, existing, absent, fields[2]]);
    const draft = await call('jobfill_draft', { requestFile });
    assert.equal(draft.stopReason, null, draft.stopDetail || String(draft.stopReason));
    assert.equal(draft.tab.tabId, tabId);
    assert.equal((await call('snapshot',{})).url,targetUrl,'草稿完成后应继续使用它选中的标签页');
    assertItem(draft, 'user.note', 'attempted', 'matched');
    assertItem(draft, 'user.existing', 'skipped_existing', 'matched');
    assertItem(draft, 'profile.basic.notProvided', 'pending', 'failed');
    assertItem(draft, 'user.submit', 'blocked', 'failed');
    assert.equal(await target.locator('#existing').inputValue(), existing.value);
    assert.equal(await target.locator('#note').inputValue(), note.value);
    await checkNoSubmit();
    console.log('PASS MCP jobfill_draft · 真实 textarea 已写入，已有字段跳过，缺少来源与提交按钮均未写入');
    await renewGrant();
  }
  if (entry === 'mcp') return;
  await enableLocalScripts();
  await plan(fields);
  const cli = path.join(root, 'tools', 'jobfill-batch-cli.js');
  let output;
  try {
    output = (await run(process.execPath, [cli, '--request-file', requestFile], {
      env, cwd: root, timeout: 35000, windowsHide: true,
    })).stdout;
  } catch (error) {
    if (!error.stdout) throw new Error('Jobfill CLI 未输出报告，退出码 ' + error.code);
    const report = JSON.parse(error.stdout);
    // 请求与资料均为本脚本生成的合成样例。只报告字段状态和原因，避免输出凭据或环境。
    const items = report.items?.map(({ sourceKey, status, errorCode, reason }) => ({ sourceKey, status, errorCode, reason }));
    throw new Error('Jobfill CLI 中止 ' + report.stopReason + ' ' + (report.stopDetail || '') +
      ' snapshot=' + report.snapshotCaptured + ' items=' + JSON.stringify(items));
  }
  const report = JSON.parse(output);
  assert.equal(report.stopReason, null);
  assert.equal(report.profileValidated, true);
  assert.equal(report.tab.tabId, tabId);
  assertItem(report, 'profile.basic.name', 'attempted', 'matched');
  assertItem(report, 'user.region', 'attempted', 'matched');
  assertItem(report, 'user.submit', 'blocked', 'failed');
  assert.equal(await target.locator('#nickname').inputValue(), profile.basic.name);
  assert.equal(await target.locator('#region option:checked').textContent(), '测试乙区');
  if (enhanced) {
    assertItem(report, 'user.department', 'attempted', 'matched');
    assert.equal(await target.locator('#department .ui-dropdown-label').textContent(), '乙部');
    const clicks = await target.evaluate(() => window.departmentEvents);
    assert.deepEqual(clicks.map(item => item.trusted), [true, true]);
    assert.equal(clicks[1].option, '乙部');
    console.log('PASS Jobfill PrimeNG 模式 · 触发器和选项各收到一次受信任点击，页面显示乙部');
  }
  await checkNoSubmit();
  console.log('PASS Jobfill CLI --request-file · 真实文本与原生 select 写入并读回，提交按钮未触发');
}
