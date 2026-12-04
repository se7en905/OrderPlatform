import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { checkLanEntry,inspectLanEntry } from '../scripts/check-lan-entry.mjs';

const env={ORDERPLATFORM_SSO_REQUIRED:'1',ORDERPLATFORM_PUBLIC_ORIGIN:'https://orders.corp.internal:4391',ORDERPLATFORM_PARENT_ORIGINS:'https://192.168.21.42:4293,https://192.168.25.246:4293',ORDERPLATFORM_SSO_ISSUER:'isolated-lan-test',ORDERPLATFORM_SSO_AUDIENCE:'isolated-lan-test',ORDERPLATFORM_SSO_ENTRY_ID:'ais_isolated_test',ORDERPLATFORM_SSO_INTROSPECT_URL:'https://192.168.21.42:4293/api/art-ai-stack/orderplatform/introspect',ORDERPLATFORM_SSO_SHARED_SECRET:'isolated-test-only-secret-not-a-real-value'};
const raw={port:4391,backendPort:4392,addresses:['127.0.0.1','192.168.21.42','192.168.25.246'],allowedNetworks:['192.168.21.0/24','192.168.25.0/24'],tlsCert:'/not-read/cert.pem',tlsKey:'/not-read/key.pem'};
test('固定内网入口检查覆盖域名、网段、证书、端口及权限，不把配置通过等同成员实机验收',async t=>{
  const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-lan-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const key=path.join(dir,'key.pem'),cert=path.join(dir,'cert.pem');
  // 仅生成隔离测试证书，不安装到系统，也不用于运行服务。
  await promisify(execFile)('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','2','-subj','/CN=isolated-lan-test','-addext','basicConstraints=critical,CA:FALSE','-addext','subjectAltName=DNS:orders.corp.internal','-keyout',key,'-out',cert]);
  await fs.chmod(key,0o600);const certificate=await fs.readFile(cert,'utf8'),options={certificate,keyMode:0o100600};
  const valid=checkLanEntry(env,raw,options);assert.equal(valid.ok,true);assert.equal(valid.memberAccessVerified,false);assert.ok(valid.manualChecks.length>0);
  for(const host of ['macbook-pro.local','127.0.0.1','192.168.25.246','localhost','orders.example.com','orders.example.test']){
    const result=checkLanEntry({...env,ORDERPLATFORM_PUBLIC_ORIGIN:`https://${host}:4391`},raw,options);
    assert.equal(result.checks.find(c=>c.label.startsWith('成员固定入口')).ok,false);assert.equal(result.ok,false);
  }
  for(const patch of [{port:4393},{backendPort:4289},{addresses:['192.168.21.42']},{allowedNetworks:['192.168.21.0/24','192.168.25.0/24','192.168.31.0/24']},{addresses:['0.0.0.0']}])assert.equal(checkLanEntry(env,{...raw,...patch},options).ok,false);
  for(const patch of [{certificate:''},{certificate:certificate+'\n-----BEGIN PRIVATE KEY-----'},{keyMode:0o100644},{now:Date.now()+10*86400000}])assert.equal(checkLanEntry(env,raw,{...options,...patch}).ok,false);
  assert.equal(checkLanEntry({...env,ORDERPLATFORM_PUBLIC_ORIGIN:'https://other.corp.internal:4391'},raw,options).checks.find(c=>c.label==='服务证书覆盖全部登记的入口地址').ok,false);
  assert.equal(JSON.stringify(valid).includes(env.ORDERPLATFORM_SSO_SHARED_SECRET),false);
  await fs.mkdir(path.join(dir,'.data'));const envPath=path.join(dir,'.data/local.env'),gatewayPath=path.join(dir,'.data/local-deployment.json');
  await fs.writeFile(envPath,Object.entries(env).map(([k,v])=>`${k}=${JSON.stringify(v)}`).join('\n'),{mode:0o600});await fs.writeFile(gatewayPath,JSON.stringify({...raw,tlsCert:cert,tlsKey:key}),{mode:0o600});
  assert.equal((await inspectLanEntry(dir)).ok,true);
  await fs.chmod(envPath,0o644);await assert.rejects(inspectLanEntry(dir));
  await assert.rejects(fs.access(path.join(dir,'.data/platform.sqlite')));
});
