import {cp,mkdir,lstat} from 'node:fs/promises';
import {dirname,resolve,relative,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';

const source=fileURLToPath(new URL('../extension/',import.meta.url));
const args=process.argv.slice(2);
if(args.length!==2 || args[0]!=='--output')throw new Error('用法: node scripts/build-extension.mjs --output <新目录>');
const output=resolve(args[1]);
const inside=relative(source,output);
if(!inside||(!isAbsolute(inside)&&!inside.startsWith('..')))throw new Error('输出目录应位于扩展源码目录之外');
await mkdir(dirname(output),{recursive:true});
await mkdir(output); // 已存在即退出，避免覆盖用户资料或其他安装。
await cp(source,output,{recursive:true,filter:async file=>!(await lstat(file)).isSymbolicLink()});
console.log(output);
