import { readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';

const equalPath = (a, b) => process.platform === 'win32'
  ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

function readString(text, at) {
  const quote = text[at];
  if (quote !== '"' && quote !== "'") throw new Error('Expected a TOML string in args');
  let end = at + 1;
  for (; end < text.length && text[end] !== quote; end++) {
    if (text[end] === '\n' || text[end] === '\r') throw new Error('Unsupported multiline string in args');
    if (quote === '"' && text[end] === '\\') end++;
  }
  if (end >= text.length) throw new Error('Unclosed TOML string');
  const literal = text.slice(at, end + 1);
  return { value: quote === '"' ? JSON.parse(literal) : literal.slice(1, -1), at, end: end + 1, quote };
}

function findEntry(text, server) {
  if (server === undefined) {
    const candidates = [];
    for (const name of ['personal-charming', 'personal_charming']) {
      try { candidates.push({ ...findEntry(text, name), server: name }); }
      catch (error) { if (!error.message.startsWith('Expected exactly one MCP table')) throw error; }
    }
    if (candidates.length !== 1) throw new Error('Specify --server to identify the intended MCP table');
    return candidates[0];
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(server)) throw new Error('Specify a literal MCP server name');
  // 跳过完整的多行字符串，其中可能含有看似 TOML 表头的说明示例。
  const headings = [];
  let multi = null;
  for (const line of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const row = line[0];
    if (!multi) {
      const head = row.match(/^\uFEFF?\s*\[([^\]\n]+)\]\s*(?:#[^\n]*)?$/);
      if (head) headings.push({ name: head[1].trim(), at: line.index, body: line.index + row.length });
    }
    for (let i = 0; i < row.length; i++) {
      if (multi) {
        if (row.startsWith(multi, i)) { i += 2; multi = null; }
        else if (multi[0] === '"' && row[i] === '\\') i++;
      } else if (row[i] === '#') break;
      else if (row[i] === '"' || row[i] === "'") {
        const q = row[i];
        if (row.startsWith(q.repeat(3), i)) { multi = q.repeat(3); i += 2; continue; }
        while (++i < row.length && row[i] !== q) if (q === '"' && row[i] === '\\') i++;
      }
    }
  }
  const names = ['mcp_servers.' + server, 'mcp_servers."' + server + '"', "mcp_servers.'" + server + "'"];
  const matches = headings.filter(h => names.includes(h.name));
  if (matches.length !== 1) throw new Error('Expected exactly one MCP table for ' + server);
  const section = matches[0], end = headings[headings.indexOf(section) + 1]?.at ?? text.length;
  const body = text.slice(section.body, end);
  if (body.includes('"""') || body.includes("'''") || /^\s*\[\[/m.test(body))
    throw new Error('MCP table contains an unsupported nested or multiline declaration');
  const declarations = [...body.matchAll(/^[ \t]*args[ \t]*=[ \t]*\[/gm)];
  if (declarations.length !== 1) throw new Error('Expected exactly one args array');
  const commands = [...body.matchAll(/^[ \t]*command[ \t]*=[ \t]*/gm)];
  if (commands.length !== 1) throw new Error('Expected exactly one node command');
  const command = readString(body, commands[0].index + commands[0][0].length).value;
  if (!/(^|[\\/])node(?:\.exe)?$/i.test(command)) throw new Error('MCP command must be Node');
  let at = section.body + declarations[0].index + declarations[0][0].length;
  const tokens = [];
  function skip() {
    while (at < end) {
      if (/\s/.test(text[at])) { at++; continue; }
      if (text[at] !== '#') break;
      while (at < end && text[at] !== '\n') at++;
    }
  }
  while (at < end) {
    skip();
    if (text[at] === ']') break;
    const token = readString(text, at);
    tokens.push(token);
    at = token.end;
    skip();
    if (text[at] === ']') break;
    if (text[at++] !== ',') throw new Error('Invalid args array');
  }
  const supportedArgs = tokens.length === 2 ||
    (tokens.length === 4 && tokens[2].value === '--client' && tokens[3].value === 'codex');
  if (text[at] !== ']' || !supportedArgs || tokens[1].value !== 'mcp')
    throw new Error('Expected an MCP entry with optional --client codex');
  return { command, first: tokens[0], server };
}

export async function inspectCodex(config, server) {
  const path = await realpath(config);
  const found = findEntry(await readFile(path, 'utf8'), server);
  return { config: path, server: found.server, command: found.command, entry: found.first.value };
}

export async function switchConfig({ config, server, fromRoot, toRoot, apply = false }) {
  if (!config || !fromRoot || !toRoot) throw new Error('Specify --config, --from-root and --to-root');
  const path = await realpath(config);
  const original = await readFile(path, 'utf8');
  const found = findEntry(original, server), first = found.first;
  server = found.server;
  if (!equalPath(first.value, join(fromRoot, 'src', 'cli.js'))) throw new Error('MCP entry differs from the expected source root');
  let next = resolve(toRoot, 'src', 'cli.js');
  if (!(await stat(next)).isFile()) throw new Error('Destination CLI is missing');
  if (first.value.includes('/') && !first.value.includes('\\')) next = next.replaceAll('\\', '/');
  if (first.quote === "'" && next.includes("'")) throw new Error('Destination cannot be represented by the existing TOML quoting');
  const quoted = first.quote === '"' ? JSON.stringify(next) : "'" + next + "'";
  const result = { config: path, server, before: first.value, after: next, applied: false };
  if (apply && first.value !== next) {
    const temp = join(dirname(path), '.' + basename(path) + '.' + randomUUID() + '.tmp');
    const mode = (await stat(path)).mode & 0o777;
    const revised = original.slice(0, first.at) + quoted + original.slice(first.end);
    await writeFile(temp, revised, { flag: 'wx', mode });
    try {
      if (await readFile(path, 'utf8') !== original) throw new Error('Configuration changed during inspection');
      await rename(temp, path);
    } catch (error) {
      await unlink(temp);
      throw error;
    }
    if ((await inspectCodex(path, server)).entry !== next) throw new Error('Switch readback failed');
    result.applied = true;
  }
  return result;
}
