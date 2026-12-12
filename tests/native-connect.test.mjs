import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir, endianness } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareNativeConnection, unpackedExtensionId } from '../src/native-connect.mjs';

const extension = fileURLToPath(new URL('../extension', import.meta.url));
const readSize = endianness() === 'LE' ? 'readUInt32LE' : 'readUInt32BE';
const writeSize = endianness() === 'LE' ? 'writeUInt32LE' : 'writeUInt32BE';
const request = Buffer.from(JSON.stringify({ type: 'extension-pairing', version: 1 }));
function framed(data) {
  const header = Buffer.alloc(4);
  header[writeSize](data.length);
  return Buffer.concat([header, data]);
}

async function message(wrapper, origin, frame) {
  const windows = process.platform === 'win32';
  const child = windows
    ? spawn(process.env.ComSpec, ['/d', '/s', '/c', '""' + wrapper + '" "' + origin + '""'],
      { windowsVerbatimArguments: true, windowsHide: true })
    : spawn(wrapper, [origin]);
  const stdout = [], stderr = [];
  child.stdout.on('data', part => stdout.push(part));
  child.stderr.on('data', part => stderr.push(part));
  child.stdin.on('error', error => { if (error.code !== 'EPIPE' && error.code !== 'EOF') throw error; });
  const exit = new Promise((accept, reject) => {
    child.once('error', reject);
    child.once('close', accept);
  });
  child.stdin.end(frame);
  assert.equal(await exit, 0);
  assert.equal(Buffer.concat(stderr).length, 0);
  const output = Buffer.concat(stdout);
  assert.equal(output[readSize](), output.length - 4);
  return JSON.parse(output.toString('utf8', 4));
}

test('unpacked extension id matches a sample Windows path, including drive normalization', () => {
  assert.equal(unpackedExtensionId('c:/example/pbs/extension', 'win32'), 'iimaaeigeonficgeaclclhlhnaiinjjg');
});

test('concurrent preparation, local stdio handoff, malformed messages and extension relocation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'pbs 测试 '));
  const native = join(home, 'native-messaging');
  const moved = join(home, '解压后的扩展');
  t.after(async () => {
    for (const entry of await readdir(native, { withFileTypes: true })) {
      const path = join(native, entry.name);
      if (entry.isSymbolicLink()) await rmdir(path);
      else { assert.ok(entry.isFile()); await unlink(path); }
    }
    await rmdir(native);
    await unlink(join(moved, 'manifest.json'));
    await rmdir(moved);
    await unlink(join(home, 'client.json'));
    await unlink(join(home, 'extension.key'));
    await rmdir(home);
  });
  const token = randomBytes(32).toString('base64url');
  const client = { endpoint: 'http://127.0.0.1:29384', clientToken: randomBytes(32).toString('base64url') };
  const config = join(home, 'client.json');
  await writeFile(config, JSON.stringify(client));
  await writeFile(join(home, 'extension.key'), token + '\n');
  await mkdir(moved);
  await writeFile(join(moved, 'manifest.json'), '{}');
  const opts = { home, extensionDir: extension };
  const [first, concurrent] = await Promise.all([prepareNativeConnection(opts), prepareNativeConnection(opts)]);
  assert.deepEqual(concurrent, first);
  const manifest = JSON.parse(await readFile(first.manifestPath, 'utf8'));
  const [origin] = manifest.allowed_origins;
  assert.equal(origin, 'chrome-extension://' + first.extensionId + '/');
  assert.equal(manifest.allowed_origins.length, 1);
  const call = (origin, packet = framed(request)) => message(manifest.path, origin, packet);
  const success = await call(origin);
  assert.deepEqual(Object.keys(success).sort(), ['endpoint', 'ok', 'token']);
  assert.ok(success.ok && success.token === token && success.endpoint === client.endpoint);
  const refused = { ok: false, error: 'PAIRING_UNAVAILABLE' };
  assert.deepEqual(await call('https://example.com/'), refused);
  assert.deepEqual(await call(origin, framed(Buffer.from('null'))), refused);
  assert.deepEqual(await call(origin, framed(Buffer.from('{"type":"client-token","version":1}'))), refused);
  assert.deepEqual(await call(origin, Buffer.from([255,255,255,255])), refused);
  await writeFile(config, JSON.stringify({ ...client, endpoint: 'https://example.com' }));
  assert.deepEqual(await call(origin), refused);
  await writeFile(config, JSON.stringify(client));
  const relocated = await prepareNativeConnection({ home, extensionDir: moved });
  assert.notEqual(relocated.extensionId, first.extensionId);
  assert.deepEqual(await call(origin), refused);
  assert.ok((await call('chrome-extension://' + relocated.extensionId + '/')).ok);
  await writeFile(first.manifestPath, '{"name":"someone.else"}');
  await assert.rejects(prepareNativeConnection(opts), /Another native host/);
  assert.equal(await readFile(first.manifestPath, 'utf8'), '{"name":"someone.else"}');
});
