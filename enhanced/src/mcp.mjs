import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { BridgeClient } from './lib/rpc.js';
import { createHandler } from './tools.mjs';

const client = new BridgeClient({ client: process.env.PBS_CLIENT || 'mcp', label: 'MCP', sessionId: randomUUID() });
const handle = createHandler(client);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  // 顺序处理来自同一客户端的命令，避免写入先于选页完成。
  for await (const line of input) {
    if (!line.trim()) continue;
    let response;
    try {
      const request = JSON.parse(line);
      response = await handle(request);
    } catch (error) {
      response = { jsonrpc: '2.0', id: null, error: {
        code: error instanceof SyntaxError ? -32700 : -32603,
        message: error instanceof SyntaxError ? 'Invalid JSON' : 'Internal error',
      } };
    }
    if (response && !process.stdout.write(JSON.stringify(response) + '\n')) await once(process.stdout, 'drain');
  }
} finally {
  await client.close();
}
