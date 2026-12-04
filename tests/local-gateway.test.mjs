import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile,spawn } from 'node:child_process';
import { once } from 'node:events';
import { request as httpsRequest } from 'node:https';
import { localGatewayConfig,clientAllowed,localGatewayHandler } from '../lib/local-gateway.mjs';

const base={port:4391,backendPort:4392,addresses:['127.0.0.1','192.168.21.42','192.168.25.246'],allowedNetworks:['192.168.21.0/24','192.168.25.0/24'],tlsKey:'/private/test/server.key',tlsCert:'/private/test/server.pem'};
const root=path.resolve(import.meta.dirname,'..');
async function fixture(t,ready=false){
  const received=[];const backend=http.createServer((req,res)=>{received.push({url:req.url,headers:req.headers});res.writeHead(200,{'Content-Type':'application/json','Set-Cookie':'__Host-orderplatform_session=test-only; Secure; HttpOnly; Path=/'});res.end(JSON.stringify({upstream:true}))});
  await new Promise(r=>backend.listen(0,'127.0.0.1',r));let handler;const gateway=http.createServer((req,res)=>handler(req,res));await new Promise(r=>gateway.listen(0,'127.0.0.1',r));
  const config={...base,port:gateway.address().port,backendPort:backend.address().port},origin=`https://127.0.0.1:${config.port}`;
  handler=localGatewayHandler(config,{ssoRequired:ready,publicOrigin:ready?origin:''});
  t.after(async()=>{await new Promise(r=>gateway.close(r));await new Promise(r=>backend.close(r))});
  const call=(url='/',options={})=>new Promise((resolve,reject)=>{const request=http.request({hostname:'127.0.0.1',port:config.port,path:url,method:options.method||'GET',agent:false,headers:{Connection:'close',...options.headers}},response=>{const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('error',reject);response.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:response.statusCode,headers:response.headers})))});request.on('error',reject);request.end(options.body)});
  return {config,origin,received,call};
}
test('本机部署限制具体内网地址、两个独立端口与固定网段，不接受通配或保留端口',()=>{
  assert.equal(localGatewayConfig(base).port,4391);
  for(const patch of [{port:4288},{backendPort:4289},{backendPort:4391},{addresses:['0.0.0.0']},{addresses:['8.8.8.8']},{allowedNetworks:['0.0.0.0/0']},{addresses:['192.168.99.5']},{tlsKey:'relative.key'}])assert.throws(()=>localGatewayConfig({...base,...patch}));
  for(const ip of ['192.168.21.9','192.168.25.100','::ffff:192.168.21.6','127.0.0.1'])assert.equal(clientAllowed(ip,base.allowedNetworks),true);
  for(const ip of ['192.168.99.1','192.168.210.1','10.0.0.1','bad'])assert.equal(clientAllowed(ip,base.allowedNetworks),false);
});
test('未接入工作台身份时只显示待接入页，所有业务路径均不转发开发后台',async t=>{
  const f=await fixture(t);let r=await f.call();assert.equal(r.status,200);const html=await r.text();assert.match(html,/等待工作台接入/);assert.ok(!html.includes('auth-form'));assert.ok(!html.includes('password'));
  for(const url of ['/api/setup','/api/login','/api/projects','/api/admin/sources','/api/sso/exchange','/app.js','/.data/platform.sqlite']){r=await f.call(url);assert.equal(r.status,503);assert.equal((await r.json()).code,'IDENTITY_NOT_CONFIGURED')}
  r=await f.call('/api/login',{method:'POST',body:'{"password":"not-forwarded"}'});assert.equal(r.status,503);assert.equal(f.received.length,0);
  const health=await(await f.call('/healthz')).json();assert.equal(health.stage,'awaiting-identity');assert.equal(health.memberAccessVerified,false);
});
test('真实来源套接字与 Host 校验不能由转发头伪造',async t=>{
  const f=await fixture(t);assert.equal((await f.call('/',{headers:{Host:'evil.example'}})).status,421);assert.equal(f.received.length,0);
  const req={socket:{remoteAddress:'10.0.0.9'},headers:{host:'192.168.21.42:4391','x-forwarded-for':'192.168.21.6'},method:'GET',url:'/'};
  let status,body;localGatewayHandler(base,{ssoRequired:false}) (req,{writeHead(s){status=s},end(v){body=v}});assert.equal(status,403);assert.ok(!body.includes('192.168.21.6'));
});
test('配置正式身份后仅代理规范入口，保留 Cookie 但清除客户端伪造转发头',async t=>{
  const f=await fixture(t,true),r=await f.call('/api/projects',{headers:{'X-Forwarded-Host':'evil.example','X-Forwarded-For':'10.0.0.9',Origin:f.origin}});assert.equal(r.status,200);assert.equal((await r.json()).upstream,true);
  assert.equal(f.received[0].headers.host,new URL(f.origin).host);assert.equal(f.received[0].headers['x-forwarded-host'],undefined);assert.equal(f.received[0].headers['x-forwarded-for'],undefined);assert.equal(f.received[0].headers['x-forwarded-proto'],'https');assert.equal(f.received[0].headers.origin,f.origin);assert.match(r.headers.get('set-cookie'),/Secure; HttpOnly/);
});
test('双网卡别名不建立第二套业务 Cookie，非规范 API 不转发，页面仅跳回固定来源',async t=>{
  const f=await fixture(t,true),headers={Host:`192.168.21.42:${f.config.port}`};let r=await f.call('/api/sso/exchange',{method:'POST',headers,body:'not-forwarded'});assert.equal(r.status,421);assert.equal(f.received.length,0);
  r=await f.call('/?view=project',{headers});assert.equal(r.status,307);assert.equal(r.headers.get('location'),f.origin+'/?view=project');assert.equal(f.received.length,0);
});
test('端口冲突时本机部署在触碰业务数据库前退出，不停止占用进程',async t=>{
  const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-bind-')),busy=http.createServer((_q,s)=>s.end('unrelated'));
  await new Promise(r=>busy.listen(0,'127.0.0.1',r));t.after(async()=>{await new Promise(r=>busy.close(r));await fs.rm(dir,{recursive:true,force:true})});
  const config={...base,addresses:['127.0.0.1'],backendPort:busy.address().port},file=path.join(dir,'deployment.json');await fs.writeFile(file,JSON.stringify(config),{mode:0o600});
  await assert.rejects(promisify(execFile)(process.execPath,['scripts/serve-local.mjs'],{cwd:root,env:{...process.env,ORDERPLATFORM_LOCAL_CONFIG:file,ORDERPLATFORM_DATA_DIR:path.join(dir,'must-not-create')}}),error=>error.stderr.includes('端口已占用'));
  await assert.rejects(fs.access(path.join(dir,'must-not-create')));assert.equal(await(await fetch(`http://127.0.0.1:${config.backendPort}`)).text(),'unrelated');
});

test('一个登记网卡地址缺席时现有入口仍能启动并保持业务门禁',async t=>{
  const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-partial-bind-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const tlsKey=path.join(dir,'server.key'),tlsCert=path.join(dir,'server.pem');
  await promisify(execFile)('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=isolated','-addext','subjectAltName=IP:127.0.0.1','-keyout',tlsKey,'-out',tlsCert]);
  const ports=await Promise.all([0,1].map(async()=>{
    const reservation=http.createServer();
    await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
    return reservation;
  }));
  const [port,backendPort]=ports.map(server=>server.address().port);
  await Promise.all(ports.map(server=>new Promise(resolve=>server.close(resolve))));
  const file=path.join(dir,'deployment.json');
  await fs.writeFile(file,JSON.stringify({...base,port,backendPort,addresses:['127.0.0.1','192.168.254.254'],allowedNetworks:['192.168.254.0/24'],tlsKey,tlsCert}),{mode:0o600});
  const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('ORDERPLATFORM_')));
  const child=spawn(process.execPath,['scripts/serve-local.mjs'],{cwd:root,env:{...env,ORDERPLATFORM_LOCAL_CONFIG:file,ORDERPLATFORM_DATA_DIR:path.join(dir,'data')}});
  const exited=once(child,'exit');
  try{
    await Promise.race([once(child.stdout,'data',{signal:AbortSignal.timeout(5000)}),exited.then(()=>{throw Error('隔离服务提前退出')})]);
    const ca=await fs.readFile(tlsCert);
    const status=await new Promise((resolve,reject)=>{
      const req=httpsRequest(`https://127.0.0.1:${port}/api/projects`,{ca},res=>{res.resume();resolve(res.statusCode)});
      req.on('error',reject);req.setTimeout(3000,()=>req.destroy(Error('隔离请求超时')));req.end();
    });
    assert.equal(status,503);
  }finally{child.kill();await exited}
});

test('开发启动器同样先取得端口，误启动不触碰现有服务的业务数据库',async t=>{
  const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-dev-bind-')),busy=http.createServer((_q,s)=>s.end('keep-running'));
  await new Promise(r=>busy.listen(0,'127.0.0.1',r));t.after(async()=>{await new Promise(r=>busy.close(r));await fs.rm(dir,{recursive:true,force:true})});
  await assert.rejects(promisify(execFile)(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,PORT:String(busy.address().port),ORDERPLATFORM_DATA_DIR:path.join(dir,'must-not-create')}}),error=>error.stderr.includes('端口'));
  await assert.rejects(fs.access(path.join(dir,'must-not-create')));assert.equal(await(await fetch(`http://127.0.0.1:${busy.address().port}`)).text(),'keep-running');
});
