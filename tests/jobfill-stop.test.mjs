import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { jobfillRoot } from '../src/jobfill.mjs';
import { createHandler } from '../src/tools.mjs';
import fixture from './fixtures/jobfill-delivery-failure.cjs';

const root = jobfillRoot();
const exec = promisify(execFile);
const adapter = fileURLToPath(new URL('./fixtures/jobfill-delivery-failure.cjs',import.meta.url));

test('Jobfill CLI and MCP stop after one uncertain write and leave the next field untouched', {skip: !root}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'pbs-jobfill-stop-'));
  const profile = join(dir,'profile.md'), request = join(dir,'request.json'), log = join(dir,'writes.jsonl');
  t.after(async () => {
    for (const path of [log,request,profile]) await unlink(path).catch(error=>{if(error.code!=='ENOENT')throw error;});
    await rmdir(dir);
  });
  await writeFile(profile,['```json','{"jobfill":1,"basic":{"name":"Alice"}}','```'].join('\n'));
  await writeFile(request, JSON.stringify({url:fixture.url,profilePath:profile,snapshotHint:{tabId:9},
    plannedFields:['first','second'].map(label=>({label,sourceKey:'user.'+label,sourceText:'confirmed '+label,value:label,selector:'#'+label,tagName:'input'}))}));
  for (const [code,message] of [
    ['OUTCOME_UNKNOWN','Relay stopped'], ['OUTCOME_UNKNOWN','No extension reply. Inspect the page before retrying.'],
    ['CLIENT_TIMEOUT','Relay request timed out']
  ]) {
    for (const entry of ['CLI','MCP']) {
      await writeFile(log,'');
      let report;
      if (entry==='CLI') {
        await assert.rejects(exec(process.execPath,[join(root,'tools/jobfill-batch-cli.js'),'--request-file',request],{
          windowsHide:true,env:{...process.env,JOBFILL_BRIDGE_MODULE:adapter,PBS_TEST_LOG:log,PBS_TEST_ERROR:code,PBS_TEST_MESSAGE:message}
        }), error=>{report=JSON.parse(error.stdout);return error.code===1;});
      } else {
        const handle=createHandler(fixture.makeClient(log,code,message));
        await handle({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}});
        const response=await handle({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'jobfill_draft',arguments:{requestFile:request}}});
        assert.equal(response.result.isError,true);
        report=response.result.structuredContent;
      }
      const writes=(await readFile(log,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
      assert.equal(writes.length,1,entry+' '+code);
      assert.equal(writes[0].selector || writes[0].fields?.[0]?.ref, writes[0].selector ? '#first' : 'e1');
      assert.equal(report.stopReason,'SESSION_LOST');
      assert.deepEqual(report.items.map(item=>item.status),['blocked','blocked']);
      assert.match(report.items[0].reason,/先读回/);
    }
  }
});
