#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { doctor, ensureRelay, productRoot, startBrowserAssistant, stopRelay, transportPath } from './launcher.mjs';
import { localHome } from './lib/rpc.js';
import { inspectCodex, switchConfig } from '../scripts/switch-config.mjs';

const [command, ...args] = process.argv.slice(2);
const print = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
const str = { type: 'string' };
const options = definitions => parseArgs({ args, options: definitions, strict: true }).values;

try {
  switch (command) {
    case 'extension':
      options({});
      console.log(join(productRoot,'extension'));
      break;
    case 'call': {
      const [name,raw='{}',...rest]=args;
      if(!name || rest.length)throw new Error('用法: node src/cli.js call <tool> <JSON>');
      const params=JSON.parse(raw);
      const {BridgeClient}=await import('./lib/rpc.js');
      const {createHandler}=await import('./tools.mjs');
      await startBrowserAssistant();
      const client=new BridgeClient({client:'cli',label:'CLI'});
      try {
        const handle=createHandler(client);
        await handle({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}});
        const reply=await handle({jsonrpc:'2.0',id:2,method:'tools/call',params:{name,arguments:params}});
        print(reply.error || reply.result?.structuredContent || reply.result);
        if(reply.error||reply.result?.isError)process.exitCode=1;
      }finally{await client.close();}
      break;
    }
    case 'mcp': {
      const values = options({ client: str });
      if (values.client) process.env.PBS_CLIENT = values.client;
      await startBrowserAssistant();
      await import('./mcp.mjs');
      break;
    }
    case 'start':
      options({});
      print(await startBrowserAssistant());
      break;
    case 'stop':
      options({});
      print(await stopRelay());
      break;
    case 'pair': {
      options({});
      const { endpoint } = await ensureRelay();
      const key = (await readFile(join(localHome(), 'extension.key'), 'utf8')).trim();
      process.stdout.write('Relay: ' + endpoint + '\nExtension pairing key: ' + key + '\n');
      break;
    }
    case 'doctor': {
      const values = options({ config: str, server: str });
      const result = await doctor();
      if (values.config) result.codex = await inspectCodex(values.config, values.server);
      print(result);
      break;
    }
    case 'switch': {
      const values = options({ config: str, server: str, 'from-root': str, 'to-root': str, apply: { type: 'boolean' } });
      print(await switchConfig({ config: values.config, server: values.server,
        fromRoot: values['from-root'], toRoot: values['to-root'] ?? productRoot, apply: values.apply }));
      break;
    }
    case 'jobfill': {
      const values = options({ 'request-file': str });
      if (!values['request-file']) throw new Error('Specify --request-file <JSON file>');
      process.env.PERSONAL_CHARMING_ROOT = productRoot;
      process.env.JOBFILL_BRIDGE_MODULE = transportPath;
      const { runJobfill } = await import('./jobfill.mjs');
      await startBrowserAssistant();
      const result = await runJobfill(values['request-file']);
      print(result);
      if (result?.stopReason) process.exitCode = 1;
      break;
    }
    case 'help':
    case '--help':
    case undefined:
      process.stdout.write([
        'node src/cli.js mcp --client codex',
        'node src/cli.js doctor [--config <TOML>] [--server <MCP name>]',
        'node src/cli.js start | stop | pair',
        'node src/cli.js extension | call <tool> <JSON>',
        'node src/cli.js switch --config <TOML> --from-root <current> [--to-root <destination>] [--server <MCP name>] [--apply]',
        'node src/cli.js jobfill --request-file <JSON>',
        ''
      ].join('\n'));
      break;
    default: throw new Error('Unknown command. Run node src/cli.js help');
  }
} catch (error) {
  process.stderr.write((error.code ? error.code + ': ' : '') + error.message + '\n');
  process.exitCode = 1;
}
