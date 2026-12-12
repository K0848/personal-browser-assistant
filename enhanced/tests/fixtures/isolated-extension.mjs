import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdtemp, readFile, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 临时用户配置仍能看到 Windows 用户级 Native Messaging 注册。让测试副本只查找独有的主机名。
export async function isolatedExtension({ endpoint, nativeHost = 'com.pbs_independent.test_' + randomUUID().replaceAll('-', '') } = {}) {
  const source = fileURLToPath(new URL('../../extension/', import.meta.url));
  const temp = await realpath(tmpdir());
  const extensionPath = await mkdtemp(path.join(temp, 'pbs-smoke-extension-'));
  const files = new Set();
  async function close() {
    assert.equal(path.dirname(await realpath(extensionPath)), temp);
    const entries = await readdir(extensionPath);
    for (const name of entries) {
      assert.ok(files.has(name));
      const file = path.join(extensionPath, name);
      assert.ok((await lstat(file)).isFile());
      assert.equal(path.dirname(await realpath(file)), extensionPath);
    }
    for (const name of entries) await unlink(path.join(extensionPath, name));
    await rmdir(extensionPath);
  }
  try {
    for (const entry of await readdir(source, { withFileTypes: true })) {
      assert.ok(entry.isFile(), '测试副本需要显式处理新增的扩展子目录');
      files.add(entry.name);
      await copyFile(path.join(source, entry.name), path.join(extensionPath, entry.name));
    }
    const connection = path.join(extensionPath, 'connection.js');
    let content = await readFile(connection, 'utf8');
    function replaceUnique(from, to) {
      assert.equal(content.split(from).length, 2, '扩展连接配置不再唯一');
      content = content.replace(from, to);
    }
    replaceUnique('com.pbs_independent.connect', nativeHost);
    if (endpoint) {
      assert.equal(new URL(endpoint).hostname, '127.0.0.1');
      assert.notEqual(new URL(endpoint).port, '19441');
      replaceUnique('http://127.0.0.1:19441', endpoint);
    }
    await writeFile(connection, content);
    return { extensionPath, close };
  } catch (error) { await close(); throw error; }
}
