// Chrome starts one process per sendNativeMessage invocation. stdout is binary protocol only.
'use strict';
const { readFile } = require('node:fs/promises');
const { join, dirname } = require('node:path');
const { endianness } = require('node:os');
const { createHmac } = require('node:crypto');
const littleEndian = endianness() === 'LE';
const hostName = 'com.pbs_independent.connect';

async function readRequest() {
  let data = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    if (data.length + chunk.length > 4100) throw Error();
    data = Buffer.concat([data, chunk]);
    if (data.length < 4) continue;
    const size = littleEndian ? data.readUInt32LE() : data.readUInt32BE();
    if (size < 2 || size > 4096 || data.length > size + 4) throw Error();
    if (data.length === size + 4) return JSON.parse(data.toString('utf8', 4));
  }
  throw Error();
}

async function reply() {
  if (process.env.PBS_NATIVE_CONNECT === 'off') throw Error();
  const origin = process.argv[2];
  const manifest = JSON.parse(await readFile(join(__dirname, hostName + '.json'), 'utf8'));
  if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(origin) ||
      manifest.name !== hostName || manifest.allowed_origins.length !== 1 ||
      manifest.allowed_origins[0] !== origin) throw Error();
  const request = await readRequest();
  if (request?.type !== 'extension-pairing' || request.version !== 1) throw Error();
  const home = dirname(__dirname);
  const token = (await readFile(join(home, 'extension.key'), 'utf8')).trim();
  const { endpoint, clientToken } = JSON.parse(await readFile(join(home, 'client.json'), 'utf8'));
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || typeof endpoint !== 'string' ||
      !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(endpoint) ||
      Number(endpoint.split(':').pop()) > 65535) throw Error();
  const result = { ok: true, token, endpoint };
  // 手动配对码也能发起普通轮询。仅向已在本机登记的扩展发放针对本次换绑的短期证明。
  if (/^[a-f0-9-]{36}$/i.test(request.recoverFor) && /^[\w-]{43}$/.test(clientToken)) {
    let previous;
    try { previous = (await readFile(join(home, 'extension.owner'), 'utf8')).trim(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (previous && previous !== request.recoverFor) {
      const issuedAt = Date.now();
      const proof = createHmac('sha256', clientToken)
        .update(JSON.stringify(['pbs-rebind', previous, request.recoverFor, issuedAt])).digest('base64url');
      result.recovery = { issuedAt, proof };
    }
  }
  return result;
}

if (!process.stdout.isTTY && !process.stdin.isTTY) {
  process.stdout.on('error', () => { process.exitCode = 1; });
  reply().catch(() => ({ ok: false, error: 'PAIRING_UNAVAILABLE' })).then(result => {
    const body = Buffer.from(JSON.stringify(result));
    const header = Buffer.alloc(4);
    if (littleEndian) header.writeUInt32LE(body.length);
    else header.writeUInt32BE(body.length);
    process.stdout.end(Buffer.concat([header, body]));
  });
}
