import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { rootCertificates } from 'node:tls';
import { localServicePlist, prepareLocalService } from '../scripts/prepare-local-service.mjs';

async function fixture(t){const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-service-'));await fs.mkdir(path.join(dir,'.data'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir}
test('后台服务保留额外公开CA的启动路径，不把身份密钥或其他环境变量写入服务描述',async t=>{
  const dir=await fixture(t),ca=path.join(dir,'public-ca.pem');await fs.writeFile(ca,rootCertificates[0]);
  const secret='isolated-service-test-not-a-real-secret';
  await fs.writeFile(path.join(dir,'.data/local.env'),`NODE_EXTRA_CA_CERTS=${JSON.stringify(ca)}\nORDERPLATFORM_SSO_SHARED_SECRET=${secret}\nUNRELATED_KEY=not-for-launchd\n`,{mode:0o600});
  const out=await prepareLocalService(dir,process.execPath),xml=await fs.readFile(out,'utf8');
  assert.ok(xml.includes('<key>NODE_EXTRA_CA_CERTS</key>'));assert.ok(xml.includes(ca));assert.ok(!xml.includes(secret));assert.ok(!xml.includes('UNRELATED_KEY'));
  assert.equal((await fs.stat(out)).mode&0o077,0);
});
test('后台服务描述不需要CA时保持原启动器与环境文件路径，不自动安装或启停服务',async t=>{
  const dir=await fixture(t),out=await prepareLocalService(dir,process.execPath),xml=await fs.readFile(out,'utf8');
  assert.ok(xml.includes('scripts/serve-local.mjs'));assert.ok(xml.includes('--env-file-if-exists='));assert.ok(!xml.includes('<key>EnvironmentVariables</key>'));
  assert.ok(xml.includes('<integer>60</integer>'));assert.ok(xml.includes('<string>Background</string>'));
});
test('公开信任配置拒绝相对路径、宽权限环境文件和夹带私钥；失败不生成服务描述',async t=>{
  const dir=await fixture(t),env=path.join(dir,'.data/local.env');
  await fs.writeFile(env,'NODE_EXTRA_CA_CERTS=relative.pem\n',{mode:0o600});await assert.rejects(prepareLocalService(dir,process.execPath));
  await fs.writeFile(env,'# 无真实凭证\n');await fs.chmod(env,0o644);await assert.rejects(prepareLocalService(dir,process.execPath));await fs.chmod(env,0o600);
  const ca=path.join(dir,'not-public.pem');await fs.writeFile(ca,rootCertificates[0]+'\n-----BEGIN PRIVATE KEY-----\nnot-a-real-key');await fs.writeFile(env,`NODE_EXTRA_CA_CERTS=${JSON.stringify(ca)}\n`);await assert.rejects(prepareLocalService(dir,process.execPath));
  await assert.rejects(fs.access(path.join(dir,'work/local-deployment/cn.orderplatform.local.plist')));
});
test('服务描述正确转义路径并拒绝非法换行，不能通过路径注入额外环境变量',()=>{
  const xml=localServicePlist('/tmp/项目&a','/usr/local/bin/node','/tmp/ca&public.pem');assert.ok(xml.includes('项目&amp;a'));assert.ok(xml.includes('ca&amp;public.pem'));
  for(const value of ['relative.pem','/tmp/ca\nINJECTED=1','/tmp/ca\0.pem'])assert.throws(()=>localServicePlist('/tmp/app','/usr/bin/node',value));
});
