import {open, readFile, realpath, stat} from "node:fs/promises";
import {createHash} from "node:crypto";
import {spawn} from "node:child_process";
import {isAbsolute, join, resolve} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

const tick = String.fromCharCode(96);
const prefix = "- PBS 安装目录：";
const makeLine = (root, cli) => prefix + tick + root + tick + "。PBS CLI 入口为 " + tick + cli + tick + "。";
const pattern = /^- PBS 安装目录：\x60([^\x60\r\n]+)\x60。PBS CLI 入口为 \x60([^\x60\r\n]+)\x60。$/;
const equalPath = (a,b) => process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
function installationLine(bytes, optional) {
  // 只返回明确配置行，报错不回显 Skill 里的其他内容。
  const source = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
  const candidates = [...source.matchAll(/^[^\r\n]*$/gm)].filter(hit => /^- PBS 安装目录/.test(hit[0].replace(/^\uFEFF/,"")));
  if (!candidates.length && optional) return null;
  if (candidates.length !== 1) throw new Error("Expected one supported PBS installation line in the Skill");
  const hit = candidates[0];
  const text = hit[0].replace(/^\uFEFF/,"");
  const match = pattern.exec(text);
  if (!match) throw new Error("Skill installation line format changed; review the routing before switching");
  return {text, root:match[1], cli:match[2], offset:Buffer.byteLength(source.slice(0,hit.index + hit[0].length - text.length))};
}
function identity(info) { return info.dev + ":" + info.ino; }
export async function previewSkill(file, fromRoot, toRoot, optional = false) {
  const path = await realpath(file);
  const handle = await open(path,"r");
  try {
    const info = await handle.stat({bigint:true});
    const row = installationLine(await handle.readFile(),optional);
    if (!row) return null;
    if (!equalPath(row.root,fromRoot) || !equalPath(row.cli,join(fromRoot,"src","cli.js"))) throw new Error("Skill routing differs from the expected source installation");
    if (![row.root,row.cli].every(isAbsolute)) throw new Error("Skill routing must use absolute paths");
    if (!(await stat(join(toRoot,"src","cli.js"))).isFile()) throw new Error("Destination CLI is missing");
    let root = resolve(toRoot), cli = join(root,"src","cli.js");
    if (!row.root.includes("\\") && row.root.includes("/")) root = root.replaceAll("\\","/");
    if (!row.cli.includes("\\") && row.cli.includes("/")) cli = cli.replaceAll("\\","/");
    if ([root,cli].some(value => /[\r\n\x60]/.test(value))) throw new Error("Destination cannot be represented in the Skill installation line");
    return {file:path,identity:identity(info),before:row.text,after:makeLine(root,cli)};
  } finally { await handle.close(); }
}
async function exclusiveWindowsPatch(file, original, offset, remove, replacement) {
  // 在解析和取得 Windows 独占文件句柄之间，编辑器可能已保存。摘要不一致就拒绝旧补丁。
  const payload = {file, digest:createHash("sha256").update(original).digest("hex"),offset,remove,
    insert:replacement.toString("base64")};
  const helper = fileURLToPath(new URL("./write-linked-route.ps1",import.meta.url));
  await new Promise((accept,reject) => {
    const child = spawn("powershell.exe",["-NoProfile","-NonInteractive","-File",helper],{windowsHide:true,stdio:["pipe","ignore","pipe"]});
    let message = "";
    child.stderr.on("data",data => { message += data.toString(); });
    child.on("error",reject);
    child.on("close",code => code === 0 ? accept() : reject(new Error(message.trim() || "Exclusive Skill update failed")));
    child.stdin.on("error",reject);
    child.stdin.end(Buffer.from(JSON.stringify(payload)).toString("base64"));
  });
}
export async function changeSkill(record, mode) {
  if (!["check-use","use","check-restore","restore"].includes(mode)) throw new Error("Unknown Skill switch mode");
  const restore = mode.endsWith("restore");
  const source = restore ? record.after : record.before, target = restore ? record.before : record.after;
  if (!pattern.test(source) || !pattern.test(target)) throw new Error("Invalid Skill switch record");
  if (await realpath(record.file) !== record.file) throw new Error("Skill path changed since preview");
  const checkOnly = mode.startsWith("check-");
  const handle = await open(record.file,checkOnly || process.platform === "win32" ? "r" : "r+");
  let original, row;
  try {
    if (identity(await handle.stat({bigint:true})) !== record.identity) throw new Error("Skill file identity changed; review its hard links before restoring");
    original = await handle.readFile();
    row = installationLine(original,false);
    if (restore && row.text === target) return {changed:false};
    if (row.text !== source) throw new Error("A newer Skill routing line exists; no change was made");
    if (checkOnly) return {changed:false};
    if (process.platform !== "win32") {
      const revised = Buffer.concat([original.subarray(0,row.offset),Buffer.from(target),original.subarray(row.offset + Buffer.byteLength(source))]);
      if (!(await readFile(record.file)).equals(original)) throw new Error("Skill changed while preparing the patch");
      const write = async bytes => {
        let offset = row.offset;
        while (offset < bytes.length) {
          const {bytesWritten} = await handle.write(bytes,offset,bytes.length-offset,offset);
          if (!bytesWritten) throw new Error("Short Skill write");
          offset += bytesWritten;
        }
        await handle.truncate(bytes.length);
        await handle.sync();
      };
      try { await write(revised); } catch (error) { await write(original); throw error; }
    }
  } finally { await handle.close(); }
  if (process.platform === "win32") await exclusiveWindowsPatch(record.file,original,row.offset,Buffer.byteLength(source),Buffer.from(target));
  if (identity(await stat(record.file,{bigint:true})) !== record.identity || installationLine(await readFile(record.file),false).text !== target) throw new Error("Skill routing readback failed");
  return {changed:true};
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode,file,from,to,optional] = process.argv.slice(2);
  try {
    let result;
    if (mode === "preview") result = await previewSkill(file,from,to,optional === "--optional");
    else result = await changeSkill(JSON.parse((await readFile(file,"utf8")).replace(/^\uFEFF/,"")).skill,mode);
    process.stdout.write(JSON.stringify(result).replace(/[^\x00-\x7f]/g,c => "\\u" + c.charCodeAt(0).toString(16).padStart(4,"0")) + "\n");
  } catch (error) { process.stderr.write(error.message + "\n"); process.exitCode=1; }
}
