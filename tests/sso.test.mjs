import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlatform } from '../lib/platform.mjs';
import { runtimeConfig } from '../lib/sso.mjs';
import { verifySsoTicket } from '../lib/security.mjs';
import { parseMcpConfig, confirmed } from '../lib/mcp.mjs';
import { Store } from '../lib/store.mjs';
import { createOrderPlatformIdentityProtocol } from '../outputs/ArtAI集栈-接单平台身份桥接参考.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const secret='isolated-sso-test-only-secret-not-a-real-key';
const config={ssoRequired:true,publicOrigin:'https://orders.example.test',parentOrigins:['https://art.example.test'],issuer:'art-test',audience:'order-test',entryId:'ais_test_entry',introspectUrl:'https://art.example.test/api/art-ai-stack/orderplatform/introspect',secret};
// 模拟 TLS 反向代理保留 Host；Node fetch 不允许可靠地覆盖 URL 的 Host。
function proxyRequest(url,options){return new Promise((resolve,reject)=>{const req=request(url,{...options,agent:false},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve(new Response(Buffer.concat(chunks),{status:res.statusCode,headers:res.headers})));res.on('error',reject)});req.on('error',reject);req.end(options.body)})}
function ticket(overrides={}){const time=Math.floor(Date.now()/1000);const p={iss:config.issuer,aud:config.audience,userId:'artist-a',displayName:'成员甲',entryId:config.entryId,sessionId:'host-session-a-00000001',iat:time,exp:time+60,jti:randomUUID(),...overrides};const encoded=Buffer.from(JSON.stringify(p)).toString('base64url');return `${encoded}.${createHmac('sha256',secret).update(encoded).digest('base64url')}`}
async function fixture(t,runtime=config,seed){
 const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-sso-'));let port=0;
 const live=new Map([['artist-a',{active:true,displayName:'成员甲',permissions:['orderplatform.work']}],['artist-b',{active:true,displayName:'成员乙',permissions:['orderplatform.work']}],['owner',{active:true,displayName:'负责人',permissions:['orderplatform.work','orderplatform.manage']}]]);const calls=[];let unavailable=false;
 const identityTransport=async(url,options)=>{const profile=(runtime.profiles||[runtime]).find(p=>p.introspectUrl===url);assert.ok(profile,'仅向已配置环境核验');assert.equal(options.redirect,'error');const {headers,body}=options;const expected=createHmac('sha256',profile.secret).update(`${headers['X-OrderPlatform-Timestamp']}\n${headers['X-OrderPlatform-Nonce']}\n${body}`).digest('base64url');assert.equal(headers['X-OrderPlatform-Signature'],expected);assert.equal(body.includes(profile.secret),false);const b=JSON.parse(body);assert.equal(b.issuer,profile.issuer);assert.equal(b.audience,profile.audience);calls.push(b);if(unavailable)throw new Error('模拟身份服务中断');const value=live.get(`${b.issuer}:${b.userId}`)||live.get(b.userId)||{active:false};return new Response(JSON.stringify({...value,userId:b.userId,entryId:b.entryId}),{headers:{'Content-Type':'application/json'}})};
 if(seed){const db=new Store(dir);try{seed(db)}finally{db.close()}}
 const app=await createPlatform({projectRoot:root,dataDir:dir,getPort:()=>port,runtime,identityTransport});const server=createServer(app.handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));port=server.address().port;
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));app.close();await fs.rm(dir,{recursive:true,force:true})});
 function client(){let cookie='',csrf='';return {async call(url,method='GET',data,extra={}){const headers={Host:new URL(config.publicOrigin).host,Origin:config.publicOrigin,'X-OrderPlatform':'1',...cookie?{Cookie:cookie}:{},...csrf?{'X-CSRF-Token':csrf}:{},...extra};let body;if(data!==undefined){headers['Content-Type']='application/json';body=JSON.stringify(data)}const res=await proxyRequest(`http://127.0.0.1:${port}${url}`,{method,headers,body});const payload=(res.headers.get('content-type')||'').includes('application/json')?await res.json():await res.text();const set=res.headers.get('set-cookie');if(set)cookie=set.split(';')[0];if(payload.csrf)csrf=payload.csrf;return {status:res.status,data:payload,headers:res.headers}},get cookie(){return cookie}}}
 return {app,client,live,calls,setUnavailable(value){unavailable=value}};
}

test('工作台统一身份：不创建独立密码，双成员隔离、稳定映射、防重放及旧票据篡改拦截',async t=>{
 const f=await fixture(t),a=f.client(),b=f.client(),admin=f.client();
 assert.equal((await a.call('/api/setup','POST',{})).status,403);assert.equal((await a.call('/api/login','POST',{})).status,403);
 const initial=await a.call('/api/session');assert.equal(initial.status,200,JSON.stringify(initial.data));assert.equal(initial.data.setupRequired,false);assert.equal((await a.call('/api/projects')).status,401);
 const raw=ticket();const first=await a.call('/api/sso/exchange','POST',{ticket:raw});assert.equal(first.status,200,JSON.stringify(first.data));assert.equal(first.data.user.name,'成员甲');assert.equal(first.data.user.role,'member');assert.equal(first.data.user.identitySource,'workbench');assert.match(first.headers.get('set-cookie'),/HttpOnly; Secure; SameSite=None/);
 assert.equal((await b.call('/api/sso/exchange','POST',{ticket:raw})).status,401);
 assert.equal((await b.call('/api/sso/exchange','POST',{ticket:ticket({userId:'artist-b',sessionId:'host-session-b-00000001',role:'admin',isAdmin:true})})).data.user.role,'member');
 assert.equal((await admin.call('/api/sso/exchange','POST',{ticket:ticket({userId:'owner'})})).data.user.role,'admin');
 const p=await admin.call('/api/projects','POST',{title:'仅测试统一身份项目',description:'隔离测试，不连接真实来源。'});assert.equal(p.status,201);
 assert.equal((await a.call(`/api/projects/${p.data.project.id}/claim`,'POST',{confirm:true})).status,200);
 assert.equal((await b.call(`/api/projects/${p.data.project.id}`)).status,403);
 assert.equal((await b.call(`/api/projects/${p.data.project.id}/draft`)).status,403);
 assert.equal((await b.call('/api/admin/users')).status,403);
 assert.equal((await a.call('/api/password','POST',{})).status,403);
 const oldId=first.data.user.id;assert.equal((await a.call('/api/sso/exchange','POST',{ticket:ticket({displayName:'改名但不改归属'})})).data.user.id,oldId);
 assert.equal(f.app.store.get('SELECT COUNT(*) AS n FROM users').n,3);assert.match(f.app.store.get('SELECT password FROM users WHERE id=?',oldId).password,/^sso:/);
 for(const patch of [{aud:'wrong'},{iss:'wrong'},{entryId:'wrong'},{exp:Math.floor(Date.now()/1000)-1,iat:Math.floor(Date.now()/1000)-10},{exp:Math.floor(Date.now()/1000)+600}])assert.equal((await b.call('/api/sso/exchange','POST',{ticket:ticket(patch)})).status,401);
 assert.equal((await b.call('/api/sso/exchange','POST',{ticket:raw+'x'})).status,401);
});

test('退出、入口撤权、角色降级及核验断线均不能继续操作；本平台停用不能通过新票据绕过',async t=>{
 const f=await fixture(t),a=f.client(),admin=f.client();await a.call('/api/sso/exchange','POST',{ticket:ticket()});await admin.call('/api/sso/exchange','POST',{ticket:ticket({userId:'owner'})});
 const uid=(await a.call('/api/session')).data.user.id;
 const firstCount=f.calls.length;await a.call('/api/projects');assert.ok(f.calls.length>firstCount);
 f.setUnavailable(true);assert.equal((await a.call('/api/projects')).status,503);f.setUnavailable(false);
 f.live.set('artist-a',{active:false});assert.equal((await a.call('/api/projects')).status,401);assert.equal(f.app.store.get('SELECT COUNT(*) AS n FROM sessions WHERE user_id=?',uid).n,0);
 f.live.set('artist-a',{active:true,permissions:['orderplatform.work']});await a.call('/api/sso/exchange','POST',{ticket:ticket()});
 assert.equal((await admin.call(`/api/admin/users/${uid}`,'PATCH',{active:false})).status,200);assert.equal((await a.call('/api/sso/exchange','POST',{ticket:ticket()})).status,403);
 f.live.set('owner',{active:true,permissions:['orderplatform.work']});assert.equal((await admin.call('/api/admin/users')).status,403);
});

test('日志硬删除在预览和执行时均实时核验工作台身份，降级、断线、撤权不放行',async t=>{
 const f=await fixture(t),admin=f.client();await admin.call('/api/sso/exchange','POST',{ticket:ticket({userId:'owner'})});
 const p=await admin.call('/api/admin/records/preview','POST',{filter:{scope:'logs'}});assert.equal(p.status,200,JSON.stringify(p.data));
 const body={confirmationToken:p.data.confirmationToken,confirm:true},before=f.app.store.all('SELECT * FROM audit');
 f.setUnavailable(true);assert.equal((await admin.call('/api/admin/records/delete','POST',body)).status,503);f.setUnavailable(false);
 f.live.set('owner',{active:true,permissions:['orderplatform.work']});assert.equal((await admin.call('/api/admin/records/delete','POST',body)).status,403);assert.deepEqual(f.app.store.all('SELECT * FROM audit'),before);
 f.live.set('owner',{active:true,permissions:['orderplatform.work','orderplatform.manage']});const calls=f.calls.length;
 assert.equal((await admin.call('/api/admin/records/delete','POST',body)).status,200);assert.ok(f.calls.length>=calls+2);
 const next=await admin.call('/api/admin/records/preview','POST',{filter:{scope:'logs'}});f.live.set('owner',{active:false});
 assert.equal((await admin.call('/api/admin/records/delete','POST',{confirmationToken:next.data.confirmationToken,confirm:true})).status,401);
});

test('正式部署来源与嵌入约束，不相信任意 Host、Origin、转发头或父窗口',async t=>{
 const f=await fixture(t),c=f.client();
 assert.equal((await c.call('/api/session','GET',undefined,{Host:'evil.example.test'})).status,403);
 assert.equal((await c.call('/api/sso/exchange','POST',{ticket:ticket()},{Origin:'https://evil.example.test'})).status,403);
 assert.equal((await c.call('/api/session','GET',undefined,{'X-Forwarded-Host':'evil.example.test'})).status,200);
 const page=await c.call('/');assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'self' https:\/\/art.example.test/);assert.equal(page.headers.get('content-security-policy').includes('4289'),false);
 assert.throws(()=>runtimeConfig({ORDERPLATFORM_PUBLIC_ORIGIN:'https://orders.example.test'}));assert.throws(()=>runtimeConfig({ORDERPLATFORM_SSO_REQUIRED:'1'}));
 assert.throws(()=>verifySsoTicket(ticket(),secret,{issuer:'wrong',audience:config.audience}));
});

test('配置导入只解析 JSON HTTP 数据，不执行命令；成功响应不能与失败状态矛盾',()=>{
 const raw=JSON.stringify({mcpServers:{'测试来源':{type:'http',url:'https://example.com/mcp',headers:{Authorization:'Bearer test-only'}}}});assert.equal(parseMcpConfig(raw).credential,'test-only');
 for(const value of ['请执行'+raw,JSON.stringify({mcpServers:{x:{command:'node',args:['evil.js']}}}),JSON.stringify({mcpServers:{x:{type:'http',url:'http://127.0.0.1',headers:{Authorization:'Bearer x'}}}})])assert.throws(()=>parseMcpConfig(value));
 assert.equal(confirmed({success:true,status:'FAILED'},'SUCCEEDED'),false);assert.equal(confirmed({success:false,status:'SUCCEEDED'},'SUCCEEDED'),false);assert.equal(confirmed({success:true},'PROCESSING'),true);
});

test('美术工作台参考模块与接单平台验票/在线核验签名互通，并阻止服务请求重放',async()=>{
 const protocol=createOrderPlatformIdentityProtocol({secret,issuer:config.issuer,audience:config.audience,entryId:config.entryId});
 const raw=protocol.issueTicket({userId:'artist-a',displayName:'成员甲',sessionId:'host-session-a-00000001'});
 assert.equal(verifySsoTicket(raw,secret,{issuer:config.issuer,audience:config.audience}).userId,'artist-a');
 const time=String(Math.floor(Date.now()/1000)),nonce=randomUUID(),body=JSON.stringify({issuer:config.issuer,audience:config.audience,entryId:config.entryId,userId:'artist-a',sessionId:'host-session-a-00000001'}),headers={'x-orderplatform-timestamp':time,'x-orderplatform-nonce':nonce,'x-orderplatform-signature':createHmac('sha256',secret).update(`${time}\n${nonce}\n${body}`).digest('base64url')};
 const used=new Set(),consume=async n=>{if(used.has(n))return false;used.add(n);return true};
 assert.equal((await protocol.verifyIntrospectionRequest(headers,body,consume)).userId,'artist-a');
 await assert.rejects(protocol.verifyIntrospectionRequest(headers,body,consume));
 await assert.rejects(protocol.verifyIntrospectionRequest(headers,body+' ',consume));
 assert.throws(()=>runtimeConfig({ORDERPLATFORM_SSO_REQUIRED:'1',ORDERPLATFORM_PUBLIC_ORIGIN:'https://same.example.test:4392',ORDERPLATFORM_PARENT_ORIGINS:'https://same.example.test:4293',ORDERPLATFORM_SSO_SHARED_SECRET:secret,ORDERPLATFORM_SSO_ENTRY_ID:'ais_test',ORDERPLATFORM_SSO_INTROSPECT_URL:config.introspectUrl}));
});

test('访问记录使用真实工作台映射与服务器时间，记录进入、页面和业务操作，名称与项目快照不随改名变化',async t=>{
 const f=await fixture(t),a=f.client(),admin=f.client();const started=new Date().toISOString();
 f.live.get('artist-a').username='artist.login';
 const raw=ticket({username:'outdated-account-in-ticket'});await a.call('/api/sso/exchange','POST',{ticket:raw});await admin.call('/api/sso/exchange','POST',{ticket:ticket({userId:'owner'})});
 const created=await admin.call('/api/projects','POST',{title:'隔离访问记录项目',description:'不是实际业务单',requiredTheme:1,requiredListing:0,minWidth:1,minHeight:1});assert.equal(created.status,201);const pid=created.data.project.id;
 assert.equal((await a.call('/api/activity/visit','POST',{route:'market'})).status,201);
 assert.equal((await a.call(`/api/projects/${pid}/claim`,'POST',{confirm:true})).status,200);
 assert.equal((await a.call('/api/activity/visit','POST',{route:'delivery',projectId:pid})).status,201);
 assert.equal((await a.call(`/api/projects/${pid}/progress`,'POST',{progress:25})).status,200);
 let result=await admin.call('/api/admin/activity?identity=workbench&q=artist-a');assert.equal(result.status,200);const rows=result.data.records;
 assert.ok(rows.some(r=>r.kind==='access'&&r.action==='工作台身份进入'));assert.ok(rows.some(r=>r.kind==='view'&&r.route==='delivery'&&r.project_id===pid));assert.ok(rows.some(r=>r.action==='更新制作进度'));assert.ok(rows.some(r=>r.action==='发起承接'));
 assert.ok(rows.every(r=>r.subject==='artist-a'&&r.account_name==='artist.login'&&r.identity_source==='workbench'&&r.issuer===config.issuer&&r.display_name==='成员甲'&&r.created_at>=started));
 assert.equal((await admin.call('/api/admin/activity?q=artist.login')).data.records.length,rows.length);
 for(const sensitive of [secret,raw,a.cookie,'host-session-a-00000001'])assert.ok(!JSON.stringify(rows).includes(sensitive));
 const oldId=rows[0].id;f.live.get('artist-a').displayName='改名后的成员';f.live.get('artist-a').username='artist.renamed';f.app.store.run('UPDATE projects SET title=? WHERE id=?','改名后的项目',pid);
 await a.call('/api/session');await a.call('/api/activity/visit','POST',{route:'mine'});
 result=await admin.call('/api/admin/activity?identity=workbench&q=artist-a');assert.equal(result.data.records.find(r=>r.id===oldId).display_name,'成员甲');assert.equal(result.data.records[0].display_name,'改名后的成员');assert.equal(result.data.records.find(r=>r.kind==='view').route,'mine');
 assert.equal(result.data.records.find(r=>r.id===oldId).account_name,'artist.login');assert.equal(result.data.records[0].account_name,'artist.renamed');
 await a.call('/api/logout','POST',{});assert.ok((await admin.call('/api/admin/activity?q=artist-a&kind=operation')).data.records.some(r=>r.action==='退出接单平台'));
 assert.equal((await a.call('/api/activity/visit','POST',{route:'market'})).status,401);
 assert.equal((await admin.call(`/api/admin/activity?identity=workbench&from=${encodeURIComponent('2099-01-01T00:00:00.000Z')}`)).data.records.length,0);
});

test('访问记录仅管理员可查，页面上报不能伪造账号时间、越权项目或管理页面，撤权与断线不记录成功访问',async t=>{
 const f=await fixture(t),a=f.client(),b=f.client(),admin=f.client(),anonymous=f.client();
 await a.call('/api/sso/exchange','POST',{ticket:ticket()});await b.call('/api/sso/exchange','POST',{ticket:ticket({userId:'artist-b'})});await admin.call('/api/sso/exchange','POST',{ticket:ticket({userId:'owner'})});
 const count=()=>f.app.store.get("SELECT COUNT(*) AS n FROM activity_events WHERE kind='view'").n;
 assert.equal((await anonymous.call('/api/admin/activity')).status,401);assert.equal((await a.call('/api/admin/activity')).status,403);
 for(const body of [{route:'market',userId:'owner'},{route:'market',created_at:'2000-01-01'},{route:'market',account:'admin'},{route:'__proto__'},{route:'activity'},{route:'sources'}])assert.ok([400,403].includes((await a.call('/api/activity/visit','POST',body)).status));
 assert.equal((await a.call('/api/activity/visit','POST',{route:'market'},{'X-CSRF-Token':'fake'})).status,403);assert.equal(count(),0);
 const p=(await admin.call('/api/projects','POST',{title:'成员甲的项目',description:'隔离测试',requiredTheme:1,requiredListing:0})).data.project;await a.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 assert.equal((await b.call('/api/activity/visit','POST',{route:'delivery',projectId:p.id})).status,403);assert.equal(count(),0);
 f.setUnavailable(true);assert.equal((await a.call('/api/activity/visit','POST',{route:'mine'})).status,503);assert.equal(count(),0);f.setUnavailable(false);
 f.live.set('artist-a',{active:false});assert.equal((await a.call('/api/activity/visit','POST',{route:'mine'})).status,401);assert.equal(count(),0);
 for(const query of ['identity=other','kind=other','before=-1','before=9007199254740992','from=wrong','from=2026-12-01T00%3A00%3A00.000Z&to=2026-11-01T00%3A00%3A00.000Z'])assert.equal((await admin.call('/api/admin/activity?'+query)).status,400);
 f.live.get('owner').permissions=['orderplatform.work'];assert.equal((await admin.call('/api/admin/activity')).status,403);
});

test('访问记录游标分页在插入新记录后不重复，时间和类型筛选有效，恶意关键词只是参数',async t=>{
 const f=await fixture(t),a=f.client(),admin=f.client();await a.call('/api/sso/exchange','POST',{ticket:ticket()});await admin.call('/api/sso/exchange','POST',{ticket:ticket({userId:'owner'})});
 const uid=(await a.call('/api/session')).data.user.id;
 for(let i=0;i<112;i++)f.app.store.recordActivity({id:uid},{kind:'operation',action:'隔离分页事件',route:'market'});
 const one=(await admin.call('/api/admin/activity?kind=operation&q=隔离分页事件')).data;assert.equal(one.records.length,50);assert.equal(one.hasMore,true);
 f.app.store.recordActivity({id:uid},{kind:'operation',action:'隔离分页事件',route:'mine'});
 const two=(await admin.call(`/api/admin/activity?kind=operation&q=隔离分页事件&before=${one.nextBefore}`)).data;
 const three=(await admin.call(`/api/admin/activity?kind=operation&q=隔离分页事件&before=${two.nextBefore}`)).data;
 assert.equal(two.records.length,50);assert.equal(three.records.length,12);assert.equal(three.hasMore,false);assert.equal(three.nextBefore,null);assert.equal(new Set([...one.records,...two.records,...three.records].map(r=>r.id)).size,112);
 assert.equal((await admin.call('/api/admin/activity?q=%27%20OR%201%3D1')).data.records.length,0);
 assert.equal((await admin.call('/api/admin/activity?identity=local')).data.records.length,0);
});

test('双IP入口完整换票、身份归属、管理记录与撤权校验共用数据库，端口来源不可互相伪造',async t=>{
 const origins=['https://192.168.21.42:4391','https://192.168.25.246:4391'];
 const f=await fixture(t,{...config,publicOrigin:origins[0],publicOrigins:origins,sameHostPorts:true});
 for(const origin of origins){
  const c=f.client(),headers={Host:new URL(origin).host,Origin:origin};
  const info=await c.call('/api/auth/config','GET',undefined,headers);assert.equal(info.status,200);assert.equal(info.data.publicOrigin,origin);
  const login=await c.call('/api/sso/exchange','POST',{ticket:ticket({userId:'owner'})},headers);assert.equal(login.status,200);assert.equal(login.data.user.role,'admin');assert.equal(login.data.user.identitySource,'workbench');
  assert.equal((await c.call('/api/admin/overview','GET',undefined,headers)).status,200);
  assert.equal((await c.call('/api/admin/activity','GET',undefined,headers)).status,200);
  const other=origins.find(v=>v!==origin);assert.equal((await c.call('/api/admin/overview','GET',undefined,{...headers,Origin:other})).status,403);
  assert.equal((await c.call('/api/login','POST',{},headers)).status,403);
 }
 assert.equal(f.app.store.get("SELECT count(*) AS n FROM identities WHERE subject='owner'").n,1);
 f.live.set('owner',{active:false});const invalid=f.client();const headers={Host:new URL(origins[1]).host,Origin:origins[1]};
 assert.equal((await invalid.call('/api/sso/exchange','POST',{ticket:ticket({userId:'owner'})},headers)).status,401);
});

test('同一接单部署双环境换票：同一用户共用项目和记录，各自验签及撤权',async t=>{
 const stable={...config,issuer:'art-stable-isolated',audience:'orders-stable-isolated',secret:'isolated-stable-shared-secret-0123456789',parentOrigins:['https://stable-art.example.test'],introspectUrl:'https://stable-art.example.test/api/art-ai-stack/orderplatform/introspect'};
 const runtime={...config,parentOrigins:[...config.parentOrigins,...stable.parentOrigins],profiles:[{...config,id:'development'},{...stable,id:'stable'}]};
 const f=await fixture(t,runtime),devClient=f.client(),stableClient=f.client(),admin=f.client();
 const stableTicket=(overrides={},key=stable.secret)=>{const iat=Math.floor(Date.now()/1000),payload={iss:stable.issuer,aud:stable.audience,userId:'artist-a',entryId:stable.entryId,sessionId:'stable-test-session-000001',jti:randomUUID(),iat,exp:iat+60,...overrides},encoded=Buffer.from(JSON.stringify(payload)).toString('base64url');return `${encoded}.${createHmac('sha256',key).update(encoded).digest('base64url')}`};
 assert.equal((await devClient.call('/api/sso/exchange','POST',{ticket:ticket()})).status,200);
 const owner=await admin.call('/api/sso/exchange','POST',{ticket:ticket({userId:'owner'})});assert.equal(owner.status,200);
 const p=await admin.call('/api/projects','POST',{title:'开发已承接历史项目',description:'仅隔离身份测试'});await devClient.call(`/api/projects/${p.data.project.id}/claim`,'POST',{confirm:true});
 const before=f.app.store.get('SELECT * FROM projects WHERE id=?',p.data.project.id),devUser=(await devClient.call('/api/session')).data.user.id;
 assert.equal((await stableClient.call('/api/sso/exchange','POST',{ticket:stableTicket()})).status,401);
 assert.equal((await stableClient.call('/api/sso/exchange','POST',{ticket:stableTicket(),parentOrigin:config.parentOrigins[0]})).status,401);
 assert.equal((await stableClient.call('/api/sso/exchange','POST',{ticket:stableTicket({},config.secret),parentOrigin:stable.parentOrigins[0]})).status,401);
 const raw=stableTicket(),login=await stableClient.call('/api/sso/exchange','POST',{ticket:raw,parentOrigin:stable.parentOrigins[0]});assert.equal(login.status,200,JSON.stringify(login.data));assert.equal(login.data.user.id,devUser);
 assert.equal((await f.client().call('/api/sso/exchange','POST',{ticket:raw,parentOrigin:stable.parentOrigins[0]})).status,401);
 assert.equal((await stableClient.call(`/api/projects/${p.data.project.id}`)).status,200);
 const accounts=await admin.call('/api/admin/users');assert.equal(accounts.data.users.filter(u=>u.workbenchUserId==='artist-a').length,1);
 const history=await admin.call(`/api/admin/records?actorId=${devUser}&identity=workbench`);
 assert.deepEqual(new Set(history.data.records.map(record=>record.issuer)),new Set([config.issuer,stable.issuer]));
 f.live.set(`${stable.issuer}:artist-b`,{active:true,displayName:'成员甲',permissions:['orderplatform.work']});
 const homonym=await f.client().call('/api/sso/exchange','POST',{ticket:stableTicket({userId:'artist-b'}),parentOrigin:stable.parentOrigins[0]});
 assert.notEqual(homonym.data.user.id,devUser);
 assert.equal(f.app.store.get('SELECT issuer FROM sso_sessions WHERE subject=? AND host_session=?','artist-a','stable-test-session-000001').issuer,stable.issuer);
 const first=f.calls.length;assert.equal((await devClient.call('/api/session')).status,200);assert.equal(f.calls.at(-1).issuer,config.issuer);
 assert.equal((await stableClient.call('/api/session')).status,200);assert.equal(f.calls.at(-1).issuer,stable.issuer);assert.ok(f.calls.length>=first+2);
 f.live.set(`${stable.issuer}:artist-a`,{active:false});assert.equal((await stableClient.call('/api/projects')).status,401);assert.equal((await devClient.call('/api/session')).data.user.id,devUser);
 assert.deepEqual(f.app.store.get('SELECT * FROM projects WHERE id=?',p.data.project.id),before);
 const publicConfig=await devClient.call('/api/auth/config');assert.deepEqual(publicConfig.data.parentOrigins,runtime.parentOrigins);assert.equal(JSON.stringify(publicConfig.data).includes(stable.secret),false);
});

test('旧版双账号迁移保留作品、草稿、收藏与操作来源，平台停用覆盖两边',async t=>{
 const stable={...config,id:'stable',issuer:'art-stable-migration',audience:'orders-stable-migration',secret:'isolated-stable-migration-secret-01234567',parentOrigins:['https://stable-art.example.test'],introspectUrl:'https://stable-art.example.test/api/art-ai-stack/orderplatform/introspect'};
 const runtime={...config,parentOrigins:[...config.parentOrigins,...stable.parentOrigins],profiles:[{...config,id:'development'},stable]};
 const older='2026-10-01T00:00:00.000Z',newer='2026-10-02T00:00:00.000Z';
 const f=await fixture(t,runtime,s=>{
   for(const [id,stamp,issuer] of [['dev-member',older,config.issuer],['stable-member',newer,stable.issuer]]){
     s.run('INSERT INTO users VALUES(?,?,?,?,?,?,?)',id,id,'成员甲','sso:test','member',1,stamp);
     s.run('INSERT INTO identities VALUES(?,?,?,?,?,?)',issuer,'artist-a',id,stamp,stamp,'artist');
   }
   s.run('INSERT INTO projects(id,title,description,status,assignee_id,run_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)','stable-project','稳定版原有项目','迁移样例','PROCESSING','stable-member','stable-run',newer,newer);
   for(const [id,stamp] of [['dev-member',older],['stable-member',newer]]){
     s.run('INSERT INTO drafts VALUES(?,?,?,?,?)','stable-project',id,'stable-run',JSON.stringify({source:id}),stamp);
     s.run('INSERT INTO favorites VALUES(?,?)',id,'stable-project');
     s.run('INSERT INTO assets(id,project_id,user_id,name,storage,sha256,size,mime,width,height,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',`${id}-asset`,'stable-project',id,`${id}.png`,`${id}-storage`,'same-content',1,'image/png',1,1,stamp);
     s.recordActivity({id},{kind:'view',action:`历史浏览-${id}`,createdAt:stamp});
     s.audit({id},`历史操作-${id}`,'stable-project');
   }
   s.db.exec(`CREATE TABLE identities_legacy (issuer TEXT NOT NULL,subject TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id),
       created_at TEXT NOT NULL,updated_at TEXT NOT NULL,account_name TEXT NOT NULL DEFAULT '',PRIMARY KEY(issuer,subject),UNIQUE(user_id));
     INSERT INTO identities_legacy SELECT issuer,subject,user_id,created_at,updated_at,account_name FROM identities;
     DROP VIEW member_identities; DROP TABLE identities; ALTER TABLE identities_legacy RENAME TO identities;`);
 });
 const store=f.app.store,member=f.client(),admin=f.client();
 await member.call('/api/sso/exchange','POST',{ticket:ticket()});
 const owner=await admin.call('/api/sso/exchange','POST',{ticket:ticket({userId:'owner'})});assert.equal(owner.status,200);
 assert.equal((await member.call('/api/projects/stable-project')).data.project.assigneeId,'dev-member');
 assert.deepEqual((await member.call('/api/projects/stable-project/draft')).data.draft,{source:'stable-member'});
 assert.deepEqual((await member.call('/api/projects')).data.favorites,['stable-project']);
 assert.equal(store.get('SELECT count(*) AS n FROM assets').n,2);
 assert.equal(store.get('SELECT count(*) AS n FROM drafts').n,2);
 assert.deepEqual(store.all('PRAGMA foreign_key_check'),[]);
 assert.equal(store.get("SELECT count(*) AS n FROM activity_events WHERE latest_view=1 AND actor_id='dev-member'").n,1);
 const actors=await admin.call('/api/admin/records/accounts');assert.equal(actors.data.accounts.filter(a=>a.subject==='artist-a').length,1);
 const ops=(await admin.call('/api/admin/records?actorId=dev-member&kind=operation')).data.records;
 assert.deepEqual(new Set(ops.map(row=>row.issuer)),new Set([config.issuer,stable.issuer]));
 assert.equal((await admin.call('/api/admin/users/dev-member','PATCH',{active:false})).status,200);
 const stableTicket=()=>{const time=Math.floor(Date.now()/1000),encoded=Buffer.from(JSON.stringify({iss:stable.issuer,aud:stable.audience,entryId:stable.entryId,userId:'artist-a',sessionId:'stable-test-session-000001',iat:time,exp:time+60,jti:randomUUID()})).toString('base64url');return `${encoded}.${createHmac('sha256',stable.secret).update(encoded).digest('base64url')}`};
 assert.equal((await f.client().call('/api/sso/exchange','POST',{ticket:stableTicket(),parentOrigin:stable.parentOrigins[0]})).status,403);
 assert.equal((await admin.call('/api/admin/users/dev-member','PATCH',{active:true})).status,200);
 assert.equal((await f.client().call('/api/sso/exchange','POST',{ticket:stableTicket(),parentOrigin:stable.parentOrigins[0]})).data.user.id,'dev-member');
});
