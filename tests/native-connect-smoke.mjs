// Windows Chrome for Testing 的首次安装验收。临时注册名确保个人 Chrome 的正式主机登记独立。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, lstat, mkdtemp, readFile, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { prepareNativeConnection } from '../src/native-connect.mjs';
import { BridgeClient } from '../src/lib/rpc.js';
import { startRelay } from '../src/relay.mjs';

assert.equal(process.platform, 'win32', '此验收检查 Windows Native Messaging 注册与 Chrome 对接');
const playwright = process.env.PBS_PLAYWRIGHT_MODULE;
const { chromium } = await import(playwright ? pathToFileURL(path.resolve(playwright)).href : 'playwright');
const temp = await realpath(os.tmpdir());
const root = await mkdtemp(path.join(temp, 'pbs-native-smoke-'));
const home = path.join(root, 'relay');
const extension = path.join(root, 'extension');
const testHost = 'com.pbs_independent.test_' + randomUUID().replaceAll('-', '');
const testManifest = path.join(root, 'test-host.json');
process.env.PBS_HOME = home;
process.env.PBS_PORT = '0';

function registry(script) {
  // 命令静态，路径及主机名从独立环境变量传递，避免将带有特殊字符的路径作为 PowerShell 代码。
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; " +
    "$parent='HKCU:\\SOFTWARE\\Google\\Chrome\\NativeMessagingHosts'; " +
    "$name=$env:PBS_SMOKE_HOST; $key=Join-Path $parent $name; " +
    "if ($name -cnotmatch '^com\\.pbs_independent\\.test_[a-f0-9]{32}$') { throw 'Unexpected test host' }; " + script
  ], { windowsHide: true, env: { ...process.env, PBS_SMOKE_HOST: testHost, PBS_SMOKE_MANIFEST: testManifest } });
}

function unregister() {
  registry(`
    $item=Get-Item -LiteralPath $key
    if ($item.SubKeyCount -ne 0 -or $item.ValueCount -ne 1 -or
      $item.GetValue('') -cne $env:PBS_SMOKE_MANIFEST) { throw 'Test registry value changed' }
    $item.Close()
    Remove-Item -LiteralPath $key
    if (Test-Path -LiteralPath $key) { throw 'Test host remained after cleanup' }
  `);
}

async function cleanup() {
  assert.equal(path.dirname(await realpath(root)), temp);
  assert.ok(path.basename(root).startsWith('pbs-native-smoke-'));
  // 非 ASCII 的 Node 安装路径会生成一个已知的目录链接；清理时验证并仅移除链接自身。
  const entries = [];
  async function inspect(dir) {
    for (const entry of await readdir(dir)) {
      const entryPath = path.join(dir, entry);
      const stat = await lstat(entryPath);
      if (stat.isSymbolicLink()) {
        assert.equal(dir, path.join(home, 'native-messaging'));
        assert.match(entry, /^node-[a-f0-9]{16}$/);
        assert.equal(await realpath(entryPath), await realpath(path.dirname(process.execPath)));
        entries.push({ entryPath, directory: false });
        continue;
      }
      assert.equal(path.dirname(await realpath(entryPath)), dir);
      if (stat.isDirectory()) await inspect(entryPath);
      else assert.ok(stat.isFile());
      entries.push({ entryPath, directory: stat.isDirectory() });
    }
  }
  await inspect(root);
  for (const entry of entries) {
    if (entry.directory) await rmdir(entry.entryPath);
    else await unlink(entry.entryPath);
  }
  await rmdir(root);
}

let registered = false;
let context, relay;
try {
  await cp(fileURLToPath(new URL('../extension/', import.meta.url)), extension, { recursive: true });
  const connection = path.join(extension, 'connection.js');
  const source = await readFile(connection, 'utf8');
  const host = 'com.pbs_independent.connect';
  assert.equal(source.split(host).length, 2, '测试扩展仅替换唯一的 Native Messaging 主机名');
  await writeFile(connection, source.replace(host, testHost), 'utf8');
  relay = await startRelay({ home, port: 0 });
  assert.notEqual(new URL(relay.endpoint).port, '19441');
  const prepared = await prepareNativeConnection({ home, extensionDir: extension });
  const manifest = JSON.parse(await readFile(prepared.manifestPath, 'utf8'));
  assert.equal(manifest.name, host);
  await writeFile(testManifest, JSON.stringify({ ...manifest, name: testHost }));
  registry(`
    if (Test-Path -LiteralPath $key) { throw 'Test key already exists' }
    $item=New-Item -Path $key
    try { Set-Item -LiteralPath $key -Value $env:PBS_SMOKE_MANIFEST }
    catch { $item.Close(); Remove-Item -LiteralPath $key; throw }
  `);
  registered = true;
  context = await chromium.launchPersistentContext('', {
    executablePath: process.env.PBS_CHROMIUM_PATH || chromium.executablePath(), headless: true,
    ignoreDefaultArgs: ['--disable-extensions'], args: ['--enable-unsafe-extension-debugging']
  });
  const cdp = await context.browser().newBrowserCDPSession();
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: extension });
  assert.deepEqual(manifest.allowed_origins, ['chrome-extension://' + id + '/']);
  // 非回环 HTTPS 用来区分普通主机的安装权限与中继专用的 loopback 权限；内容只由内存 fixture 响应。
  const testUrl = 'https://ordinary.example.invalid/form';
  await context.route(testUrl, route => route.fulfill({ contentType: 'text/html', body: '<title>Native smoke</title><input id="note">' }));
  const target = context.pages()[0];
  await target.goto(testUrl);
  const deadline = Date.now() + 30000;
  let connected = false;
  do {
    const client = new BridgeClient({ client: 'native-smoke' });
    try {
      await client.connect();
      if (client.extensionOnline) {
        assert.equal(client.endpoint, relay.endpoint);
        assert.equal(client.extensionEdition, 'enhanced');
        assert.equal(client.extensionConnection, 'native');
        const { tabs } = await client.call('tabs', { action: 'list' });
        assert.deepEqual(tabs.map(tab => tab.url), [testUrl]);
        const tabId = tabs[0].tabId;
        const claim = await client.call('tabs', { action: 'select', expectedUrl: testUrl, tabId }, { tabId });
        assert.equal(claim.ownershipVerified, true);
        await client.call('fill', { fields: [{ selector: '#note', text: 'native fixture' }] }, { tabId });
        assert.equal(await target.locator('#note').inputValue(), 'native fixture');
        assert.equal((await client.call('tabs', { action: 'release' })).released, 1);
        connected = true;
      }
    } finally { client.close(); }
    if (!connected) await sleep(250);
  } while (!connected && Date.now() < deadline);
  assert.ok(connected, '加载扩展后未在隔离中继观察到真实连接');
  const popup = await context.newPage();
  await popup.goto('chrome-extension://' + id + '/popup.html');
  await popup.locator('#connection.waiting').waitFor({timeout:5000});
  assert.equal(await popup.locator('#connection').innerText(),'已就绪');
  assert.equal(await popup.locator('#reconnect').isVisible(),false);
  const controller = await new BridgeClient({client:'codex',label:'MCP'}).connect();
  try {
    await popup.locator('#connection.online').waitFor({timeout:5000});
    assert.equal(await popup.locator('#reconnect').isVisible(),false);
  } finally {controller.close();}
  await popup.locator('#connection.offline').waitFor({timeout:5000});
  assert.equal(await popup.locator('#reconnect').isVisible(),true);
  await popup.locator('#no-owner:visible').waitFor();
  assert.equal(await popup.locator('#controlled li').count(),0);
  assert.equal(await popup.locator('.page-switch').count(),0);
  await popup.close();
  // 真实卸载会清空扩展内部编号，但桥接仍保留旧绑定。直接重装，不修改任何配对文件。
  const previousOwner=await readFile(path.join(home,'extension.owner'),'utf8');
  await cdp.send('Extensions.uninstall',{id});
  assert.equal((await cdp.send('Extensions.loadUnpacked',{path:extension})).id,id);
  const reinstalled=await context.newPage();
  await reinstalled.goto('chrome-extension://'+id+'/popup.html');
  await reinstalled.locator('#connection.waiting').waitFor({timeout:25000});
  assert.equal(await reinstalled.locator('#connection').innerText(),'已就绪');
  assert.notEqual(await readFile(path.join(home,'extension.owner'),'utf8'),previousOwner);
  const fresh=await new BridgeClient({client:'codex',label:'MCP'}).connect();
  try {
    await reinstalled.locator('#connection.online').waitFor({timeout:5000});
    const {tabs}=await fresh.call('tabs',{action:'list'});
    const {tabId}=tabs.find(t=>t.url===testUrl);
    await fresh.call('tabs',{action:'select',expectedUrl:testUrl,tabId},{tabId});
    await fresh.call('fill',{fields:[{selector:'#note',text:'reinstalled'}]},{tabId});
    assert.equal(await target.locator('#note').inputValue(),'reinstalled');
  } finally { fresh.close(); }
  console.log('PASS 卸载重装自动恢复、已就绪、已连接和重装后填写读回');
  console.log('PASS Windows Chrome ' + context.browser().version() +
    ' · 空白配置直接加载扩展，Native 自动连接、普通 HTTPS 默认列页、认领、填写与 DOM 读回');
} finally {
  try { await context?.close(); }
  finally {
    try { await relay?.close(); }
    finally {
      if (registered) unregister();
      await cleanup();
    }
  }
}
