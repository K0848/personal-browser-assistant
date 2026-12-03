#!/usr/bin/env node
// personal-charming CLI
//   mcp      给 agent 用的 MCP server（stdio）。agent 配置里填的就是这条。
//   bridge   桥 daemon。正常不用手动跑，mcp 会自己拉起。
//   doctor   诊断：这类产品的头号支持成本就是「连不上」，把排查做成一条命令。
//   extension  打印扩展路径和加载步骤
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, HOME, AUDIT_FILE } from './lib/paths.js';
import { JOBFILL_NOT_INSTALLED, resolveJobfill } from './lib/jobfill.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1]?.startsWith('--') ? true : argv[i + 1]) : d; };
const has = (k) => argv.includes(k);

switch (cmd) {
  case 'mcp': {
    const { startMcpServer } = await import('./mcp-server.js');
    // stdio 是 MCP 的传输通道，任何 console.log 都会污染协议流。全部日志走 stderr。
    await startMcpServer({ client: flag('--client', 'unknown') });
    break;
  }

  case 'bridge': {
    const { startBridge } = await import('./bridge.js');
    startBridge({ port: Number(flag('--port', DEFAULT_PORT)), foreground: has('--foreground') });
    break;
  }

  // 手动发一条命令，开发和排错时不用绕道 agent
  //   personal-charming call snapshot
  //   personal-charming call tabs '{"action":"new","url":"https://example.com"}'
  case 'call': {
    // learnings 是纯本地读写，不需要桥和浏览器
    if (argv[1] === 'learnings') {
      const { getLearnings, saveLearnings } = await import('./lib/learnings.js');
      const p = argv[2] ? JSON.parse(argv[2]) : {};
      console.log(p.save != null ? saveLearnings(p.domain, p.save) : getLearnings(p.domain));
      break;
    }
    const { BridgeClient } = await import('./lib/rpc.js');
    const c = new BridgeClient({ client: 'cli' });
    await c.connect();
    const params = argv[2] ? JSON.parse(argv[2]) : {};
    if (argv[1] === 'upload' && params.path) {
      const buf = fs.readFileSync(params.path);
      const ext = path.extname(params.path).toLowerCase();
      params.type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[ext] || 'application/octet-stream';
      params.name = path.basename(params.path);
      params.base64 = buf.toString('base64');
      delete params.path;
    }
    try {
      const data = await c.call(argv[1], params, { tabId: params.tabId });
      // download 走浏览器原生下载，文件先落在 Chrome 的下载目录，再挪到 savePath。
      // 不做这一步，CLI 路径的 savePath 会被静默忽略——工具报成功，文件却不在承诺的位置。
      if (data?.path && params.savePath) {
        fs.mkdirSync(path.dirname(params.savePath), { recursive: true });
        fs.renameSync(data.path, params.savePath);
        console.log(`${Math.round((data.bytes || 0) / 1024)}KB → ${params.savePath}`);
        process.exit(0);
      }
      if (data?.base64) {
        const out = params.savePath || path.join(process.cwd(), `download-${Date.now()}`);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, Buffer.from(data.base64, 'base64'));
        console.log(`${Math.round(data.bytes / 1024)}KB ${data.ct} → ${out}`);
        process.exit(0);
      }
      // 截图不往终端里倒 base64——落盘并报路径
      if (data?.dataUrl) {
        const out = params.savePath || path.join(process.cwd(), `screenshot-${Date.now()}.png`);
        fs.writeFileSync(out, Buffer.from(data.dataUrl.split(',')[1], 'base64'));
        console.log(out);
        process.exit(0);
      }
      // stdout 是异步的：console.log 一个大字符串后立刻 process.exit，没写完的部分会被
      // 静默丢弃。167KB 的接口响应就是这样被截成 61KB 的，而且 JSON 只是"看起来"损坏，
      // 不会有任何报错。必须等写入回调再退。
      const hasDetails = data.verification || data.next || Array.isArray(data.tabs);
      const text = hasDetails ? JSON.stringify(data, null, 2)
        : typeof data === 'string' ? data : data.text ?? JSON.stringify(data, null, 2);
      process.stdout.write(text + '\n', () => process.exit(0));
      break;
    } catch (e) {
      console.error(`[${e.code || 'INTERNAL'}] ${e.message}`);
      if (e.next) {
        const { next, observation, mayHaveExecuted, postcondition } = e;
        console.error(JSON.stringify({ next, observation, mayHaveExecuted, postcondition }));
      }
      process.exit(1);
    }
  }

  case 'jobfill': {
    const jobfill = resolveJobfill();
    if (!jobfill) {
      console.error(JOBFILL_NOT_INSTALLED);
      process.exitCode = 2;
      break;
    }
    const child = spawn(process.execPath, [jobfill.entry, ...argv.slice(1)], {
      stdio: 'inherit', windowsHide: true, env: { ...process.env, PERSONAL_CHARMING_ROOT: ROOT },
    });
    child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
    child.on('exit', (code) => { process.exitCode = code ?? 1; });
    break;
  }
  case 'doctor': {
    const { BridgeClient } = await import('./lib/rpc.js');
    const client = new BridgeClient({ client: 'doctor' });
    try {
      await client.connect();
      console.log('桥接已连接。Chrome 扩展' + (client.extensionOnline ? '已连接。' : '尚未连接。'));
      if (client.versionMismatch) console.error('扩展和服务版本不同，请在扩展管理页重新加载。');
      if (!client.extensionOnline || client.versionMismatch) process.exitCode = 1;
    } finally {
      client.close();
    }
    break;
  }
  case 'extension':
    console.log('请在 chrome://extensions 开启开发者模式，加载已解压的扩展程序：');
    console.log(path.join(ROOT, 'extension'));
    break;
  case 'audit': {
    const n = Number(flag('-n', 30));
    const lines = fs.existsSync(AUDIT_FILE) ? fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n').slice(-n) : [];
    if (!lines.length) console.log('还没有审计记录。');
    for (const l of lines) {
      const e = JSON.parse(l);
      console.log(`${e.t.slice(11, 19)}  ${(e.ev + '        ').slice(0, 8)} ${e.cmd || ''} ${e.ok === false ? '✗ ' + (e.error || '') : ''}`);
    }
    break;
  }

  default:
    if (cmd && !['--help', '-h', 'help'].includes(cmd)) process.exitCode = 2;
    console.log(`Personal Browser Assistant · 个人浏览器助手

  node src/cli.js extension       查看 Chrome 扩展目录
  node src/cli.js doctor          连接独立桥，检查扩展状态
  node src/cli.js mcp             给 MCP 宿主通过 stdio 调用
  node src/cli.js call 工具 [JSON]   直接调用浏览器工具
  node src/cli.js jobfill --help  查看可选 Jobfill 模块的帮助
  node src/cli.js bridge --foreground   在前台启动桥
  node src/cli.js audit -n 30    查看最近的本地操作记录

运行数据目录 ${HOME}`);
}
