import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { localHome } from './lib/rpc.js';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
export const hostName = 'com.pbs_independent.connect';
const description = 'PBS Independent local extension connection';

// Chromium GenerateIdForPath hashes the native FilePath bytes, uppercasing only the Windows drive letter.
export function unpackedExtensionId(directory, platform = process.platform) {
  const path = platform === 'win32'
    ? win32.normalize(directory).replace(/^[a-z]:/, drive => drive.toUpperCase()) : directory;
  const hex = createHash('sha256').update(path, platform === 'win32' ? 'utf16le' : 'utf8')
    .digest('hex').slice(0, 32);
  return hex.replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
}

async function readExisting(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function publish(path, content, mode = 0o600) {
  if (await readExisting(path) === content) return;
  const temp = path + '.' + randomUUID() + '.tmp';
  await writeFile(temp, content, { flag: 'wx', mode });
  try { await rename(temp, path); }
  catch (error) {
    await unlink(temp);
    // Concurrent launches may already have installed the identical file (Windows sharing modes).
    if (await readExisting(path) !== content) throw error;
  }
}

async function launcher(directory, helper) {
  if (process.platform !== 'win32') {
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    return '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(helper) + ' "$@"\n';
  }
  // Chrome runs non-EXE hosts via cmd /c. Refuse paths that cmd could reinterpret before our script starts.
  if (/[&|<>^%!"()\r\n]/.test(directory)) throw new Error('Native host directory contains cmd metacharacters');
  let node = process.execPath.replaceAll('%', '%%');
  if (/[^\x20-\x7e]/.test(node)) {
    // Batch files use the ambient OEM code page. An ASCII junction keeps Unicode Node installs lossless.
    const target = dirname(process.execPath);
    const name = 'node-' + createHash('sha256').update(target).digest('hex').slice(0, 16);
    const alias = join(directory, name);
    try { await symlink(target, alias, 'junction'); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if ((await realpath(alias)).toLowerCase() !== (await realpath(target)).toLowerCase())
      throw new Error('Native runtime path is occupied');
    node = '%~dp0' + name + '\\node.exe';
  }
  return '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"' + node + '" "%~dp0native-host.cjs" "%~1"\r\n';
}

export async function prepareNativeConnection({ home = localHome(), extensionDir = join(root, 'extension') } = {}) {
  const extension = JSON.parse(await readFile(join(extensionDir, 'manifest.json'), 'utf8'));
  // A public manifest key overrides unpacked path-based identity in Chrome.
  if (extension.key) throw new Error('Automatic registration requires the path-identified unpacked PBS extension');
  const extensionId = unpackedExtensionId(await realpath(resolve(extensionDir)));
  const directory = join(resolve(home), 'native-messaging');
  const wrapper = join(directory, process.platform === 'win32' ? 'native-host.cmd' : 'native-host.sh');
  const manifestPath = join(directory, hostName + '.json');
  const manifest = { name: hostName, description, type: 'stdio', path: wrapper,
    allowed_origins: ['chrome-extension://' + extensionId + '/'] };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const prior = await readExisting(manifestPath);
  if (prior !== undefined) {
    const previous = JSON.parse(prior);
    if (previous.name !== hostName || previous.description !== description || previous.path !== wrapper)
      throw new Error('Another native host manifest occupies the PBS registration path');
  }
  const helper = join(directory, 'native-host.cjs');
  const command = await launcher(directory, helper);
  await publish(helper, await readFile(join(root, 'scripts', 'native-host.cjs'), 'utf8'));
  await publish(wrapper, command, 0o700);
  await publish(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return { hostName, manifestPath, extensionId };
}

export async function ensureNativeConnection(options = {}) {
  if (process.env.PBS_NATIVE_CONNECT === 'off' || process.platform !== 'win32') return { status: 'manual' };
  const connection = await prepareNativeConnection(options);
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await exec(powershell, ['-NoProfile', '-NonInteractive', '-File',
    join(root, 'scripts', 'register-native.ps1'), '-ManifestPath', connection.manifestPath], { windowsHide: true });
  return { status: 'ready', ...connection };
}
