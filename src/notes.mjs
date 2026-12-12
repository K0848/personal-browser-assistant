import {readdir,readFile,mkdir,appendFile} from 'node:fs/promises';
import {join} from 'node:path';
import {localHome} from './lib/rpc.js';
async function listDomainFiles(dir) {
  try{return (await readdir(dir)).filter(n=>n.endsWith('.md')).map(n=>n.slice(0,-3));}
  catch(e){if(e.code==='ENOENT')return [];throw e;}
}
async function noteText(dir,name) {
  try{return await readFile(join(dir,name),'utf8');}catch(e){if(e.code==='ENOENT')return '';throw e;}
}
export async function notes({domain,save}) {
  const dir=join(localHome(),'sites');
  const legacy=process.env.PBS_LEGACY_NOTES;
  if(!domain && save===undefined) {
    return {domains:[...new Set([...(await listDomainFiles(dir)),...(legacy?await listDomainFiles(legacy):[])])].sort()};
  }
  if(typeof domain!=='string'||!/^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(domain)||domain.length>253)throw new Error('需要有效的网站域名');
  const file=join(dir,domain.toLowerCase()+'.md');
  if(save!==undefined){await mkdir(dir,{recursive:true,mode:0o700});await appendFile(file,save+'\n',{mode:0o600});}
  const name=domain.toLowerCase()+'.md';
  return {domain,text:[legacy?await noteText(legacy,name):'',await noteText(dir,name)].filter(Boolean).join('\n')};
}
