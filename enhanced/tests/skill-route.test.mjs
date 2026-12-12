import test from "node:test";
import assert from "node:assert/strict";
import {link,mkdir,mkdtemp,readFile,realpath,rmdir,stat,unlink,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {previewSkill,changeSkill} from "../scripts/skill-route.mjs";

test("安装行切换保留硬链接、BOM、换行和后续编辑；歧义及路径漂移拒绝",async () => {
  const temp = await realpath(tmpdir());
  const dir = await mkdtemp(join(temp,"pbs-skill-route-"));
  const old = join(dir,"old"), next = join(dir,"new-中文"), src = join(next,"src");
  const cli = join(src,"cli.js"), file = join(dir,"SKILL.md"), alias = join(dir,"linked.md");
  const tick = String.fromCharCode(96);
  const line = root => "- PBS 安装目录：" + tick + root + tick + "。PBS CLI 入口为 " + tick + join(root,"src","cli.js") + tick + "。";
  const original = "\uFEFF# Title\r\nunrelated synthetic text\r\n" + line(old) + "\r\nfooter\n";
  await mkdir(src,{recursive:true}); await writeFile(cli,""); await writeFile(file,original); await link(file,alias);
  try {
    const record = await previewSkill(file,old,next);
    assert.equal(record.before,line(old)); assert.equal(record.after,line(next));
    assert.ok(!JSON.stringify(record).includes("unrelated synthetic"));
    assert.equal(await readFile(file,"utf8"),original);
    assert.equal((await changeSkill(record,"use")).changed,true);
    assert.equal(await readFile(alias,"utf8"),original.replace(line(old),line(next)));
    assert.equal((await stat(alias,{bigint:true})).ino,(await stat(file,{bigint:true})).ino);
    const edited = (await readFile(alias,"utf8")).replace("footer","user's later edit");
    await writeFile(alias,edited);
    await changeSkill(record,"check-restore"); await changeSkill(record,"restore");
    assert.equal(await readFile(alias,"utf8"),edited.replace(line(next),line(old)));
    assert.equal((await changeSkill(record,"restore")).changed,false);
    await writeFile(alias,edited.replace(line(next),line(join(dir,"user-choice"))));
    await assert.rejects(changeSkill(record,"restore"),/newer Skill routing/);
    await assert.rejects(previewSkill(file,old,next,true),/differs/);
    await writeFile(alias,original + "\n" + line(old));
    await assert.rejects(previewSkill(file,old,next,true),/one supported/);
    await writeFile(alias,"# unrelated synthetic skill");
    assert.equal(await previewSkill(file,old,next,true),null);
    await assert.rejects(previewSkill(file,old,next),/one supported/);
  } finally {
    assert.equal(dirname(await realpath(dir)),temp);
    for (const path of [alias,file,cli]) await unlink(path);
    for (const path of [src,next,dir]) await rmdir(path);
  }
});
