import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { productRoot } from '../src/launcher.mjs';
import { switchConfig } from '../scripts/switch-config.mjs';
import createTransport from '../src/jobfill-transport.cjs';

const exec = promisify(execFile);
const cli = join(productRoot, 'src', 'cli.js');

test('explicit TOML switch previews, applies one argument and rolls back byte for byte', async t => {
  const base = await testDir(t);
  const oldRoot = join(base, 'prior browser');
  await mkdir(join(oldRoot, 'src'), { recursive: true });
  const oldCli = join(oldRoot, 'src', 'cli.js');
  await writeFile(oldCli, '// isolated fixture');
  const path = join(base, 'fixture.toml');
  const original = [
    '# keep this header',
    '[mcp_servers.personal_charming]',
    'command = "node"',
    'args = [',
    '  ' + JSON.stringify(oldCli) + ', # only this item changes',
    '  "mcp", "--client", "codex",',
    ']',
    '[mcp_servers.other]',
    'command = "node"',
    'args = [' + JSON.stringify(oldCli) + ']',
    ''
  ].join('\r\n');
  const options = { config: path, fromRoot: oldRoot, toRoot: productRoot };
  for (const config of [original, original.replace('"mcp", "--client", "codex"', '"mcp"')]) {
    await writeFile(path, config);
    assert.equal((await switchConfig(options)).applied, false);
    assert.equal(await readFile(path, 'utf8'), config);
    assert.equal((await switchConfig({ ...options, apply: true })).applied, true);
    assert.equal(await readFile(path, 'utf8'), config.replace(JSON.stringify(oldCli), JSON.stringify(cli)));
    await assert.rejects(switchConfig({ ...options, apply: true }), /differs/);
    await switchConfig({ config: path, fromRoot: productRoot, toRoot: oldRoot, apply: true });
    assert.equal(await readFile(path, 'utf8'), config);
  }
  const otherCommand = original.replace('"mcp", "--client", "codex"', '"doctor"');
  await writeFile(path, otherCommand);
  await assert.rejects(switchConfig({ ...options, apply: true }), /Expected an MCP entry/);
  assert.equal(await readFile(path, 'utf8'), otherCommand);
});

async function testDir(t) {
  const directory = await mkdtemp(join(tmpdir(), 'pbs-launcher-test-'));
  t.after(async () => {
    const entries = await readdir(directory);
    for (const name of entries) {
      if (name === 'prior browser') {
        await unlink(join(directory, name, 'src', 'cli.js'));
        await rmdir(join(directory, name, 'src'));
        await rmdir(join(directory, name));
      } else {
        assert.ok(['client.json','extension.key','fixture.toml'].includes(name), 'unexpected test file');
        await unlink(join(directory, name));
      }
    }
    await rmdir(directory);
  });
  return directory;
}

test('detached launcher, private pairing output, authenticated doctor and shutdown', async t => {
  const home = await testDir(t);
  const env = { ...process.env, PBS_HOME: home, PBS_PORT: '0', PBS_NATIVE_CONNECT: 'off' };
  const run = async (...args) => (await exec(process.execPath, [cli, ...args], { env, windowsHide: true })).stdout;
  assert.equal(JSON.parse(await run('doctor')).relay.running, false);
  try {
    const child = spawn(process.execPath, [cli, 'mcp', '--client', 'codex'], { env, windowsHide: true });
    let wire = '', errors = '';
    child.stdout.on('data', chunk => { wire += chunk; });
    child.stderr.on('data', chunk => { errors += chunk; });
    const closed = new Promise((accept, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? accept() : reject(new Error(errors)));
    });
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
    await closed;
    assert.equal(JSON.parse(wire).result.serverInfo.name, 'personal-charming');
    const started = JSON.parse(await run('start'));
    assert.equal(started.running, true);
    assert.equal(started.extensionOnline, false);
    assert.equal(JSON.parse(await run('start')).endpoint, started.endpoint);
    const pair = await run('pair');
    assert.match(pair, /Extension pairing key: [\w-]{43}/);
    assert.equal(JSON.parse(await run('doctor')).relay.endpoint, started.endpoint);
  } finally {
    assert.equal(JSON.parse(await run('stop')).stopped, true);
  }
  assert.equal(JSON.parse(await run('doctor')).relay.running, false);
});

test('PowerShell overlay restores both prior values and absent values', { skip: process.platform !== 'win32' }, async () => {
  const env = { ...process.env, PERSONAL_CHARMING_ROOT: 'prior-root', PBS_OVERLAY_SCRIPT: join(productRoot, 'scripts', 'use-jobfill.ps1') };
  delete env.JOBFILL_BRIDGE_MODULE;
  const command = [
    "$ErrorActionPreference='Stop'",
    '& $env:PBS_OVERLAY_SCRIPT Use | Out-Null',
    '$active=@($env:PERSONAL_CHARMING_ROOT,$env:JOBFILL_BRIDGE_MODULE)',
    '& $env:PBS_OVERLAY_SCRIPT Use | Out-Null',
    '& $env:PBS_OVERLAY_SCRIPT Restore | Out-Null',
    '@{active=$active;root=$env:PERSONAL_CHARMING_ROOT;bridge=$env:JOBFILL_BRIDGE_MODULE} | ConvertTo-Json -Compress'
  ].join('\n');
  const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { env, windowsHide: true });
  const values = JSON.parse(result.stdout);
  assert.deepEqual(values.active, [productRoot, join(productRoot, 'src', 'jobfill-transport.cjs')]);
  assert.equal(values.root, 'prior-root');
  assert.equal(values.bridge, null);
});

test('sync Jobfill transport observes the selected URL, reads blank values and stops ambiguous writes', async () => {
  const calls = [];
  const client = { ws: { readyState: 1 }, sessionId: 'shared', client: 'test', async call(method, params, options) {
    calls.push({ method, params, options });
    if (params.action === 'list') return { tabs: [{ tabId: 12, url: 'https://example.org/form' }] };
    if (method === 'query') return { value: '' };
    if (method === 'fill') throw Object.assign(new Error('Unknown reply'), { code: 'OUTCOME_UNKNOWN' });
    return { ok: true };
  } };
  const transport = createTransport({ client });
  await assert.rejects(transport.tabs({ action: 'select', tabId: 12 }), { code: 'TARGET_CLOSED' });
  await transport.request('tabs', { action: 'list' });
  await transport.tabs({ action: 'select', tabId: 12 });
  assert.equal(calls.at(-1).params.expectedUrl, 'https://example.org/form');
  assert.equal(await transport.readBack({ tabId: 12, field: { selector: '#first' } }), '');
  await assert.rejects(transport.fill({ tabId: 12, fields: [] }), { code: 'SESSION_LOST' });
  assert.equal(calls.filter(call => call.method === 'fill').length, 1);
  transport.close();
  assert.equal(client.ws.readyState, 1);
});
