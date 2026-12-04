import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { checkDatabase } from '../scripts/reload-formal.mjs';

const root=path.resolve(path.dirname(new URL(import.meta.url).pathname),'..');

test('重载前数据库检查接受空闲数据库并拦截在途项目',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'orderplatform-reload-check-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const store=new Store(dir);store.close();assert.doesNotThrow(()=>checkDatabase(dir));
 const busy=new Store(dir);busy.run('INSERT INTO projects(id,title,description,status,created_at,updated_at) VALUES(?,?,?,?,?,?)','reload-busy','隔离测试','非真实项目','SUBMITTING','2026-12-02T00:00:00.000Z','2026-12-02T00:00:00.000Z');busy.close();
 assert.throws(()=>checkDatabase(dir),/正在进行/);
});

test('正式重载入口只针对登记服务且有互斥、备份、健康检查；预览使用独立演示数据',async()=>{
 const script=await readFile(new URL('../scripts/reload-formal.mjs',import.meta.url),'utf8');
 const preview=await readFile(new URL('../scripts/preview.mjs',import.meta.url),'utf8');
 const command=await readFile(path.join(root,'重载正式入口.command'),'utf8');
 const guide=await readFile(path.join(root,'平台指南.html'),'utf8');
 assert.match(script,/cn\.orderplatform\.local/);assert.match(script,/scripts\/backup\.mjs/);assert.match(script,/\.formal-reload\.lock/);assert.match(script,/\/api\/health/);assert.match(script,/status !== 200|statusCode !== 200/);assert.doesNotMatch(script,/killall|pkill|\brm\s+-rf\b/);
 assert.match(preview,/workbench|demo-source|createPlatform/);assert.match(preview,/演示.*不连接外部来源/);assert.doesNotMatch(preview,/ORDERPLATFORM_DATA_DIR.*\.data/);
 assert.match(command,/scripts\/reload-formal\.mjs/);
 assert.match(guide,/id="preview-account" readonly value="preview-admin"/);assert.match(guide,/id="preview-password" readonly value="OrderPreview2026!"/);assert.match(guide,/复制账号/);assert.match(guide,/复制密码/);
 for(const section of ['release','pages','source','delivery','storage','identity','checks','maintenance'])assert.match(guide,new RegExp(`id="${section}"`));
 assert.match(guide,/127\.0\.0\.1:4395/);assert.match(guide,/重载正式入口\.command/);assert.match(guide,/work\/backups/);
});
