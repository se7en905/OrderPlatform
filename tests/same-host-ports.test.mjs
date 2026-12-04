import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runtimeConfig,acceptedOrigins} from '../lib/sso.mjs';
import {guards} from '../lib/security.mjs';
import {platformCookieHeader,platformSetCookies,localGatewayHandler} from '../lib/local-gateway.mjs';
import http from 'node:http';

const origins=['https://192.168.21.42:4391','https://192.168.25.246:4391'];
const env={ORDERPLATFORM_SSO_REQUIRED:'1',ORDERPLATFORM_PUBLIC_ORIGIN:origins[0],ORDERPLATFORM_PUBLIC_ORIGINS:origins.join(','),ORDERPLATFORM_SAME_HOST_PORTS:'1',ORDERPLATFORM_PARENT_ORIGINS:'https://192.168.21.42:4293,https://192.168.25.246:4293',ORDERPLATFORM_SSO_SHARED_SECRET:'isolated-dual-ip-test-secret-not-real',ORDERPLATFORM_SSO_ENTRY_ID:'ais_isolated_test',ORDERPLATFORM_SSO_INTROSPECT_URL:'https://192.168.21.42:4293/api/art-ai-stack/orderplatform/introspect'};
test('同IP分端口必须显式开启，只接受两网段登记IP和精确端口，默认独立主机校验仍保留',()=>{
  const config=runtimeConfig(env);assert.deepEqual(config.publicOrigins,origins);assert.equal(config.sameHostPorts,true);
  for(const patch of [{ORDERPLATFORM_SAME_HOST_PORTS:''},{ORDERPLATFORM_SSO_REQUIRED:'0'},{ORDERPLATFORM_PUBLIC_ORIGINS:origins.join(',')+',https://evil.example.test'},{ORDERPLATFORM_PUBLIC_ORIGIN:'https://192.168.21.42:4289'},{ORDERPLATFORM_PARENT_ORIGINS:'https://192.168.31.2:4293'},{ORDERPLATFORM_PARENT_ORIGINS:'https://192.168.21.42:4391'},{ORDERPLATFORM_PUBLIC_ORIGINS:origins[0]+','+origins[0]}])assert.throws(()=>runtimeConfig({...env,...patch}));
});
test('迁移只允许明确保留原联调入口，两个固定IP是主入口，不能注入任意兼容地址',()=>{
  const c=runtimeConfig({...env,ORDERPLATFORM_COMPAT_PUBLIC_ORIGIN:'https://macbook-pro.local:4391'});
  assert.deepEqual(c.publicOrigins,origins);assert.equal(acceptedOrigins(c).length,3);assert.equal(c.publicOrigin,origins[0]);
  assert.throws(()=>runtimeConfig({...env,ORDERPLATFORM_COMPAT_PUBLIC_ORIGIN:'https://evil.example.test'}));
});
test('两IP业务请求各自校验Host及Origin，父工作台同站不同端口仍不可直接写业务',()=>{
  for(const origin of origins){const req={method:'POST',url:'/api/projects/test/progress',headers:{host:new URL(origin).host,origin,'x-orderplatform':'1','sec-fetch-site':'same-origin'}};assert.doesNotThrow(()=>guards(req,4392,origins));
    for(const other of [origins.find(o=>o!==origin),'https://192.168.21.42:4293','https://evil.example.test'])assert.throws(()=>guards({...req,headers:{...req.headers,origin:other}},4392,origins));
    assert.throws(()=>guards({...req,headers:{...req.headers,'sec-fetch-site':'same-site'}},4392,origins));
  }
});
test('Cookie只转发接单自己的会话，重复会话不猜选；响应不允许设置工作台Cookie或父域',()=>{
  assert.equal(platformCookieHeader('workbench_session=not-forwarded; __Host-orderplatform_session=own_123; another=x'),'__Host-orderplatform_session=own_123');
  assert.equal(platformCookieHeader('workbench_session=not-forwarded'),'');
  assert.equal(platformCookieHeader('__Host-orderplatform_session=a; __Host-orderplatform_session=b'),'');
  const own='__Host-orderplatform_session=own_123; Secure; HttpOnly; Path=/; SameSite=None';
  assert.deepEqual(platformSetCookies([own,'workbench_session=x; Secure; HttpOnly; Path=/','__Host-orderplatform_session=x; Secure; HttpOnly; Path=/; Domain=example.test','__Host-orderplatform_session=x; HttpOnly; Path=/']),[own]);
  assert.equal(platformSetCookies('__Host-orderplatform_session=; Secure; HttpOnly; Path=/; Max-Age=0').length,1);
});
test('网关双IP直接代理无主机名跳转，Cookie和伪造认证转发头均被收口，身份接口回到当前入口',async t=>{
  const seen=[];const backend=http.createServer((req,res)=>{seen.push(req.headers);res.writeHead(200,{'Content-Type':'application/json','Set-Cookie':['workbench_session=must-not-escape; Secure; HttpOnly; Path=/','__Host-orderplatform_session=isolated_test; Secure; HttpOnly; Path=/; SameSite=None']});res.end(JSON.stringify({host:req.headers.host}))});
  await new Promise(r=>backend.listen(0,'127.0.0.1',r));const config={addresses:['127.0.0.1','192.168.21.42','192.168.25.246'],port:4391,backendPort:backend.address().port,allowedNetworks:['192.168.21.0/24','192.168.25.0/24']};
  const server=http.createServer(localGatewayHandler(config,runtimeConfig(env)));await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await new Promise(r=>server.close(r));await new Promise(r=>backend.close(r))});
  async function request(origin){return new Promise((resolve,reject)=>{http.get({hostname:'127.0.0.1',port:server.address().port,path:'/api/auth/config',headers:{Host:new URL(origin).host,Origin:origin,Cookie:'workbench_session=secret_test; __Host-orderplatform_session=own_token',Authorization:'Bearer not-forwarded','X-Forwarded-Host':'evil.example.test'},agent:false},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body}))}).on('error',reject)})}
  for(const origin of origins){const r=await request(origin);assert.equal(r.status,200);assert.equal(r.headers.location,undefined);assert.equal(JSON.parse(r.body).host,new URL(origin).host);assert.equal(r.headers['set-cookie'].length,1);}
  assert.ok(seen.every(h=>h.cookie==='__Host-orderplatform_session=own_token'&&!h.authorization&&!h['x-forwarded-host']));
});
