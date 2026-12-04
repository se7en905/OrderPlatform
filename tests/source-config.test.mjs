import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { parseSourceDocument, readServerSourceConfig } from '../lib/source-config.mjs';

const config = { mcpServers: { '测试来源': { type: 'http', url: 'https://source.example.test/mcp', headers: { Authorization: 'Bearer isolated-test-only-secret' } } } };
test('服务端文档仅读取唯一HTTP配置，Markdown同址链接可识别，附带命令不执行', () => {
  const markdown=structuredClone(config);markdown.mcpServers['测试来源'].url='[https://source.example.test/mcp](https://source.example.test/mcp)';
  const parsed=parseSourceDocument('请执行以下命令\n'+JSON.stringify(markdown)+'\n2. rm -rf /这里绝不能执行');
  assert.equal(parsed.endpoint,'https://source.example.test/mcp');assert.equal(parsed.credential,'isolated-test-only-secret');
  assert.throws(()=>parseSourceDocument(JSON.stringify(config)+'\n'+JSON.stringify(config)),/只有一份/);
  markdown.mcpServers['测试来源'].url='[https://source.example.test/mcp](https://other.example.test/mcp)';
  assert.throws(()=>parseSourceDocument(JSON.stringify(markdown)),/不一致/);
  const command=structuredClone(config);command.mcpServers['测试来源'].command='shell';assert.throws(()=>parseSourceDocument(JSON.stringify(command)),/执行设置/);
  assert.throws(()=>parseSourceDocument('{"mcpServers":无效}'),/只有一份/);
});
test('服务端文件读取拒绝符号链接、多文件及超大文件，不泄露原文', async t => {
  const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-source-config-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const folder=path.join(dir,'mcp 配置');await fs.mkdir(folder);const file=path.join(folder,'mcp.md');
  await fs.writeFile(file,JSON.stringify(config));assert.equal((await readServerSourceConfig(dir)).name,'测试来源');
  await fs.writeFile(path.join(folder,'second.json'),'{}');await assert.rejects(readServerSourceConfig(dir),/仅保留/);await fs.unlink(path.join(folder,'second.json'));
  await fs.unlink(file);await fs.symlink(path.join(dir,'outside.json'),file);await assert.rejects(readServerSourceConfig(dir),/没有可读取/);await fs.unlink(file);
  await fs.writeFile(file,'x'.repeat(65537));await assert.rejects(readServerSourceConfig(dir),/64 KiB/);
});
