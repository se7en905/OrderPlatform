import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRelease, releaseFiles, stageRelease, verifyRelease } from '../lib/release.mjs';

test('发布编号固定到清单内容，部署副本可复核且拒绝被改动的文件', async t=>{
  const root=fileURLToPath(new URL('../',import.meta.url));
  const parent=await mkdtemp(path.join(tmpdir(),'orderplatform-release-'));
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const {manifest}=await buildRelease(root);
  const staged=await stageRelease(root,parent);
  assert.deepEqual(staged.manifest,manifest);
  assert.deepEqual(await verifyRelease(staged.directory,manifest.id),manifest);
  assert.ok(releaseFiles.includes('平台指南.html')&&releaseFiles.includes('scripts/reload-formal.mjs'));
  assert.ok(!releaseFiles.some(file=>/^\.data\/|^mcp 配置\/|^work\/backups\//.test(file)));
  const app=path.join(staged.directory,'app.js');
  await chmod(app,0o600);
  await writeFile(app,'// 已更改的文件');
  await assert.rejects(verifyRelease(staged.directory,manifest.id),/发布清单校验失败/);
});
