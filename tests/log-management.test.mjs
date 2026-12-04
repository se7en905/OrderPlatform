import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createPlatform } from '../lib/platform.mjs';
import { createLogManagementAPI } from '../lib/log-management.mjs';
import { Store, check } from '../lib/store.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const password='isolated-log-management-password-2026';
async function fixture(t){
  const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-records-'));let port=0;
  const app=await createPlatform({projectRoot:root,dataDir:dir,getPort:()=>port,transport:()=>{throw Error('记录管理不得连接来源')}});
  const server=createServer(app.handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));port=server.address().port;
  const origin=`http://127.0.0.1:${port}`;
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));app.close();await fs.rm(dir,{recursive:true,force:true})});
  function client(){let cookie='',csrf='';return {async call(url,method='GET',data,extra={}){
    const headers={Connection:'close',Origin:origin,'X-OrderPlatform':'1',...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{}),...extra};
    if(data!==undefined)headers['Content-Type']='application/json';
    const response=await fetch(origin+url,{method,headers,body:data===undefined?undefined:JSON.stringify(data)}),payload=await response.json();
    if(response.headers.get('set-cookie'))cookie=response.headers.get('set-cookie').split(';')[0];if(payload.csrf)csrf=payload.csrf;
    return {status:response.status,data:payload};
  }}}
  const admin=client(),user=await admin.call('/api/setup','POST',{username:'owner',name:'隔离测试管理员',password});assert.equal(user.status,200);
  const store=app.store,actor=store.get("SELECT * FROM users WHERE username='owner'");
  const preview=body=>admin.call('/api/admin/records/preview','POST',body);
  const execute=p=>admin.call('/api/admin/records/delete','POST',{confirmationToken:p.confirmationToken,confirm:true});
  return {app,store,dir,client,admin,actor,preview,execute};
}
function observe(store,source='source-test'){
  store.run("INSERT INTO sources(id,name,endpoint,secret,config_json,last_sync,created_at,tools_json,enabled) VALUES(?,?,?,?,?,?,?,?,?)",source,'隔离来源','https://source.example.test/mcp','not-a-real-token','{}','2026-11-26T00:00:00.000Z','2026-11-26T00:00:00.000Z','[{"name":"example"}]',1);
  for(const kind of ['test','sync'])store.run('INSERT INTO source_observations VALUES(?,?,?,?,?)',source,kind,'succeeded','{"read":1}','2026-11-26T00:00:00.000Z');
}
test('记录管理继承管理员权限、CSRF，预览不写数据库，拒绝任意表名与非法参数',async t=>{
  const f=await fixture(t),member=f.client(),anonymous=f.client();
  await f.admin.call('/api/admin/users','POST',{username:'artist',name:'测试成员',password,role:'member'});await member.call('/api/login','POST',{username:'artist',password});
  for(const [url,method,body] of [['/api/admin/records','GET'],['/api/admin/records/preview','POST',{}],['/api/admin/records/delete','POST',{}]]){
    assert.equal((await anonymous.call(url,method,body)).status,401);assert.equal((await member.call(url,method,body)).status,403);
  }
  assert.equal((await f.admin.call('/api/admin/records/preview','POST',{}, {'X-CSRF-Token':'wrong'})).status,403);
  const before={audit:f.store.all('SELECT * FROM audit'),events:f.store.all('SELECT * FROM activity_events')};
  const p=await f.preview({filter:{scope:'logs'}});assert.equal(p.status,200,JSON.stringify(p.data));assert.ok(p.data.total>0);
  assert.deepEqual(f.store.all('SELECT * FROM audit'),before.audit);assert.deepEqual(f.store.all('SELECT * FROM activity_events'),before.events);
  for(const body of [{table:'projects'},{filter:{scope:'projects'}},{filter:{from:'yesterday'}},{filter:{from:'2026-11-27T00:00:00.000Z',to:'2026-11-26T00:00:00.000Z'}},{selection:[{type:'audit',id:'1;DELETE'}]},{selection:[]},{selection:[{type:'activity',id:1},{type:'activity',id:1}]}])assert.equal((await f.preview(body)).status,400);
  assert.equal((await f.admin.call('/api/admin/records?table=projects')).status,400);
  assert.equal((await f.preview({filter:{q:"'; DELETE FROM projects; --"}})).status,409);
});

test('操作账号列表仅管理员可读；同名账号按稳定标识筛选和删除，可叠加时间范围',async t=>{
  const f=await fixture(t),s=f.store,users=[];
  for(const username of ['same-a','same-b']){const r=await f.admin.call('/api/admin/users','POST',{username,name:'同名成员',password,role:'member'});assert.equal(r.status,201);users.push(r.data.user)}
  const [a,b]=users;
  for(const u of users){s.recordActivity(u,{kind:'view',action:'同名账号的页面访问',createdAt:'2026-11-26T10:00:00.000Z'});s.audit(u,'同名账号的业务操作',null)}
  s.recordActivity(a,{kind:'operation',action:'时间范围之外',createdAt:'2026-11-25T10:00:00.000Z'});
  const legacy=s.run('INSERT INTO audit(actor_id,action,project_id,detail,created_at) VALUES(?,?,?,?,?)',a.id,'旧账号操作',null,'保留真实来源明细','2026-11-26T10:00:00.000Z');
  const accounts=await f.admin.call('/api/admin/records/accounts');assert.equal(accounts.status,200);assert.equal(accounts.data.accounts.filter(u=>u.name==='同名成员').length,2);
  assert.equal(JSON.stringify(accounts.data).includes('password'),false);assert.equal((await f.client().call('/api/admin/records/accounts')).status,401);
  const member=f.client();await member.call('/api/login','POST',{username:'same-a',password});assert.equal((await member.call('/api/admin/records/accounts')).status,403);
  const filter={scope:'logs',actorId:a.id,from:'2026-11-26T00:00:00.000Z',to:'2026-11-26T23:59:59.999Z'};
  const list=await f.admin.call('/api/admin/records?'+new URLSearchParams(filter));assert.equal(list.data.records.length,2);assert.ok(list.data.records.every(r=>r.actorId===a.id));
  const otherBefore=s.all('SELECT * FROM activity_events WHERE actor_id=?',b.id),auditBefore=s.all('SELECT * FROM audit WHERE actor_id=?',b.id);
  const p=await f.preview({filter});assert.equal(p.status,200);assert.equal(p.data.actorLabel,'同名成员（same-a）');assert.equal(p.data.total,2);assert.equal((await f.execute(p.data)).status,200);
  assert.deepEqual(s.all('SELECT * FROM activity_events WHERE actor_id=?',b.id),otherBefore);assert.deepEqual(s.all('SELECT * FROM audit WHERE actor_id=?',b.id),auditBefore);
  assert.equal(s.get('SELECT * FROM audit WHERE id=?',Number(legacy.lastInsertRowid)),undefined);assert.ok(s.get("SELECT * FROM activity_events WHERE actor_id=? AND action='时间范围之外'",a.id));
  assert.equal((await f.preview({filter:{actorId:'unknown-actor'}})).status,409);
  for(const actorId of [null,{},"x' OR 1=1 --",''])assert.equal((await f.preview({filter:{actorId}})).status,400);
  assert.equal((await f.preview({filter:{scope:'observations',actorId:a.id}})).status,400);
});

test('所选日志及其副本同步硬删除；业务表、编号、回执、反馈、作品文件和历史备份原样保留',async t=>{
  const f=await fixture(t),s=f.store;observe(s);
  const p=(await f.admin.call('/api/projects','POST',{title:'保留项目',description:'隔离业务保留测试'})).data.project;
  s.run('INSERT INTO delivery_batches(id,user_id,source_id,title,status,project_id,run_id,created_at) VALUES(?,?,?,?,?,?,?,?)','batch',f.actor.id,'source-test','保留编号批次','SENT',p.id,'run','2026-11-26T00:00:00.000Z');
  s.run('INSERT INTO batch_images(id,batch_id,code,name,size,mime,sha256,category,group_key,position,status,remote_url,width,height) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)','image','batch','OP-KEEP-001','保留.png',10,'image/png','hash','theme','wind',0,'UPLOADED','https://images.example.test/keep.png',100,100);
  s.run('INSERT INTO submissions VALUES(?,?,?,?,?,?,?,?,?)','receipt',p.id,f.actor.id,'run',1,'request-key','hash','SENT','2026-11-26T00:00:00.000Z');
  s.run('INSERT INTO feedback VALUES(?,?,?,?,?,?,?,?,?)','feedback',p.id,'receipt',f.actor.id,'confirmed','保留反馈','[]','source-key','2026-11-26T00:00:00.000Z');
  const keepTables=['projects','users','identities','sources','delivery_batches','batch_images','submissions','feedback','assets','attempts','jobs','notifications'];
  const before=Object.fromEntries(keepTables.map(table=>[table,s.all(`SELECT * FROM ${table}`)]));
  const backup=path.join(f.dir,'historical-backup.sqlite'),art=path.join(f.dir,'assets','keep.png');await fs.writeFile(backup,'历史备份不可改');await fs.writeFile(art,'保留作品原文件');
  s.audit(f.actor,'待删除操作',p.id,'仅日志');s.audit(f.actor,'不在范围内',p.id,'保留');
  const target=s.get("SELECT * FROM activity_events WHERE action='待删除操作'"),ref={type:'activity',id:target.id};
  const p1=await f.preview({filter:{scope:'logs'},selection:[ref]});assert.equal(p1.status,200,JSON.stringify(p1.data));assert.deepEqual(p1.data.counts,{activity:1,audit:1,observations:0});
  assert.equal((await f.admin.call('/api/admin/records/delete','POST',{confirmationToken:p1.data.confirmationToken,confirmation:'删除'})).status,400);
  assert.equal((await f.execute(p1.data)).status,200);assert.equal(s.get('SELECT * FROM activity_events WHERE id=?',target.id),undefined);assert.equal(s.get('SELECT * FROM audit WHERE id=?',target.audit_id),undefined);
  assert.ok(s.get("SELECT * FROM audit WHERE action='不在范围内'"));assert.equal((await f.execute(p1.data)).status,409);
  assert.equal(s.get("SELECT count(*) AS n FROM audit WHERE action='清理平台记录'").n,1);
  const recent=(await f.admin.call('/api/admin/records')).data.records;
  assert.ok(!recent.some(row=>row.action==='待删除操作'));
  assert.equal(recent.find(row=>row.action==='不在范围内').detail,'保留');
  assert.ok(!Object.hasOwn((await f.admin.call('/api/admin/overview')).data,'audit'));
  for(const table of keepTables)assert.deepEqual(s.all(`SELECT * FROM ${table}`),before[table],table);
  assert.equal(await fs.readFile(backup,'utf8'),'历史备份不可改');assert.equal(await fs.readFile(art,'utf8'),'保留作品原文件');
});

test('筛选删除覆盖所有页且只删除预览快照，新记录不被卷入；早期日志单独明确选择',async t=>{
  const f=await fixture(t),s=f.store;
  for(let i=0;i<55;i++)s.recordActivity(f.actor,{kind:'operation',action:'范围内页面访问',route:'market',createdAt:'2026-11-26T03:00:00.000Z'});
  const first=await f.admin.call('/api/admin/records?q=范围内');assert.equal(first.data.records.length,50);assert.equal(first.data.hasMore,true);
  assert.equal((await f.admin.call('/api/admin/records?q=范围内&page=2')).data.records.length,5);
  const p=await f.preview({filter:{scope:'logs',q:'范围内',from:'2026-11-26T00:00:00.000Z',to:'2026-11-26T23:59:59.000Z'}});assert.equal(p.data.total,55);
  s.recordActivity(f.actor,{kind:'operation',action:'范围内页面访问',createdAt:'2026-11-26T03:00:00.000Z'});
  assert.equal((await f.execute(p.data)).status,200);assert.equal(s.get("SELECT COUNT(*) AS n FROM activity_events WHERE action='范围内页面访问'").n,1);
  const old=s.run('INSERT INTO audit(actor_id,action,project_id,detail,created_at) VALUES(?,?,?,?,?)',f.actor.id,'旧版操作',null,'原始日志','2026-11-26T00:00:00.000Z');
  s.recordActivity(f.actor,{kind:'operation',action:'旧版操作',createdAt:'2026-11-26T00:00:00.000Z'});
  const list=await f.admin.call('/api/admin/records?q=旧版操作');assert.equal(list.data.records.length,2);assert.deepEqual(new Set(list.data.records.map(r=>r.type)),new Set(['activity','audit']));
  const legacy=await f.preview({filter:{scope:'logs',q:'旧版操作'},selection:[{type:'audit',id:Number(old.lastInsertRowid)}]});assert.equal(legacy.data.legacyUnlinked,1);assert.equal((await f.execute(legacy.data)).status,200);
  assert.equal(s.get("SELECT count(*) AS n FROM activity_events WHERE action='旧版操作'").n,1);
});

test('来源摘要更新使旧确认整体作废；仅删摘要不删来源能力和最后读取时间',async t=>{
  const f=await fixture(t),s=f.store;observe(s);const source=s.get("SELECT * FROM sources WHERE id='source-test'");
  const list=await f.admin.call('/api/admin/records?scope=observations');assert.equal(list.data.records.length,2);assert.equal(JSON.stringify(list.data).includes('detail_json'),false);
  const p=await f.preview({filter:{scope:'observations'}});assert.equal(p.data.counts.observations,2);
  s.run("UPDATE source_observations SET checked_at='2026-11-27T00:00:00.000Z',detail_json='{}' WHERE kind='sync'");
  assert.equal((await f.execute(p.data)).status,409);assert.equal(s.get('SELECT count(*) AS n FROM source_observations').n,2);
  const next=await f.preview({filter:{scope:'observations'}});assert.equal((await f.execute(next.data)).status,200);assert.equal(s.get('SELECT count(*) AS n FROM source_observations').n,0);assert.deepEqual(s.get("SELECT * FROM sources WHERE id='source-test'"),source);
});

test('确认绑定具体会话、禁止重放；所选行变更和新关联副本不会部分删除',async t=>{
  const f=await fixture(t),other=f.client();await other.call('/api/login','POST',{username:'owner',password});
  f.store.audit(f.actor,'同会话删除测试',null);
  const target=f.store.get("SELECT * FROM activity_events WHERE action='同会话删除测试'"),body={filter:{scope:'logs'},selection:[{type:'activity',id:target.id}]};
  const p=await f.preview(body);assert.equal((await other.call('/api/admin/records/delete','POST',{confirmationToken:p.data.confirmationToken,confirm:true})).status,403);
  f.store.run('UPDATE activity_events SET action=? WHERE id=?','已更新',target.id);assert.equal((await f.execute(p.data)).status,409);assert.ok(f.store.get('SELECT * FROM audit WHERE id=?',target.audit_id));
  const p2=await f.preview(body);f.store.recordActivity(f.actor,{kind:'operation',action:'新关联副本',auditId:target.audit_id});
  assert.equal((await f.execute(p2.data)).status,409);assert.ok(f.store.get('SELECT * FROM activity_events WHERE id=?',target.id));
  const p3=await f.preview(body),p4=await f.preview(body);assert.equal((await f.execute(p3.data)).status,409);assert.equal((await f.execute(p4.data)).status,200);
});

test('确认过期、条数上限和事务中故障：不删部分记录，失败确认不能重用',async t=>{
  const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-records-unit-')),store=new Store(dir);let time=Date.now();
  t.after(async()=>{store.close();await fs.rm(dir,{recursive:true,force:true})});
  const actor={id:'unit-admin',session_hash:'unit-session',role:'admin'};store.run('INSERT INTO users VALUES(?,?,?,?,?,?,?)',actor.id,'unit','测试管理员','sso:test','admin',1,new Date(time).toISOString());
  const api=createLogManagementAPI({store,requireAdmin:u=>check(u?.role==='admin','仅管理员',403),jsonBody:async req=>req.body,send:(res,status,body)=>Object.assign(res,{status,body}),auth:async()=>actor,clock:()=>time});
  const call=async(path,body)=>{const res={};try{await api({method:'POST',body},res,new URL(path,'http://localhost'),actor);return res}catch(e){return {status:e.status||500,body:{error:e.message}}}};
  const preview=()=>call('/api/admin/records/preview',{filter:{q:'上限测试'}}),execute=p=>call('/api/admin/records/delete',{confirmationToken:p.body.confirmationToken,confirm:true});
  store.recordActivity(actor,{kind:'operation',action:'上限测试'});const old=await preview();time+=120001;assert.equal((await execute(old)).status,409);
  store.recordActivity(actor,{kind:'operation',action:'上限测试'});
  store.db.exec("CREATE TRIGGER prevent_log_delete BEFORE DELETE ON activity_events WHEN old.id=2 BEGIN SELECT RAISE(ABORT,'test-only'); END;");
  const p=await preview();assert.equal((await execute(p)).status,500);assert.equal(store.get('SELECT count(*) AS n FROM activity_events').n,2);
  assert.equal((await execute(p)).status,409);store.db.exec('DROP TRIGGER prevent_log_delete');
  store.atomic(()=>{for(let i=0;i<4999;i++)store.recordActivity(actor,{kind:'operation',action:'上限测试'})});assert.equal((await preview()).status,413);assert.equal(store.get('SELECT count(*) AS n FROM activity_events').n,5001);
});

test('同一账号跨页面只更新最新浏览，业务操作与其他账号保留；预览后浏览变化使确认失效',async t=>{
  const f=await fixture(t),s=f.store,member=(await f.admin.call('/api/admin/users','POST',{username:'visit-other',name:'隔离测试管理员',password,role:'member'})).data.user;
  for(let i=0;i<200;i++)s.recordActivity(f.actor,{kind:'view',action:i%2?'浏览作品区':'浏览项目广场',route:i%2?'workspace':'market'});
  s.recordActivity(member,{kind:'view',action:'浏览项目广场',route:'market'});s.audit(f.actor,'保留实际操作一',null);s.audit(f.actor,'保留实际操作二',null);
  assert.equal(s.get("SELECT count(*) AS n FROM activity_events WHERE kind='view'").n,2);
  const filter={actorId:f.actor.id,kind:'view'},p=await f.preview({filter});assert.equal(p.data.total,1);
  s.recordActivity(f.actor,{kind:'view',action:'浏览我的项目',route:'mine'});
  assert.equal((await f.execute(p.data)).status,409);
  const list=(await f.admin.call('/api/admin/records?'+new URLSearchParams(filter))).data;assert.equal(list.records.length,1);assert.equal(list.records[0].action,'浏览我的项目');
  assert.equal(s.get("SELECT count(*) AS n FROM audit WHERE action LIKE '保留实际操作%'").n,2);
  const next=await f.preview({filter});
  for(const confirm of [undefined,false,'true',1])assert.equal((await f.admin.call('/api/admin/records/delete','POST',{confirmationToken:next.data.confirmationToken,...(confirm===undefined?{}:{confirm})})).status,400);
  assert.equal((await f.execute(next.data)).status,200);assert.equal(s.get("SELECT count(*) AS n FROM activity_events WHERE kind='view' AND actor_id=?",member.id).n,1);
});

test('旧浏览折叠而不自动删除，按范围清理包含实际旧条数；删除最新项不复活旧浏览',async t=>{
  const f=await fixture(t),s=f.store;
  s.recordActivity(f.actor,{kind:'view',action:'当前浏览',route:'market',createdAt:'2026-11-28T00:00:00.000Z'});
  const head=s.get("SELECT * FROM activity_events WHERE kind='view'");
  for(let i=0;i<3;i++)s.run(`INSERT INTO activity_events(actor_id,identity_source,issuer,subject,display_name,kind,action,route,project_title,created_at,account_name) VALUES(?,'local','','owner','隔离测试管理员','view','旧浏览','mine','','2026-11-25T00:00:00.000Z','owner')`,f.actor.id);
  const list=(await f.admin.call('/api/admin/records?kind=view')).data;assert.equal(list.records.length,1);assert.equal(list.hiddenViews,3);
  assert.equal(s.get("SELECT count(*) AS n FROM activity_events WHERE kind='view'").n,4);
  const selected=await f.preview({filter:{kind:'view'},selection:[{type:'activity',id:head.id}]});assert.equal((await f.execute(selected.data)).status,200);
  assert.equal((await f.admin.call('/api/admin/records?kind=view')).data.records.length,0);
  const onlyOld=(await f.admin.call('/api/admin/records?kind=view&to=2026-11-25T23%3A59%3A59.999Z')).data;assert.equal(onlyOld.hiddenViews,3);assert.equal(onlyOld.records.length,0);
  const p=await f.preview({filter:{kind:'view'}});assert.equal(p.data.total,3);assert.equal(p.data.hiddenViews,3);assert.equal((await f.execute(p.data)).status,200);
  assert.equal(s.get("SELECT count(*) AS n FROM activity_events WHERE kind='view'").n,0);
});

test('浏览合并升级只标记旧库最新项，不清理历史内容；重启后不会将已折叠记录重新标为最新',async t=>{
  const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-visit-migration-'));let s=new Store(dir);t.after(async()=>{s.close();await fs.rm(dir,{recursive:true,force:true})});
  s.run("INSERT INTO users VALUES('legacy','legacy','原账号','not-a-password','member',1,'2026-11-25T00:00:00.000Z')");
  s.db.exec('DROP INDEX activity_latest_view; ALTER TABLE activity_events DROP COLUMN latest_view;');
  for(let i=0;i<3;i++)s.run("INSERT INTO activity_events(actor_id,identity_source,issuer,subject,display_name,kind,action,route,project_title,created_at,account_name) VALUES('legacy','local','','legacy','原账号','view',?,'mine','','2026-11-25T00:00:00.000Z','legacy')",`旧浏览${i}`);
  const before=s.all('SELECT * FROM activity_events').map(r=>({...r}));s.close();s=new Store(dir);
  assert.deepEqual(s.all('SELECT * FROM activity_events').map(({latest_view,...r})=>r),before);assert.equal(s.get('SELECT count(*) AS n FROM activity_events WHERE latest_view=1').n,1);
  s.run('DELETE FROM activity_events WHERE latest_view=1');s.close();s=new Store(dir);assert.equal(s.get('SELECT count(*) AS n FROM activity_events WHERE latest_view=1').n,0);assert.equal(s.get('SELECT count(*) AS n FROM activity_events').n,2);
});
