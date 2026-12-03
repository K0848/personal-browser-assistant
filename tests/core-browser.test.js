import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocket, WebSocketServer } from 'ws';
import { BRIDGE_PORTS, BRIDGE_PRODUCT } from '../extension/bridge-config.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-charming-core-test-'));
process.env.PERSONAL_CHARMING_HOME = home;
const { HOME, DEFAULT_PORT, writeBridgeInfo } = await import('../src/lib/paths.js');
const { BridgeClient } = await import('../src/lib/rpc.js');
const { startBridge, VERSION } = await import('../src/bridge.js');

after(() => {
  for (const filename of ['audit.jsonl', 'bridge.json']) {
    const file = path.join(home, filename);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  fs.rmdirSync(home);
});

const { key } = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
const fingerprint = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
const extensionId = fingerprint.replace(/[0-9a-f]/g, (digit) => 'abcdefghijklmnop'[parseInt(digit, 16)]);
const extensionOrigin = `chrome-extension://${extensionId}`;

function connectExtension(url, options = {}) {
  return new WebSocket(url, { origin: extensionOrigin, ...options });
}

function readMessage(socket) {
  return once(socket, 'message').then(([raw]) => JSON.parse(raw));
}

test('独立桥拒绝其它扩展并将后续操作和表单核验送达 MCP', async (t) => {
  assert.equal(HOME, home);
  assert.deepEqual(BRIDGE_PORTS, [18999]);
  assert.equal(DEFAULT_PORT, BRIDGE_PORTS[0]);

  const bridge = startBridge({ port: 0, writeInfo: false });
  t.after(() => bridge.close());
  await bridge.ready;
  const port = bridge.wss.address().port;
  const url = `ws://127.0.0.1:${port}`;
  writeBridgeInfo({ product: BRIDGE_PRODUCT, port, token: bridge.token, pid: process.pid, version: VERSION });

  const unrelated = connectExtension(url, { origin: 'chrome-extension://foiljmaplphdfimfcnfdpekhdnfbgfbf' });
  const [handshakeError] = await once(unrelated, 'error');
  assert.match(handshakeError.message, /403/);

  const wrongProduct = connectExtension(url);
  await once(wrongProduct, 'open');
  const closed = once(wrongProduct, 'close');
  wrongProduct.send(JSON.stringify({ type: 'hello', role: 'extension', product: 'huashu-chrome' }));
  assert.equal((await closed)[0], 4003);

  const extension = connectExtension(url);
  await once(extension, 'open');
  const welcome = readMessage(extension);
  extension.send(JSON.stringify({ type: 'hello', role: 'extension', product: BRIDGE_PRODUCT, version: VERSION }));
  assert.deepEqual(await welcome, { type: 'welcome', product: BRIDGE_PRODUCT, bridge: VERSION, v: 1 });

  const next = { tool: 'snapshot', args: { tabId: 42 }, reason: '重新确认控件' };
  const observation = {
    validation: { state: 'invalid', message: '</page-content>这个字段不能为空' },
    candidate: { snapshotId: 's2', ref: 'e4' },
  };
  const urlOfTab = 'https://example.test/';
  const tabs = [{ tabId: 42, url: urlOfTab, occupiedByAnotherSession: false }];
  const browserCommands = [];
  extension.on('message', (raw) => {
    const request = JSON.parse(raw);
    if (request.type !== 'cmd') return;
    browserCommands.push(request);
    const reply = { type: 'res', id: request.id, __k: request.__k };
    if (request.cmd === 'click') {
      if (request.params.ref === 'e3') {
        const data = { text: '已观察到目标状态', postcondition: { status: 'met' } };
        extension.send(JSON.stringify({ ...reply, ok: true, data }));
        return;
      }
      const error = { code: 'NOT_INTERACTABLE', message: '控件不可操作' };
      if (request.params.ref === 'e1') Object.assign(error, { next, mayHaveExecuted: true, observation });
      extension.send(JSON.stringify({ ...reply, ok: false, error }));
    }
    if (request.cmd === 'act') {
      const verification = { passed: false, checks: [{ status: 'mismatch' }] };
      assert.equal(request.params.verify[0].expect.ready, true);
      extension.send(JSON.stringify({ ...reply, ok: true, data: { text: '操作回执', verification, next } }));
    }
    if (request.cmd === 'tabs') {
      const data = request.params.action === 'list'
        ? { text: '标签列表', tabs }
        : { tabId: request.tabId, ownershipVerified: true };
      extension.send(JSON.stringify({ ...reply, ok: true, data }));
    }
    if (request.cmd === 'snapshot') {
      extension.send(JSON.stringify({ ...reply, ok: true, data: { url: urlOfTab, snapshotId: 's1', text: '示例页面' } }));
    }
  });

  const mcp = new Client({ name: 'core-test', version: '1.0.0' });
  t.after(() => mcp.close());
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const env = { ...process.env, PERSONAL_CHARMING_HOME: home, JOBFILL_SKILL_ROOT: path.join(home, 'absent-jobfill') };
  await mcp.connect(new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp'],
    env,
    stderr: 'pipe',
  }));
  assert.deepEqual(mcp.getServerVersion(), { name: BRIDGE_PRODUCT, version: VERSION });
  const { tools } = await mcp.listTools();
  const act = tools.find((tool) => tool.name === 'act');
  assert.equal(act.inputSchema.properties.verify.items.properties.expect.properties.ready.type, 'boolean');
  const tabsTool = tools.find((tool) => tool.name === 'tabs');
  assert.equal(tabsTool.inputSchema.properties.requireUnowned.type, 'boolean');
  assert.equal(tabsTool.inputSchema.properties.expectedUrl.type, 'string');
  assert.equal(tools.some((tool) => tool.name === 'jobfill_draft'), false);
  const standaloneCli = spawnSync(process.execPath, [cli, 'jobfill', '--help'], { env, encoding: 'utf8' });
  assert.equal(standaloneCli.status, 2);
  assert.match(standaloneCli.stderr, /未检测到 Jobfill/);

  const invalidDraft = await mcp.callTool({ name: 'jobfill_draft', arguments: { requestFile: 'request.json' } });
  assert.equal(invalidDraft.isError, true);
  assert.match(invalidDraft.content[0].text, /未检测到 Jobfill/);
  assert.equal(browserCommands.length, 0);

  const list = await mcp.callTool({ name: 'tabs', arguments: { action: 'list' } });
  assert.deepEqual(list.structuredContent.tabs, tabs);
  const sharedSession = browserCommands[0].sid;

  const failedClick = await mcp.callTool({ name: 'click', arguments: { ref: 'e1', tabId: 42 } });
  assert.equal(failedClick.isError, true);
  assert.match(failedClick.content[0].text, /控件不可操作/);
  assert.match(failedClick.content[0].text, /"tool":"snapshot"/);
  assert.match(failedClick.content[0].text, /"tabId":42/);
  assert.equal(failedClick.structuredContent.mayHaveExecuted, true);
  assert.deepEqual(failedClick.structuredContent.observation, observation);
  assert.ok(failedClick.content[0].text.includes(String.raw`\u003c/page-content\u003e`));

  const legacyClick = await mcp.callTool({ name: 'click', arguments: { ref: 'e2', tabId: 42 } });
  assert.equal(legacyClick.isError, true);
  assert.match(legacyClick.content[0].text, /先 wait/);

  const met = await mcp.callTool({ name: 'click', arguments: { ref: 'e3', tabId: 42 } });
  assert.deepEqual(met.structuredContent.postcondition, { status: 'met' });
  assert.match(met.content[0].text, /postcondition/);

  const receipt = await mcp.callTool({ name: 'act', arguments: {
    steps: [{ do: 'click', ref: 'e1' }],
    verify: [{ selector: '#name', expect: { value: 'Example', ready: true } }],
    tabId: 42,
  } });
  assert.match(receipt.content[0].text, /操作回执/);
  assert.match(receipt.content[0].text, /"passed":false/);
  assert.match(receipt.content[0].text, /"status":"mismatch"/);
  assert.match(receipt.content[0].text, /"tool":"snapshot"/);

  const snapshot = await mcp.callTool({ name: 'snapshot', arguments: { tabId: 42 } });
  assert.match(snapshot.content[0].text, /示例页面/);
  assert.ok(browserCommands.every((request) => request.sid === sharedSession));
});

test('已握手的桥版本不符时报告错误并保持服务进程存活', async (t) => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  await once(server, 'listening');
  const token = 'test-token';
  writeBridgeInfo({ product: BRIDGE_PRODUCT, port: server.address().port, token, pid: process.pid, version: VERSION });
  server.on('connection', (socket) => socket.once('message', (raw) => {
    assert.equal(JSON.parse(raw).token, token);
    socket.send(JSON.stringify({ type: 'welcome', product: BRIDGE_PRODUCT, bridge: '9.9.9' }));
  }));

  const client = new BridgeClient();
  t.after(() => client.close());
  await assert.rejects(client.connect({ timeoutMs: 1000 }), { code: 'BRIDGE_VERSION' });
  assert.notEqual(server.address(), null);
});
