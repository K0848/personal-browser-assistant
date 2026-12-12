import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,readdir,unlink,rmdir,realpath,link} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,resolve} from 'node:path';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {startRelay} from '../src/relay.mjs';
const run=promisify(execFile);

test('Windows preview, connected cutover and rollback preserve unrelated Codex settings and Jobfill environment', {skip:process.platform!=='win32'},async()=>{
  const temp=await realpath(tmpdir());
  const dir=await mkdtemp(join(temp,'pbs-route-'));
  const old=join(dir,'old'), jobs=join(dir,'jobfill'), home=join(dir,'home'), config=join(dir,'config.toml');
  const skillDir=join(dir,'sample-skill'), skill=join(skillDir,'SKILL.md'), alias=join(dir,'linked.md');
  const oldSrc=join(old,'src'), jobTools=join(jobs,'tools');
  await mkdir(oldSrc,{recursive:true});await mkdir(jobTools,{recursive:true});
  const previous=join(oldSrc,'cli.js'), jobCli=join(jobTools,'jobfill-batch-cli.js');
  await writeFile(previous,''); await writeFile(jobCli,'');
  const original="sample = true\n[mcp_servers.personal-charming]\ncommand = 'node'\nargs = ['"+previous+"', 'mcp', '--client', 'codex']\n";
  await writeFile(config,original);
  const tick=String.fromCharCode(96), skillOriginal='- PBS 安装目录：'+tick+old+tick+'。PBS CLI 入口为 '+tick+previous+tick+'。';
  await mkdir(skillDir,{recursive:true});await writeFile(skill,skillOriginal);await link(skill,alias);
  const relay=await startRelay({home,port:0,pollMs:5,staleMs:90000});
  try{
    await fetch(relay.endpoint+'/extension/poll',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+relay.extensionKey,'x-pbs-instance':randomUUID()},body:'{}'});
    const script=resolve('scripts/switch-windows.ps1');
    const powershell=`
      $ErrorActionPreference='Stop'
      $oldEnv=$env:JOBFILL_BRIDGE_MODULE
      $preview=& $env:PBS_SWITCH_SCRIPT -Mode Preview -ConfigFile $env:PBS_TEST_CONFIG -JobfillRoot $env:PBS_TEST_JOBS -StateDirectory $env:PBS_HOME -EnvScope Process
      if ($preview.skillFile) {throw 'Unexpected Skill file'}
      & $env:PBS_SWITCH_SCRIPT -Mode Use -ConfigFile $env:PBS_TEST_CONFIG -JobfillRoot $env:PBS_TEST_JOBS -SkillFile $env:PBS_TEST_SKILL -StateDirectory $env:PBS_HOME -EnvScope Process | Out-Null
      if ($env:JOBFILL_SKILL_ROOT -ne $env:PBS_TEST_JOBS) {throw 'Jobfill root mismatch'}
      if (!(Test-Path -LiteralPath $env:JOBFILL_BRIDGE_MODULE)) {throw 'Missing transport'}
      if (!([IO.File]::ReadAllText($env:PBS_TEST_ALIAS).Contains($env:PERSONAL_CHARMING_ROOT))) {throw 'Linked Skill did not switch'}
      [IO.File]::AppendAllText($env:PBS_TEST_ALIAS,[Environment]::NewLine+'later edit')
      $newConfig=[IO.File]::ReadAllText($env:PBS_TEST_CONFIG)
      $alternate=$newConfig.Replace($env:PERSONAL_CHARMING_ROOT,'Z:/unrelated-user-choice')
      [IO.File]::WriteAllText($env:PBS_TEST_CONFIG,$alternate)
      $refused=$false
      try {& $env:PBS_SWITCH_SCRIPT -Mode Restore -StateDirectory $env:PBS_HOME -EnvScope Process | Out-Null} catch {$refused=$true}
      if (!$refused -or !([IO.File]::ReadAllText($env:PBS_TEST_ALIAS).Contains($env:PERSONAL_CHARMING_ROOT))) {throw 'Restore accepted configuration drift'}
      [IO.File]::WriteAllText($env:PBS_TEST_CONFIG,$newConfig)
      & $env:PBS_SWITCH_SCRIPT -Mode Restore -StateDirectory $env:PBS_HOME -EnvScope Process | Out-Null
      if ($env:JOBFILL_BRIDGE_MODULE -ne $oldEnv) {throw 'Environment rollback mismatch'}
    `;
    await run('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(powershell,'utf16le').toString('base64')],{windowsHide:true,timeout:25000,env:{...process.env,PBS_NATIVE_CONNECT:'off',PBS_HOME:home,PBS_SWITCH_SCRIPT:script,PBS_TEST_CONFIG:config,PBS_TEST_JOBS:jobs,PBS_TEST_SKILL:skill,PBS_TEST_ALIAS:alias}});
    assert.equal(await readFile(config,'utf8'),original);
    assert.equal(await readFile(alias,'utf8'),skillOriginal+'\r\nlater edit');
  }finally{
    await relay.close();
    assert.equal(dirname(await realpath(dir)),temp);
    const files=await readdir(home);
    assert.ok(files.every(f=>['client.json','extension.key','extension.owner','switch-Process.json'].includes(f)));
    for(const f of files)await unlink(join(home,f));
    for(const f of [previous,jobCli,config,alias,skill])await unlink(f);
    for(const d of [oldSrc,jobTools,old,jobs,skillDir,home,dir])await rmdir(d);
  }
});
