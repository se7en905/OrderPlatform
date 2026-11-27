import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const output=path.join(root,'outputs','OrderPlatform-部署源码.tar.gz');
// 严格白名单，不把工作目录整体打包；不携带凭证、数据库、本机路径和调试脚本。
const files=['README.md','package.json','server.mjs','index.html','app.js','app.css','lib','scripts/backup.mjs','scripts/package.mjs','scripts/check-deployment.mjs','scripts/serve-local.mjs','scripts/prepare-local-service.mjs','AGENTS.md'];
await fs.mkdir(path.dirname(output),{recursive:true});
await promisify(execFile)('tar',['-czf',output,'--',...files],{cwd:root});
const {stdout}=await promisify(execFile)('tar',['-tzf',output]);
if(stdout.split('\n').some(name=>/(^|\/)(\.data|\.env|work|mcp 配置)(\/|$)/.test(name)))throw new Error('部署包包含不应发布的文件。');
console.log(`部署源码已生成（不含凭证和业务数据）：${output}`);
