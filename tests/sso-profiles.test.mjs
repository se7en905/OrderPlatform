import {test} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createHmac,randomUUID} from 'node:crypto';
import {runtimeConfig,verifyConfiguredTicket,requireTicketBinding,introspectIdentity} from '../lib/sso.mjs';
import {checkDeployment} from '../scripts/check-deployment.mjs';

const dev={id:'development',issuer:'art-workbench-development',audience:'orderplatform-development',entryId:'ais_test_shared',secret:'isolated-development-only-secret-0123456789',parentOrigins:['https://192.168.21.42:4293','https://192.168.25.246:4293'],introspectUrl:'https://192.168.21.42:4293/api/art-ai-stack/orderplatform/introspect'};
const stable={...dev,id:'stable',issuer:'art-workbench-stable',audience:'orderplatform-stable',secret:'isolated-stable-only-secret-9876543210',parentOrigins:['https://192.168.21.42:4292','https://192.168.25.246:4292'],introspectUrl:'https://192.168.21.42:4292/api/art-ai-stack/orderplatform/introspect'};
const env={ORDERPLATFORM_SSO_REQUIRED:'1',ORDERPLATFORM_SAME_HOST_PORTS:'1',ORDERPLATFORM_PUBLIC_ORIGIN:'https://192.168.21.42:4391',ORDERPLATFORM_PUBLIC_ORIGINS:'https://192.168.21.42:4391,https://192.168.25.246:4391',ORDERPLATFORM_PARENT_ORIGINS:[...dev.parentOrigins,...stable.parentOrigins].join(',')};
const ticket=(p,overrides={},key=p.secret)=>{const iat=Math.floor(Date.now()/1000),value={iss:p.issuer,aud:p.audience,entryId:p.entryId,userId:'same-user',sessionId:'test-session-000000001',jti:randomUUID(),iat,exp:iat+60,...overrides},encoded=Buffer.from(JSON.stringify(value)).toString('base64url');return `${encoded}.${createHmac('sha256',key).update(encoded).digest('base64url')}`};
async function fixture(t){const dir=await fs.mkdtemp(path.join(tmpdir(),'orders-profiles-')),file=path.join(dir,'profiles.json');t.after(()=>fs.rm(dir,{recursive:true,force:true}));const save=profiles=>fs.writeFile(file,JSON.stringify({version:1,profiles}),{mode:0o600});await save([dev,stable]);return {file,save,env:{...env,ORDERPLATFORM_SSO_PROFILES_FILE:file},config:runtimeConfig({...env,ORDERPLATFORM_SSO_PROFILES_FILE:file})}}
test('双环境私有文件离线加载，独立密钥、签发方、用途、父来源及核验端点；拒绝不安全配置',async t=>{
  const f=await fixture(t);assert.equal(f.config.profiles.length,2);assert.equal(f.config.issuer,dev.issuer);assert.equal(checkDeployment(f.env).ok,true);assert.equal(JSON.stringify(checkDeployment(f.env)).includes(dev.secret),false);
  for(const patch of [{secret:dev.secret},{issuer:dev.issuer},{audience:dev.audience},{id:dev.id},{entryId:'other-entry'},{parentOrigins:dev.parentOrigins},{introspectUrl:dev.introspectUrl},{secret:'replace-this-secret-with-real-value-now'},{introspectUrl:'http://192.168.21.42:4292/introspect'},{introspectUrl:stable.introspectUrl+'?secret=bad'}]){await f.save([dev,{...stable,...patch}]);assert.throws(()=>runtimeConfig(f.env))}
  await f.save([dev,stable]);assert.throws(()=>runtimeConfig({...f.env,ORDERPLATFORM_SSO_SHARED_SECRET:stable.secret}));assert.throws(()=>runtimeConfig({...f.env,ORDERPLATFORM_PARENT_ORIGINS:dev.parentOrigins.join(',')}));
  await fs.chmod(f.file,0o644);assert.throws(()=>runtimeConfig(f.env));await fs.chmod(f.file,0o600);
  const link=path.join(path.dirname(f.file),'link.json');await fs.symlink(f.file,link);assert.throws(()=>runtimeConfig({...f.env,ORDERPLATFORM_SSO_PROFILES_FILE:link}));
  await fs.writeFile(f.file,'{"secret":"not-to-be-printed"');assert.throws(()=>runtimeConfig(f.env),e=>!e.message.includes('not-to-be-printed'));
});
test('开发和稳定分别验签，阻止错密钥、错用途、错父来源；保留旧开发换票兼容而不放行稳定缺来源',async t=>{
  const {config}=await fixture(t);
  for(const p of [dev,stable])for(const parent of p.parentOrigins)assert.equal(verifyConfiguredTicket(ticket(p),config,parent).iss,p.issuer);
  assert.equal(verifyConfiguredTicket(ticket(dev),config).iss,dev.issuer);
  for(const run of [()=>verifyConfiguredTicket(ticket(stable),config),()=>verifyConfiguredTicket(ticket(stable),config,dev.parentOrigins[0]),()=>verifyConfiguredTicket(ticket(dev),config,stable.parentOrigins[0]),()=>verifyConfiguredTicket(ticket(stable,{},dev.secret),config,stable.parentOrigins[0]),()=>verifyConfiguredTicket(ticket(stable,{aud:dev.audience}),config,stable.parentOrigins[0]),()=>verifyConfiguredTicket(ticket(dev),config,'https://evil.example.test')])assert.throws(run);
});
test('会话按保存的issuer回到各自核验端点，固定HMAC与用途不串环境；移除环境后失效关闭',async t=>{
  const {config}=await fixture(t),seen=[];
  for(const p of [dev,stable]){
    const binding=requireTicketBinding(verifyConfiguredTicket(ticket(p),config,p.parentOrigins[0]),config);assert.equal(binding.issuer,p.issuer);
    const live=await introspectIdentity(config,binding,async(url,options)=>{
      assert.equal(url,p.introspectUrl);assert.equal(options.redirect,'error');const body=JSON.parse(options.body);assert.equal(body.issuer,p.issuer);assert.equal(body.audience,p.audience);
      const h=options.headers;assert.equal(h['X-OrderPlatform-Signature'],createHmac('sha256',p.secret).update(`${h['X-OrderPlatform-Timestamp']}\n${h['X-OrderPlatform-Nonce']}\n${options.body}`).digest('base64url'));seen.push(body.issuer);
      return new Response(JSON.stringify({active:true,userId:binding.subject,entryId:p.entryId,displayName:'模拟成员',permissions:['orderplatform.work']}));
    });assert.equal(live.role,'member');
  }
  assert.deepEqual(seen,[dev.issuer,stable.issuer]);
  await assert.rejects(introspectIdentity({...config,profiles:[dev]},{issuer:stable.issuer,entry_id:stable.entryId,subject:'same-user',host_session:'session'},()=>{throw Error('不能连接错误环境')}),e=>e.code==='SSO_REVOKED');
  assert.throws(()=>requireTicketBinding({iss:stable.issuer,entryId:'wrong',sessionId:'test-session-000000001'},config));
});

test('同一身份环境无线优先，仅连接失败时用有线重新签名核验',async t=>{
  const f=await fixture(t);
  const wifi=dev.introspectUrl.replace('192.168.21.42','192.168.25.246');
  for(const url of [stable.introspectUrl.replace('192.168.21.42','192.168.25.246'),wifi+'/other',wifi+'?other=1',dev.introspectUrl]){
    await f.save([{...dev,preferredIntrospectUrl:url},stable]);
    assert.throws(()=>runtimeConfig(f.env));
  }
  await f.save([{...dev,preferredIntrospectUrl:wifi},stable]);
  const config=runtimeConfig(f.env),binding={issuer:dev.issuer,entry_id:dev.entryId,subject:'same-user',host_session:'test-session-000000001'};
  const valid=()=>new Response(JSON.stringify({active:true,userId:binding.subject,entryId:dev.entryId,permissions:['orderplatform.work']}));
  const calls=[];
  assert.equal((await introspectIdentity(config,binding,async(url,options)=>{
    calls.push({url,nonce:options.headers['X-OrderPlatform-Nonce']});
    assert.equal(JSON.parse(options.body).issuer,dev.issuer);
    if(url===wifi)throw new TypeError('模拟网卡不可达',{cause:{code:'EHOSTUNREACH'}});
    return valid();
  })).role,'member');
  assert.deepEqual(calls.map(c=>c.url),[wifi,dev.introspectUrl]);
  assert.notEqual(calls[0].nonce,calls[1].nonce);
  const successful=[];
  await introspectIdentity(config,binding,async url=>{successful.push(url);return valid()});
  assert.deepEqual(successful,[wifi]);
  for(const [reply,code] of [[()=>new Response('{"active":false}'),'SSO_REVOKED'],[()=>new Response('',{status:401}),'SSO_UNAVAILABLE'],[()=>{throw new TypeError('模拟证书错误',{cause:{code:'CERT_HAS_EXPIRED'}})},'SSO_UNAVAILABLE']]){
    const checked=[];
    await assert.rejects(introspectIdentity(config,binding,async url=>{checked.push(url);return reply()}),e=>e.code===code);
    assert.deepEqual(checked,[wifi]);
  }
});
