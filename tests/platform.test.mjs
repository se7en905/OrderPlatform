import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createPlatform } from '../lib/platform.mjs';
import { inspectImage } from '../lib/images.mjs';
import { validateEndpoint, configOf, MCP, taskRequirements, streamedFileJSON } from '../lib/mcp.mjs';
import { checkDeployment } from '../scripts/check-deployment.mjs';
import { Problem } from '../lib/store.mjs';
import { saveSourceFeedbackRecord } from '../lib/feedback.mjs';
import { deliveryCapacity } from '../lib/delivery-groups.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const password='test-only-strong-password-2026';
async function fixture(t,options={}){
 const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-test-'));let port=0;
 const resources=path.join(dir,'resources');await fs.cp(path.join(root,'work/resource-root'),resources,{recursive:true});
 const {prepare,...platformOptions}=options;await prepare?.({dir,resources});
 const app=await createPlatform({projectRoot:root,dataDir:dir,resourceRoot:resources,getPort:()=>port,...platformOptions});
 const server=createServer(app.handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));port=server.address().port;const base=`http://127.0.0.1:${port}`;
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));app.close();await fs.rm(dir,{recursive:true,force:true})});
 function client(){let cookie='',csrf='';return {async call(url,method='GET',data,extra={}){const headers={'Connection':'close','X-OrderPlatform':'1',Origin:base,...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{}),...extra};let body;if(data!==undefined){if(Buffer.isBuffer(data)){body=data}else{body=JSON.stringify(data);headers['Content-Type']='application/json'}}const response=await fetch(base+url,{method,headers,body,redirect:'manual'});const contentType=response.headers.get('content-type')||'';const result=contentType.includes('application/json')?await response.json():await response.arrayBuffer();const set=response.headers.get('set-cookie');if(set)cookie=set.split(';')[0];if(result.csrf)csrf=result.csrf;return {status:response.status,data:result,headers:response.headers}},get csrf(){return csrf},get cookie(){return cookie}}}
 const admin=client();assert.equal((await admin.call('/api/setup','POST',{username:'owner',name:'测试管理员',password})).status,200);
 async function member(username){const r=await admin.call('/api/admin/users','POST',{username,name:`测试成员 ${username}`,password,role:'member'});assert.equal(r.status,201);const c=client();assert.equal((await c.call('/api/login','POST',{username,password})).status,200);return {client:c,user:r.data.user}}
 async function project(overrides={}){const r=await admin.call('/api/projects','POST',{title:'测试麻将组图',description:'测试任务要求，非真实外部项目。',requiredTheme:1,requiredListing:1,minWidth:10,minHeight:10,resourcePath:'demo',...overrides});assert.equal(r.status,201,JSON.stringify(r.data));return r.data.project}
 return {app,admin,member,project,client,base,dir,resources};
}
async function exampleFiles(){const files=[['demo/主题图/海盐蓝-主题封面.png','主题.png'],['demo/展示图/雾金-展示成品.png','展示.png']];return Promise.all(files.map(async([p,name])=>({bytes:await fs.readFile(path.join(root,'work/resource-root',p)),name})))}
async function upload(c,p,file){const r=await c.call(`/api/projects/${p.id}/uploads`,'POST',file.bytes,{'Content-Type':'image/png','X-File-Name':encodeURIComponent(file.name)});assert.ok([200,201].includes(r.status),JSON.stringify(r.data));return r.data.asset}

test('发布锁暂停新写入与定时读取，健康接口可核对发布编号，移除锁后恢复',async t=>{
 const folder=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-maintenance-'));
 t.after(()=>fs.rm(folder,{recursive:true,force:true}));
 const maintenanceFile=path.join(folder,'reload.lock');
 const release={id:'0.3.0-test-release',version:'0.3.0',frontendDigest:'test-digest'};
 const f=await fixture(t,{maintenanceFile,release});
 assert.equal((await f.client().call('/api/health')).data.releaseId,release.id);
 await fs.writeFile(maintenanceFile,'testing');
 const response=await f.admin.call('/api/projects','POST',{title:'维护期间不新增'});
 assert.equal(response.status,503);assert.equal(response.data.code,'PLATFORM_MAINTENANCE');
 assert.equal((await f.admin.call('/api/projects')).status,200);
 const health=(await f.client().call('/api/health')).data;
 assert.equal(health.maintenance,true);assert.equal(health.draining,false);
 await fs.unlink(maintenanceFile);
 assert.equal((await f.client().call('/api/health')).data.maintenance,false);
 await f.project();
});

test('共享作品目录按一级文件夹展示，获准成员共用、图片只读流式预览且不写平台文件，拒绝越权路径',async t=>{
 const f=await fixture(t,{transport:()=>{throw Error('预览不能调用MCP')}}),member=await f.member('shared-reader');
 assert.equal((await f.client().call('/api/workspace/shared/config')).status,401);
 assert.equal((await member.client.call('/api/workspace/shared/config','PUT',{path:'demo'})).status,403);
 assert.equal((await f.admin.call('/api/workspace/shared/config','PUT',{path:'demo'},{'X-CSRF-Token':'wrong'})).status,403);
 const config=await f.admin.call('/api/workspace/shared/config','PUT',{path:path.join(f.resources,'demo')});assert.equal(config.status,200,JSON.stringify(config.data));const revision=config.data.revision;
 const publicConfig=(await member.client.call('/api/workspace/shared/config')).data;assert.equal(publicConfig.configured,true);assert.ok(!JSON.stringify(publicConfig).includes(f.resources));assert.equal(publicConfig.path,undefined);
 const query=`?revision=${revision}`,list=await member.client.call('/api/workspace/shared/works'+query);assert.equal(list.status,200,JSON.stringify(list.data));assert.equal(list.data.works.length,3);assert.ok(list.data.works.every(w=>w.name&&w.cover?.previewUrl));
 const work=list.data.works[0],images=await member.client.call('/api/workspace/shared/images'+query+'&work='+encodeURIComponent(work.name));assert.equal(images.status,200);const image=images.data.images[0],bytes=await member.client.call(image.previewUrl);assert.equal(bytes.status,200);assert.match(bytes.headers.get('cache-control'),/no-store/);assert.equal(bytes.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(bytes.data),await fs.readFile(path.join(f.resources,'demo',image.path)));
 assert.equal((await f.client().call(image.previewUrl)).status,401);
 assert.equal((await member.client.call('/api/workspace/shared/image'+query+'&file=..%2Fprivate.png&version=1')).status,400);
 assert.equal((await member.client.call('/api/workspace/shared/image'+query+'&file='+encodeURIComponent(image.path)+'&version=wrong')).status,409);
 await fs.writeFile(path.join(f.dir,'outside.png'),Buffer.from(bytes.data));await fs.symlink(path.join(f.dir,'outside.png'),path.join(f.resources,'demo','主题图','逃逸.png'));
 assert.equal((await member.client.call('/api/workspace/shared/image'+query+'&file='+encodeURIComponent('主题图/逃逸.png')+'&version=1')).status,403);
 const before=f.app.store.get('SELECT * FROM workspace_shared_directory');
 for(const bad of ['/etc','../','\\\\unknown\\share','smb://user:secret@host/share','default:.hidden'])assert.ok([400,403].includes((await f.admin.call('/api/workspace/shared/config','PUT',{path:bad})).status),bad);
 assert.deepEqual(f.app.store.get('SELECT * FROM workspace_shared_directory'),before);
 assert.deepEqual(await fs.readdir(path.join(f.dir,'assets')),[]);assert.equal(f.app.store.get('SELECT count(*) AS n FROM assets').n,0);
 assert.equal((await f.admin.call('/api/workspace/shared/config','PUT',{path:'default:demo'})).status,200);assert.equal((await member.client.call(image.previewUrl)).status,409);
 assert.ok(!JSON.stringify(f.app.store.all("SELECT * FROM audit WHERE action='设置作品共享目录'")).includes(f.resources));
});

test('共享作品递归读取多个子目录的支持图片，两个成员看到同一共享内容但无权配置；不创建作品或上传',async t=>{
 const f=await fixture(t,{transport:()=>{throw Error('此测试不应访问外部来源')}}),a=await f.member('shared-one'),b=await f.member('shared-two');
 const nested=path.join(f.resources,'demo','主题图','子目录','更深一层');await fs.mkdir(nested,{recursive:true});
 await fs.copyFile(path.join(f.resources,'demo','主题图','海盐蓝-主题封面.png'),path.join(nested,'深层图.png'));
 await fs.writeFile(path.join(nested,'不支持.psd'),'isolated-only');
 const {data:c}=await f.admin.call('/api/workspace/shared/config','PUT',{path:'default:demo'});
 const url=`/api/workspace/shared/images?revision=${c.revision}&work=${encodeURIComponent('主题图')}`;
 const one=await a.client.call(url),two=await b.client.call(url);assert.equal(one.status,200);assert.deepEqual(one.data,two.data);
 assert.ok(one.data.images.some(image=>image.path==='主题图/子目录/更深一层/深层图.png'));assert.ok(one.data.images.every(image=>!image.path.endsWith('.psd')));
 assert.equal((await b.client.call('/api/workspace/shared/config','PUT',{path:'default:demo'})).status,403);
 assert.equal((await f.client().call(url)).status,401);
 assert.equal(f.app.store.get('SELECT count(*) AS n FROM delivery_batches').n,0);assert.equal(f.app.store.get('SELECT count(*) AS n FROM assets').n,0);
});

test('共享路径精确别名同时识别Windows UNC与Mac SMB；正式交付前不发送共享原图',async t=>{
 const mock=remoteTransport(),f=await fixture(t,{transport:mock.transport,prepare:async({dir,resources})=>fs.writeFile(path.join(dir,'shared-resources.json'),JSON.stringify({roots:[{id:'art',label:'测试共享盘',path:path.join(resources,'demo'),aliases:['\\\\files.example.test\\art','smb://files.example.test/art']}]}))}),member=await f.member('shared-maker');
 for(const input of ['\\\\files.example.test\\art','smb://files.example.test/art'])assert.equal((await f.admin.call('/api/workspace/shared/config','PUT',{path:input})).status,200,input);
 assert.equal((await f.admin.call('/api/workspace/shared/config','PUT',{path:'\\\\files.example.test\\art\\..\\private'})).status,400);
 const c=(await member.client.call('/api/workspace/shared/config')).data,images=(await member.client.call(`/api/workspace/shared/images?revision=${c.revision}&work=${encodeURIComponent('主题图')}`)).data.images;
 const image=images[0],buffer=Buffer.from((await member.client.call(image.previewUrl)).data);
 const created=await f.admin.call('/api/admin/sources','POST',{name:'共享预上传隔离来源',endpoint:'https://tasks.example.com/mcp',credential:'isolated-test-secret',config:{}}),sid=created.data.source.id;
 await f.admin.call(`/api/admin/sources/${sid}/test`,'POST',{confirm:true});await f.admin.call(`/api/admin/sources/${sid}`,'PATCH',{enabled:true});
 assert.equal(mock.calls.filter(c=>c.params?.name==='file_upload').length,0);
 assert.ok(buffer.length>0);
 const oldUpload=await member.client.call('/api/batches/legacy/images/image','POST',buffer,{'Content-Type':image.file.type});
 assert.equal(oldUpload.status,410);assert.equal(mock.calls.filter(c=>c.params?.name==='file_upload').length,0);
 assert.deepEqual(await fs.readdir(path.join(f.dir,'assets')),[]);
});

test('真实内部业务闭环：账号、项目、承接、草稿、上传、版本、反馈与重复提交',async t=>{
 const f=await fixture(t),m=await f.member('artist'),p=await f.project(),c=m.client;
 assert.equal((await c.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true})).status,200);
 const progress=await c.call(`/api/projects/${p.id}/progress`,'POST',{progress:45});assert.equal(progress.data.project.progress,45);
 const draft={mode:'local',rootName:'测试成品',entries:[{path:'主题.png',name:'主题.png',category:'theme',size:100,modifiedAt:'2026-11-27T00:00:00.000Z',order:0}]};assert.equal((await c.call(`/api/projects/${p.id}/draft`,'PUT',draft)).status,200);assert.deepEqual((await c.call(`/api/projects/${p.id}/draft`)).data.draft,draft);
 const files=await exampleFiles(),theme=await upload(c,p,files[0]),listing=await upload(c,p,files[1]);const assets=[{id:theme.id,category:'theme'},{id:listing.id,category:'listing'}];
 const submit=await c.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'request-1',assets});assert.equal(submit.status,201,JSON.stringify(submit.data));assert.equal(submit.data.project.status,'SUBMITTED');assert.equal(submit.data.submission.version,1);
 assert.equal((await c.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'request-1',assets})).data.submission.id,submit.data.submission.id);
 assert.equal((await c.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'request-1',assets:[...assets].reverse()})).status,409);
 assert.equal((await c.call(`/api/assets/${theme.id}`)).status,200);
 const feedback=await f.admin.call(`/api/projects/${p.id}/feedback`,'POST',{submissionId:submit.data.submission.id,decision:'revision',message:'请调整展示图背景。',ratings:[{assetId:listing.id,rating:'dislike',note:'背景需要统一'}]});assert.equal(feedback.status,200,JSON.stringify(feedback.data));assert.equal(feedback.data.project.status,'CHANGES_REQUESTED');assert.equal(feedback.data.feedback[0].ratings[0].assetId,listing.id);
 const sub2=await c.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'request-2',assets});assert.equal(sub2.status,201);assert.equal(sub2.data.submission.version,2);
 assert.equal((await f.admin.call(`/api/projects/${p.id}/feedback`,'POST',{submissionId:submit.data.submission.id,decision:'confirmed',message:'旧版不能覆盖新版',ratings:[]})).status,409);
 const done=await f.admin.call(`/api/projects/${p.id}/feedback`,'POST',{submissionId:sub2.data.submission.id,decision:'confirmed',message:'本次作品已确认。',ratings:[{assetId:theme.id,rating:'like',note:''}]});assert.equal(done.status,200);assert.equal(done.data.project.status,'COMPLETED');assert.equal((await c.call(`/api/projects/${p.id}/progress`,'POST',{progress:80})).status,409);
 assert.ok((await c.call('/api/notifications')).data.notifications.length>=3);
});

test('并发承接互斥、项目与图片越权拦截',async t=>{
 const f=await fixture(t),a=await f.member('artist-a'),b=await f.member('artist-b'),p=await f.project();
 const results=await Promise.all([a.client,b.client].map(c=>c.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true})));assert.equal(results.filter(r=>r.status===200).length,1);assert.ok(results.filter(r=>r.status!==200).every(r=>[403,409].includes(r.status)));
 const winner=results[0].status===200?a:b,other=winner===a?b:a;
 assert.equal((await other.client.call(`/api/projects/${p.id}`)).status,403);
 assert.equal((await other.client.call(`/api/projects/${p.id}/draft`)).status,403);
 const asset=await upload(winner.client,p,(await exampleFiles())[0]);assert.equal((await other.client.call(`/api/assets/${asset.id}`)).status,403);
 assert.equal((await other.client.call(`/api/projects/${p.id}/progress`,'POST',{progress:90})).status,403);
 assert.equal((await other.client.call('/api/admin/users')).status,403);
});

test('广场公布其他成员的接单摘要，制作资料与未发布及归档项目仍受权限保护',async t=>{
 const f=await fixture(t,{transport:()=>{throw Error('禁止真实来源调用')}}),a=await f.member('summary-owner'),b=await f.member('summary-reader');
 const p=await f.project({title:'公开接单状态',description:'制作内部要求'}),draft=await f.project({publish:false});
 assert.equal((await a.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true})).status,200);
 const asset=await upload(a.client,p,(await exampleFiles())[0]);
 for(const status of ['CLAIM_PENDING','PROCESSING','CHANGES_REQUESTED','SUBMITTING','SUBMITTED','COMPLETED','FAILED','NEEDS_ATTENTION']){
  f.app.store.run('UPDATE projects SET status=? WHERE id=?',status,p.id);
  const list=(await b.client.call('/api/projects')).data.projects,summary=list.find(x=>x.id===p.id);
  assert.equal(summary.status,status);assert.equal(summary.assigneeName,a.user.name);assert.equal(summary.summaryOnly,true);
  assert.deepEqual(Object.keys(summary).sort(),['id','title','category','status','statusName','assigneeName','createdAt','updatedAt','requirements','summaryOnly'].sort());
  assert.deepEqual(summary.requirements,{media:[]});assert.ok(!list.some(x=>x.id===draft.id));
 }
 assert.equal((await b.client.call(`/api/projects/${p.id}`)).status,403);
 assert.equal((await b.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true})).status,403);
 assert.equal((await b.client.call(`/api/projects/${p.id}/draft`)).status,403);
 assert.equal((await b.client.call(`/api/assets/${asset.id}`)).status,403);
 assert.equal((await b.client.call(`/api/resources?projectId=${p.id}`)).status,403);
 const own=(await a.client.call('/api/projects')).data.projects.find(x=>x.id===p.id);assert.equal(own.assigneeId,a.user.id);assert.ok(!own.summaryOnly);
 assert.equal((await f.client().call('/api/projects')).status,401);
});

test('归档保留作品与制作记录，管理员可查全部、成员仅查本人，归档访问正常留痕',async t=>{
 const f=await fixture(t,{transport:()=>{throw Error('归档不得调用来源')}}),a=await f.member('archive-owner'),b=await f.member('archive-reader'),p=await f.project();
 await a.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 const asset=await upload(a.client,p,(await exampleFiles())[0]);
 assert.equal((await f.admin.call(`/api/projects/${p.id}/archive`,'POST',{})).status,409);
 await a.client.call(`/api/projects/${p.id}/terminate`,'POST',{confirm:true,reason:'隔离归档验证'});
 assert.equal((await a.client.call(`/api/projects/${p.id}/archive`,'POST',{})).status,403);
 assert.equal((await f.admin.call(`/api/projects/${p.id}/archive`,'POST',{}, {'X-CSRF-Token':'wrong'})).status,403);
 assert.equal((await f.admin.call(`/api/projects/${p.id}/archive`,'POST',{})).status,200);
 assert.equal((await f.admin.call(`/api/projects/${p.id}/archive`,'POST',{})).status,409);
 const draft=await f.project({publish:false});await f.admin.call(`/api/projects/${draft.id}/archive`,'POST',{});
 const adminList=(await f.admin.call('/api/projects')).data.projects.filter(x=>x.status==='ARCHIVED');assert.equal(adminList.length,2);
 const ownList=(await a.client.call('/api/projects')).data.projects.filter(x=>x.status==='ARCHIVED');assert.deepEqual(ownList.map(x=>x.id),[p.id]);
 assert.equal((await b.client.call('/api/projects')).data.projects.filter(x=>x.status==='ARCHIVED').length,0);
 const detail=await a.client.call(`/api/projects/${p.id}`);assert.equal(detail.status,200);assert.equal(detail.data.project.status,'ARCHIVED');assert.equal(detail.data.project.assigneeId,a.user.id);
 assert.equal((await a.client.call(`/api/assets/${asset.id}`)).status,200);assert.equal(f.app.store.get('SELECT COUNT(*) n FROM attempts WHERE project_id=?',p.id).n,1);
 assert.equal((await a.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true})).status,409);
 assert.equal((await a.client.call('/api/activity/visit','POST',{route:'archived'})).status,201);
});

test('归档恢复按快照往返，不将完成和终止变成待承接；拒绝越权、无确认及旧归档猜测',async t=>{
 const f=await fixture(t,{transport:()=>{throw Error('恢复归档不得连接来源')}}),a=await f.member('restore-user');
 for(const status of ['OPEN','DRAFT','COMPLETED','FAILED']){
  const p=await f.project();f.app.store.run('UPDATE projects SET status=? WHERE id=?',status,p.id);
  for(let round=0;round<2;round++){
   assert.equal((await f.admin.call(`/api/projects/${p.id}/archive`,'POST',{})).status,200);
   assert.equal((await f.admin.call(`/api/projects/${p.id}`)).data.project.archivePreviousStatus,status);
   assert.equal((await a.client.call(`/api/projects/${p.id}/restore`,'POST',{confirm:true})).status,403);
   assert.equal((await f.admin.call(`/api/projects/${p.id}/restore`,'POST',{})).status,400);
   assert.equal((await f.admin.call(`/api/projects/${p.id}/restore`,'POST',{confirm:true},{'X-CSRF-Token':'bad'})).status,403);
   const restored=await f.admin.call(`/api/projects/${p.id}/restore`,'POST',{confirm:true});assert.equal(restored.status,200);assert.equal(restored.data.project.status,status);
   assert.equal((await f.admin.call(`/api/projects/${p.id}/restore`,'POST',{confirm:true})).status,409);
  }
 }
 const legacy=await f.project();f.app.store.run("UPDATE projects SET status='ARCHIVED' WHERE id=?",legacy.id);
 assert.equal((await f.admin.call(`/api/projects/${legacy.id}/restore`,'POST',{confirm:true})).status,409);
});

test('A取消后B可重新接单，处理窗口更换，旧草稿作品反馈隔离且管理员仍可查历史',async t=>{
 const f=await fixture(t),a=await f.member('release-a'),b=await f.member('release-b'),p=await f.project();
 const first=(await a.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true})).data.project;
 await a.client.call(`/api/projects/${p.id}/draft`,'PUT',{rootName:'A的目录',entries:[{path:'a.png',name:'a.png',category:'theme',size:10}]});
 const [one,two]=await exampleFiles(),img1=await upload(a.client,p,one),img2=await upload(a.client,p,two);
 const sub=(await a.client.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'a-version',assets:[{id:img1.id,category:'theme'},{id:img2.id,category:'listing'}]})).data.submission;
 await f.admin.call(`/api/projects/${p.id}/feedback`,'POST',{submissionId:sub.id,decision:'revision',message:'A的作品调整意见',ratings:[]});
 assert.equal((await b.client.call(`/api/projects/${p.id}/release`,'POST',{confirm:true})).status,403);
 assert.equal((await a.client.call(`/api/projects/${p.id}/release`,'POST',{})).status,400);
 const released=await a.client.call(`/api/projects/${p.id}/release`,'POST',{confirm:true});assert.equal(released.status,200);assert.equal(released.data.pending,false);assert.equal(released.data.project.status,'OPEN');assert.equal(released.data.project.assigneeId,null);assert.equal(released.data.project.runId,null);
 assert.equal((await a.client.call(`/api/projects/${p.id}/release`,'POST',{confirm:true})).status,403);
 const next=await b.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});assert.equal(next.status,200);assert.notEqual(next.data.project.runId,first.runId);assert.equal(next.data.project.assigneeId,b.user.id);
 assert.equal((await b.client.call(`/api/projects/${p.id}/draft`)).data.draft,null);
 const detail=(await b.client.call(`/api/projects/${p.id}`)).data;assert.deepEqual(detail.submissions,[]);assert.deepEqual(detail.feedback,[]);assert.deepEqual(detail.batches,[]);
 assert.equal((await b.client.call(`/api/assets/${img1.id}`)).status,403);assert.equal((await a.client.call(`/api/projects/${p.id}/progress`,'POST',{progress:10})).status,403);
 const history=(await f.admin.call(`/api/projects/${p.id}`)).data;assert.equal(history.submissions.length,1);assert.equal(history.feedback.length,1);assert.equal(f.app.store.get('SELECT COUNT(*) n FROM drafts WHERE project_id=?',p.id).n,1);
 assert.equal(f.app.store.get('SELECT status FROM attempts WHERE id=?',first.runId).status,'RELEASED');
});

test('会话防护：未登录、跨站、伪造来源、CSRF、密码变更和停用',async t=>{
 const f=await fixture(t),m=await f.member('artist'),anon=f.client();
 assert.equal((await anon.call('/api/projects')).status,401);
 assert.equal((await m.client.call('/api/password','POST',{currentPassword:password,password:'new-strong-password-123'},{'X-CSRF-Token':'bad'})).status,403);
 assert.equal((await m.client.call('/api/password','POST',{},OriginHeader('https://bad.example'))).status,403);
 assert.equal((await m.client.call('/api/projects','GET',undefined,{'Sec-Fetch-Site':'cross-site'})).status,403);
 assert.equal((await f.admin.call(`/api/admin/users/${m.user.id}`,'PATCH',{active:false})).status,200);
 assert.equal((await m.client.call('/api/projects')).status,401);
 const changed=await f.admin.call('/api/password','POST',{currentPassword:password,password:'new-strong-password-123'});assert.equal(changed.status,200);
 const login=f.client();assert.equal((await login.call('/api/login','POST',{username:'owner',password})).status,401);assert.equal((await login.call('/api/login','POST',{username:'owner',password:'new-strong-password-123'})).status,200);
});
function OriginHeader(value){return {Origin:value}}

test('资源按项目授权、目录越界与符号链接拦截',async t=>{
 const f=await fixture(t),m=await f.member('artist'),p=await f.project();
 assert.equal((await m.client.call(`/api/resources?projectId=${p.id}`)).status,403);
 await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 const list=await m.client.call(`/api/resources?projectId=${p.id}`);assert.equal(list.status,200);assert.equal(list.data.entries.filter(e=>e.type==='image').length,4);
 assert.equal((await m.client.call(`/api/resources?projectId=${p.id}&path=..%2F`)).status,400);
 assert.equal((await m.client.call(`/api/resources?projectId=${p.id}&path=C%3A%5CUsers`)).status,400);
 await fs.writeFile(path.join(f.dir,'private.txt'),'不得访问');await fs.symlink(path.join(f.dir,'private.txt'),path.join(f.resources,'demo','链接.png'));
 assert.equal((await m.client.call(`/api/preview?projectId=${p.id}&path=${encodeURIComponent('链接.png')}`)).status,403);
 assert.equal((await m.client.call(`/api/resources?projectId=${p.id}`)).data.entries.some(e=>e.name==='链接.png'),false);
 assert.equal((await m.client.call('/api/resources')).status,404);
});

test('上传校验、重复内容复用、提交数量及尺寸核对',async t=>{
 const f=await fixture(t),m=await f.member('artist'),p=await f.project();await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 assert.equal((await m.client.call(`/api/projects/${p.id}/uploads`,'POST',Buffer.from('not an image'),{'Content-Type':'image/png','X-File-Name':'bad.png'})).status,415);
 const file=(await exampleFiles())[0],a=await upload(m.client,p,file),b=await upload(m.client,p,file);assert.equal(a.id,b.id);
 const incomplete=await m.client.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'missing',assets:[{id:a.id,category:'theme'}]});assert.equal(incomplete.status,400);
 const duplicate=await m.client.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'dup',assets:[{id:a.id,category:'theme'},{id:a.id,category:'listing'}]});assert.equal(duplicate.status,400);
 const noConsent=await m.client.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:false,requestKey:'not-confirmed',assets:[{id:a.id,category:'theme'}]});assert.equal(noConsent.status,400);
});

test('处理窗口到期回收、草稿按处理窗口隔离',async t=>{
 const f=await fixture(t),m=await f.member('artist'),p=await f.project();await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 await m.client.call(`/api/projects/${p.id}/draft`,'PUT',{mode:'local',rootName:'旧目录',entries:[]});
 const old=f.app.store.get('SELECT run_id FROM projects WHERE id=?',p.id).run_id;
 f.app.store.run("UPDATE projects SET lease_until='2020-01-01T00:00:00.000Z' WHERE id=?",p.id);
 assert.equal((await m.client.call(`/api/projects/${p.id}/progress`,'POST',{progress:25})).status,403);
 const reclaim=await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});assert.equal(reclaim.status,200);assert.notEqual(reclaim.data.project.runId,old);assert.equal((await m.client.call(`/api/projects/${p.id}/draft`)).data.draft,null);
});

test('渠道只保存不自动连接，凭证不回显且加密，受限域名拒绝',async t=>{
 let network=0;const f=await fixture(t,{transport:async()=>{network++;throw new Error('不应连接')}});
 for(const endpoint of ['http://example.com/mcp','https://127.0.0.1/mcp','https://example.com/mcp?secret=a'])assert.equal((await f.admin.call('/api/admin/sources','POST',{name:'测试渠道',endpoint,credential:'test-not-real'})).status,400);
 const created=await f.admin.call('/api/admin/sources','POST',{name:'测试渠道',endpoint:'https://tasks.example.com/mcp',credential:'test-not-real'});assert.equal(created.status,201);assert.equal(created.data.source.enabled,false);assert.ok(!JSON.stringify(created.data).includes('test-not-real'));assert.equal(network,0);assert.ok(!f.app.store.get('SELECT secret FROM sources').secret.includes('test-not-real'));
});

test('重新打开数据库后保留身份、项目、进度与草稿',async t=>{
 const f=await fixture(t),m=await f.member('artist'),p=await f.project();await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});await m.client.call(`/api/projects/${p.id}/progress`,'POST',{progress:66});await m.client.call(`/api/projects/${p.id}/draft`,'PUT',{mode:'local',rootName:'恢复目录',entries:[]});
 const reopened=await createPlatform({projectRoot:root,dataDir:f.dir,resourceRoot:path.join(root,'work/resource-root'),getPort:()=>12345});
 assert.equal(reopened.store.get('SELECT progress FROM projects WHERE id=?',p.id).progress,66);assert.ok(reopened.store.get('SELECT content_json FROM drafts WHERE project_id=?',p.id).content_json.includes('恢复目录'));assert.equal(reopened.store.get('SELECT COUNT(*) AS n FROM users').n,2);reopened.close();
});

test('图像头部识别与连接配置拒绝非法值',async()=>{
 const file=(await exampleFiles())[0];assert.equal(inspectImage(file.bytes).mime,'image/png');assert.throws(()=>inspectImage(Buffer.from('bad')),/无法识别/);assert.throws(()=>validateEndpoint('file:///etc/passwd'));assert.throws(()=>configOf({pageSize:10000}));
});

function remoteTransport({uncertain=false,uploadAvailable=true,getTasks,expiresAt,uploadSchema={},archiveReceive,archiveRpcError}={}) {
 const calls=[];
 const transport=async(source,secret,message,_session,file)=>{
   if(file){
     const {length,chunks}=streamedFileJSON(message,file);
     if(archiveReceive)await archiveReceive(file,{length,chunks});
     else{
       const blocks=[];for await(const chunk of chunks())blocks.push(chunk);
       const body=blocks.join('');assert.equal(Buffer.byteLength(body),length);
       message=JSON.parse(body);
     }
   }
   calls.push({sourceId:source.id,secret,method:message.method,params:message.params});
   const response=result=>({result:{jsonrpc:'2.0',id:message.id,result},session:'test-session'});
   if(message.method==='initialize')return response({protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'测试来源',version:'1'}});
   if(message.method==='notifications/initialized')return {result:null};
   if(message.method==='tools/list')return response({tools:[{name:'image_set_task_list',inputSchema:{required:['page','pageSize']}},{name:'image_set_task_update',inputSchema:{required:['taskId','runId','status']}},...(uploadAvailable?[{name:'file_upload',inputSchema:{required:['fileName','contentType','contentBase64'],...uploadSchema}}]:[])]});
   const {name,arguments:args}=message.params;
   const rpcCode=file&&archiveRpcError?.();
   if(rpcCode)return {result:{jsonrpc:'2.0',id:message.id,error:{code:rpcCode,message:'未清理的模拟来源返回值'}}};
   if(name==='image_set_task_list')return response({structuredContent:{tasks:getTasks?getTasks(args):args.page===1?[{id:'000012345678901234567890',title:'受控来源麻将组图',description:'仅用于接口适配器隔离测试。',feedback:'测试来源反馈',imageRatings:[{url:'https://files.example.com/old.png',rating:'like'}]}]:[]}});
   if(name==='file_upload')return response({structuredContent:{url:`https://files.example.com/${encodeURIComponent(args.fileName)}`}});
   if(name==='image_set_task_update'){
     if(uncertain&&args.status==='SUCCEEDED')throw new Problem(504,'模拟网络超时，结果需要核对。','REMOTE_UNCERTAIN');
     return response({structuredContent:{success:true,status:args.status,...expiresAt?{expiresAt:typeof expiresAt==='function'?expiresAt():expiresAt}:{}}});
   }
   throw new Error('未批准的工具');
 };
 return {calls,transport};
}
async function linkedProject(f) {
 const source=await f.admin.call('/api/admin/sources','POST',{name:'受控测试来源',endpoint:'https://tasks.example.com/mcp',credential:'isolated-test-secret',config:{pageSize:1,maxPages:3}});assert.equal(source.status,201);
 const sid=source.data.source.id;
 assert.equal((await f.admin.call(`/api/admin/sources/${sid}/test`,'POST',{confirm:true})).status,200);
 assert.equal((await f.admin.call(`/api/admin/sources/${sid}`,'PATCH',{enabled:true})).status,200);
 const sync=await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true});assert.equal(sync.status,200,JSON.stringify(sync.data));assert.equal(sync.data.added,1);assert.equal(sync.data.pages,2);
 const p=(await f.admin.call('/api/projects')).data.projects.find(p=>p.sourceId===sid);assert.equal(p.status,'DRAFT');
 assert.equal((await f.admin.call(`/api/projects/${p.id}/publish`,'POST',{confirm:true})).status,200);return {p,sid};
}
test('受控渠道契约：分页、审核发布、原样字符串编号、同一处理标识上传与回传',async t=>{
 const mock=remoteTransport(),f=await fixture(t,{transport:mock.transport}),m=await f.member('artist'),{p,sid}=await linkedProject(f);
 const claim=await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});assert.equal(claim.status,200,JSON.stringify(claim.data));
 await m.client.call(`/api/projects/${p.id}/progress`,'POST',{progress:75});
 const [one,two]=await exampleFiles(),a=await upload(m.client,p,one),b=await upload(m.client,p,two);
 const submitted=await m.client.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'remote-1',assets:[{id:a.id,category:'theme'},{id:b.id,category:'listing'}]});assert.equal(submitted.status,201);
 await f.app.drain();
 for(let i=0;i<30&&f.app.store.get('SELECT status FROM projects WHERE id=?',p.id).status==='SUBMITTING';i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(f.app.store.get('SELECT status FROM projects WHERE id=?',p.id).status,'SUBMITTED');
 const updates=mock.calls.filter(c=>c.params?.name==='image_set_task_update').map(c=>c.params.arguments);assert.equal(updates.length,1);assert.equal(updates[0].taskId,'000012345678901234567890');assert.equal(updates[0].runId,claim.data.project.runId);assert.equal(updates[0].status,'SUCCEEDED');assert.equal(updates[0].themeImages.length,1);assert.equal(updates[0].listingImages.length,1);
 const uploads=mock.calls.filter(c=>c.params?.name==='file_upload').map(c=>c.params.arguments);assert.equal(uploads.length,2);assert.ok(Buffer.from(uploads.find(f=>f.fileName===one.name).contentBase64,'base64').equals(one.bytes));assert.ok(!Object.hasOwn(uploads[0],'path'));
 assert.ok(mock.calls.every(c=>c.secret==='isolated-test-secret'));
 const repeat=await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true});assert.equal(repeat.status,200);assert.equal(repeat.data.added,0);assert.equal(f.app.store.get('SELECT COUNT(*) AS n FROM feedback WHERE project_id=?',p.id).n,1);
});

test('来源结果不明时保留作品，禁止盲目重发成功结果',async t=>{
 const mock=remoteTransport({uncertain:true}),f=await fixture(t,{transport:mock.transport}),m=await f.member('artist'),{p}=await linkedProject(f);await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 const [one,two]=await exampleFiles(),a=await upload(m.client,p,one),b=await upload(m.client,p,two);
 const sub=await m.client.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'uncertain-1',assets:[{id:a.id,category:'theme'},{id:b.id,category:'listing'}]});assert.equal(sub.status,201);
 await f.app.drain();for(let i=0;i<30&&f.app.store.get('SELECT status FROM projects WHERE id=?',p.id).status==='SUBMITTING';i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(f.app.store.get('SELECT status FROM jobs').status,'UNCERTAIN');assert.equal(f.app.store.get('SELECT status FROM projects WHERE id=?',p.id).status,'NEEDS_ATTENTION');
 assert.equal((await f.admin.call(`/api/projects/${p.id}/retry`,'POST',{confirm:true})).status,409);
 await f.app.drain();assert.equal(mock.calls.filter(c=>c.params?.arguments?.status==='SUCCEEDED').length,1);assert.equal((await m.client.call(`/api/assets/${a.id}`)).status,200);
 assert.equal((await m.client.call(`/api/projects/${p.id}/resolve`,'POST',{confirm:true,result:'received',evidence:'成员不能代替管理员确认'})).status,403);
 const resolved=await f.admin.call(`/api/projects/${p.id}/resolve`,'POST',{confirm:true,result:'received',evidence:'测试中人工核对对方已收到本次成果。'});assert.equal(resolved.status,200);assert.equal(resolved.data.project.status,'SUBMITTED');assert.equal(f.app.store.get('SELECT status FROM jobs').status,'SENT');
});

test('外部项目取消承接只改平台状态，B可立即使用新窗口接单',async t=>{
 const mock=remoteTransport();
 const f=await fixture(t,{transport:mock.transport}),a=await f.member('external-release-a'),b=await f.member('external-release-b'),{p}=await linkedProject(f);
 const first=(await a.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true})).data.project;
 const before=mock.calls.length,released=await a.client.call(`/api/projects/${p.id}/release`,'POST',{confirm:true});assert.equal(released.status,200);assert.equal(released.data.project.status,'OPEN');assert.equal(mock.calls.length,before);
 assert.equal((await b.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true})).status,200);
 assert.notEqual((await b.client.call(`/api/projects/${p.id}`)).data.project.runId,first.runId);
 assert.equal(mock.calls.filter(c=>c.params?.name==='image_set_task_update').length,0);
});

test('来源读取与取消承接相互独立，取消后仍立即回到项目广场',async t=>{
 const mock=remoteTransport({getTasks:args=>args.page===1?[{id:'late-release',title:'迟到读取验证',description:'隔离测试',status:'PENDING'}]:[]});
 const f=await fixture(t,{transport:mock.transport}),a=await f.member('late-release-a'),{p,sid}=await linkedProject(f);
 await a.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 const sync=f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true});
 assert.equal((await a.client.call(`/api/projects/${p.id}/release`,'POST',{confirm:true})).data.project.status,'OPEN');
 await sync.catch(()=>{});
 assert.equal(f.app.store.get('SELECT status FROM projects WHERE id=?',p.id).status,'OPEN');
});

test('外部项目承接不需要来源确认，承接只写入平台',async t=>{
 let updates=0;
 const mock=remoteTransport();
 const transport=async(source,secret,message)=>{if(message.params?.name==='image_set_task_update')updates++;return mock.transport(source,secret,message)};
 const f=await fixture(t,{transport}),a=await f.member('check-claim-owner'),{p}=await linkedProject(f);
 const claim=await a.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});assert.equal(claim.status,200);assert.equal(claim.data.project.status,'PROCESSING');assert.equal(claim.data.project.claimNeedsReview,false);
 assert.equal(updates,0);
 assert.equal((await a.client.call(`/api/projects/${p.id}/progress`,'POST',{progress:20})).status,200);assert.equal(updates,0);
});

test('普通操作与未确认交付不连接来源，查询工具误配为写入工具会被拒绝',async t=>{
 const mock=remoteTransport(),f=await fixture(t,{transport:mock.transport});
 const member=await f.member('private-workflow'),{p,sid}=await linkedProject(f),url=`/api/projects/${p.id}`;
 const before=mock.calls.length;
 assert.equal((await member.client.call(url+'/claim','POST',{confirm:true})).status,200);
 assert.equal((await member.client.call(url+'/progress','POST',{progress:25})).status,200);
 assert.equal((await member.client.call(url+'/favorite','POST',{saved:true})).status,200);
 assert.equal((await member.client.call(url+'/draft','PUT',{mode:'local',rootName:'仅平台可见',entries:[]})).status,200);
 assert.equal((await member.client.call(url+'/check-claim','POST',{confirm:true})).status,409);
 const asset=await upload(member.client,p,(await exampleFiles())[0]);
 assert.equal((await member.client.call(url+'/submissions','POST',{confirm:false,requestKey:'private-preflight',assets:[{id:asset.id,category:'theme'}]})).status,400);
 for(const route of ['/api/projects',url,'/api/deliveries','/api/feedback','/api/notifications'])assert.equal((await member.client.call(route)).status,200);
 assert.equal((await member.client.call(url+'/release','POST',{confirm:true})).status,200);
 assert.equal((await f.admin.call(url+'/archive','POST',{})).status,200);
 assert.equal((await f.admin.call(url+'/restore','POST',{confirm:true})).status,200);
 assert.equal((await member.client.call(url+'/claim','POST',{confirm:true})).status,200);
 assert.equal((await member.client.call(url+'/terminate','POST',{confirm:true,reason:'内部终止原因'})).status,200);
 const cfg=JSON.parse(f.app.store.get('SELECT config_json FROM sources WHERE id=?',sid).config_json);
 for(const listTool of [cfg.updateTool,cfg.uploadTool]){
   f.app.store.run('UPDATE sources SET config_json=? WHERE id=?',JSON.stringify({...cfg,listTool}),sid);
   const read=await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true});
   assert.equal(read.data.code,'SOURCE_TOOL_OVERLAP');
 }
 assert.equal(mock.calls.length,before);
 assert.equal((await member.client.call('/')).headers.get('referrer-policy'),'no-referrer');
});

test('反馈中心只展示需求方内容、逐图评价按确切URL匹配，平台通知分离且权限隔离',async t=>{
 let note='需求方修改意见',ratingOnly=false;
 const mock=remoteTransport({getTasks:args=>args.page>1?[]:args.status==='SUCCEEDED'?[{id:'feedback-center-task',feedback:ratingOnly?'':note,imageRatings:[{url:'https://files.example.com/exact.png',rating:'dislike',note:'调整背景'}]}]:[{id:'feedback-center-task',title:'反馈中心隔离测试',description:'隔离需求'}]});
 const f=await fixture(t,{transport:mock.transport}),a=await f.member('feedback-owner'),b=await f.member('feedback-other'),{p,sid}=await linkedProject(f);
 await a.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 const tools=JSON.parse(f.app.store.get('SELECT tools_json FROM sources WHERE id=?',sid).tools_json);tools[0].inputSchema.properties={status:{enum:['PENDING','SUCCEEDED'],default:'PENDING'}};f.app.store.run('UPDATE sources SET tools_json=? WHERE id=?',JSON.stringify(tools),sid);
 const before=mock.calls.length;assert.equal((await a.client.call('/api/feedback')).status,200);assert.equal(mock.calls.length,before);
 assert.equal((await f.client().call('/api/feedback')).status,401);
 assert.equal((await b.client.call(`/api/feedback/${p.id}/sync`,'POST',{confirm:true})).status,403);
 assert.equal((await a.client.call(`/api/feedback/${p.id}/sync`,'POST',{})).status,400);
 assert.equal((await a.client.call(`/api/feedback/${p.id}/sync`,'POST',{confirm:true},{'X-CSRF-Token':'bad'})).status,403);
 const synced=await a.client.call(`/api/feedback/${p.id}/sync`,'POST',{confirm:true});assert.equal(synced.status,200,JSON.stringify(synced.data));assert.equal(synced.data.added,true);
 assert.equal((await a.client.call(`/api/feedback/${p.id}/sync`,'POST',{confirm:true})).data.added,false);
 let center=(await a.client.call('/api/feedback')).data;assert.equal(center.feedback.length,1);assert.equal(center.feedback[0].message,note);assert.equal(center.feedback[0].ratings[0].imageCode,null);
 assert.equal((await b.client.call('/api/feedback')).data.feedback.length,0);assert.equal((await b.client.call('/api/feedback')).data.projects.length,0);
 const current=f.app.store.get('SELECT run_id FROM projects WHERE id=?',p.id).run_id;
 f.app.store.run("INSERT INTO delivery_batches(id,user_id,source_id,title,status,project_id,run_id,created_at) VALUES(?,?,?,?,?,?,?,?)",'center-batch',a.user.id,sid,'编号映射测试','SENT',p.id,current,new Date().toISOString());
 f.app.store.run("INSERT INTO batch_images(id,batch_id,code,name,size,mime,sha256,category,group_key,position,status,remote_url) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",'center-image','center-batch','OP-TEST-01','图.png',100,'image/png','a'.repeat(64),'theme','',0,'UPLOADED','https://files.example.com/exact.png');
 center=(await a.client.call('/api/feedback')).data;assert.equal(center.feedback[0].ratings[0].imageCode,'OP-TEST-01');
 ratingOnly=true;assert.equal((await a.client.call(`/api/feedback/${p.id}/sync`,'POST',{confirm:true})).data.added,true);center=(await a.client.call('/api/feedback')).data;assert.ok(center.feedback.some(x=>!x.message&&x.ratings.length));
 f.app.store.notify(a.user.id,p.id,'合作方反馈已更新','旧反馈提醒');f.app.store.notify(a.user.id,p.id,'作品已发送到合作方','平台交付通知');
 const notices=(await a.client.call('/api/notifications')).data.notifications;assert.ok(notices.some(n=>n.title==='作品已发送到合作方'));assert.ok(!notices.some(n=>n.title==='合作方反馈已更新'));
 assert.equal((await a.client.call('/api/activity/visit','POST',{route:'feedback'})).status,201);
 assert.equal(mock.calls.filter(c=>c.params?.name==='image_set_task_update').length,0);assert.equal(mock.calls.filter(c=>c.params?.name==='file_upload').length,0);
});

test('来源反馈总览保留未绑定任务并标记无来源任务',async t=>{
 const linkedId='linked-feedback-task',unboundId='unbound-feedback-task';
 const mock=remoteTransport({getTasks:args=>{
   if(!args.status||args.status==='PENDING')return args.page===1?[{id:linkedId,title:'已绑定反馈',description:'绑定项目',feedback:'已绑定文字反馈',imageRatings:[]}]:[];
   if(args.status==='SUCCEEDED')return args.page===1?[{id:unboundId,title:'未绑定反馈',status:'SUCCEEDED',description:'来源历史任务',feedback:'未绑定文字反馈',imageRatings:[{url:'https://files.example.com/unbound.png',rating:'dislike',note:'需要调整'}]}]:[];
   return [];
 }});
 const f=await fixture(t,{transport:mock.transport}),{p,sid}=await linkedProject(f);
 const tools=JSON.parse(f.app.store.get('SELECT tools_json FROM sources WHERE id=?',sid).tools_json);
 const listTool=tools.find(tool=>tool.name==='image_set_task_list');listTool.inputSchema.properties={status:{enum:['PENDING','SUCCEEDED']}};
 f.app.store.run('UPDATE sources SET tools_json=? WHERE id=?',JSON.stringify(tools),sid);
 const synced=await f.admin.call('/api/feedback/sync','POST',{confirm:true});assert.equal(synced.status,200,JSON.stringify(synced.data));assert.equal(synced.data.read,2);assert.equal(synced.data.added,2);
 const center=(await f.admin.call('/api/feedback')).data;assert.equal(center.feedback.length,2);const unbound=center.feedback.find(item=>item.externalTaskId===unboundId);assert.equal(unbound.projectTitle,'无来源任务');assert.equal(unbound.unbound,true);assert.equal(unbound.ratings[0].note,'需要调整');assert.equal(unbound.details.title,'未绑定反馈');
 const member=await f.member('read-shared-feedback');const memberCenter=(await member.client.call('/api/feedback')).data;
 assert.ok(memberCenter.feedback.some(item=>item.externalTaskId===unboundId&&item.ratings[0].note==='需要调整'));
 assert.equal(f.app.store.get('SELECT COUNT(DISTINCT external_id) AS n FROM source_feedback').n,2);
});

test('来源完整读取包含无评价任务及全部业务字段，跨批续读和50项展示分页不遗漏',async t=>{
 let scanning=false,bad=false;
 const rows=Array.from({length:53},(_,i)=>({id:`all-${i}`,title:`完整来源 ${i}`,status:'SUCCEEDED',description:'未绑定也保存',feedback:i===0?'效果很好':'',imageRatings:i===0?[{imageUrl:'https://files.example.com/w.png',rating:'DISLIKE',category:'wind',comment:'尺寸差一点'}]:[],extra:{enabled:false,quantity:0,empty:'',nullable:null,labels:Array.from({length:205},(_,j)=>`标签${j}`)},accessToken:'do-not-expose-test-secret'}));
 const mock=remoteTransport({getTasks:args=>{
   if(!scanning)return args.page===1?[{id:'initial-task',title:'既有任务',description:'先建来源'}]:[];
   if(bad&&args.page===2)throw Error('模拟第二页失败');
   return args.status==='SUCCEEDED'?rows.slice((args.page-1)*10,args.page*10):[];
 }});
 const f=await fixture(t,{transport:mock.transport}),member=await f.member('complete-reader'),{sid}=await linkedProject(f);
 const source=f.app.store.get('SELECT * FROM sources WHERE id=?',sid),tools=JSON.parse(source.tools_json),config=JSON.parse(source.config_json);
 tools[0].inputSchema.properties={status:{enum:['PENDING','SUCCEEDED','FAILED']}};config.pageSize=10;config.maxPages=2;
 f.app.store.run('UPDATE sources SET tools_json=?,config_json=? WHERE id=?',JSON.stringify(tools),JSON.stringify(config),sid);scanning=true;
 assert.equal((await member.client.call('/api/feedback/sync','POST',{confirm:true})).status,403);
 assert.equal((await f.admin.call('/api/feedback/sync','POST',{})).status,400);
 const perform=async()=>{let cursor,read=0;do{const r=await f.admin.call('/api/feedback/sync','POST',{confirm:true,...cursor?{continuations:cursor}:{}});assert.equal(r.status,200,JSON.stringify(r.data));read+=r.data.read;cursor=r.data.continuations;}while(cursor);return read};
 assert.equal(await perform(),53);
 const beforeCalls=mock.calls.length,first=(await f.admin.call('/api/feedback')).data;assert.equal(mock.calls.length,beforeCalls);assert.equal(first.feedback.length,50);assert.equal(first.hasMore,true);
 assert.equal(first.sync[0].state,'complete');assert.ok(first.sync[0].completedAt);
 assert.deepEqual(first.sources,[{id:sid,name:source.name}]);
 const partialSearch=(await member.client.call('/api/feedback?q=完整来源%2017')).data;assert.equal(partialSearch.feedback.length,1);assert.equal(partialSearch.feedback[0].externalTaskId,'all-17');
 const bySource=(await member.client.call(`/api/feedback?sourceId=${sid}`)).data;assert.equal(bySource.feedback.length,50);assert.equal(bySource.sources[0].id,sid);
 const attentionOnly=(await member.client.call('/api/feedback?view=cards&attention=1')).data;assert.ok(attentionOnly.feedback.length>0);assert.ok(attentionOnly.feedback.every(row=>row.summary.issues>0));
 const feedbackRead=await f.admin.call('/api/admin/sources');assert.equal(feedbackRead.data.sources[0].observations.find(row=>row.kind==='feedback').detail.read,3);
 const second=(await f.admin.call(`/api/feedback?before=${first.nextBefore}`)).data;const all=[...first.feedback,...second.feedback];assert.equal(new Set(all.map(x=>x.externalTaskId)).size,54);
 const empty=all.find(x=>x.externalTaskId==='all-52');assert.equal(empty.message,'');assert.deepEqual(empty.ratings,[]);assert.equal(empty.details.extra.labels.length,205);assert.equal(empty.details.extra.enabled,false);assert.equal(empty.details.extra.quantity,0);assert.equal(empty.details.extra.nullable,null);
 const rated=all.find(x=>x.externalTaskId==='all-0');assert.equal(rated.taskTitle,'完整来源 0');assert.equal(rated.unbound,true);assert.equal(rated.message,'效果很好');assert.equal(rated.ratings[0].rating,'dislike');assert.equal(rated.ratings[0].category,'wind');assert.equal(rated.ratings[0].note,'尺寸差一点');assert.ok(!JSON.stringify(all).includes('do-not-expose-test-secret'));
 const memberPage=(await member.client.call('/api/feedback')).data;
 const memberNext=(await member.client.call(`/api/feedback?before=${memberPage.nextBefore}`)).data;
 assert.equal([...memberPage.feedback,...memberNext.feedback].filter(item=>item.unbound).length,53);
 let saved=f.app.store.get('SELECT count(*) n FROM source_feedback').n;assert.equal(await perform(),53);assert.equal(f.app.store.get('SELECT count(*) n FROM source_feedback').n,saved);
 rows[0]={...rows[0],feedback:'第二次评价'};assert.equal(await perform(),53);
 const latest=(await member.client.call('/api/feedback?task=all-0')).data;
 assert.equal(latest.feedback.length,1);assert.equal(latest.feedback[0].message,'第二次评价');assert.deepEqual(latest.sync,[]);
 const history=(await member.client.call('/api/feedback?task=all-0&history=1')).data;
 assert.deepEqual(new Set(history.feedback.map(item=>item.message)),new Set(['效果很好','第二次评价']));
 const cards=(await member.client.call('/api/feedback?view=cards&task=all-0&history=1')).data.feedback;
 assert.equal(cards.length,2);assert.equal(cards[0].details,undefined);assert.equal(cards[0].summary.issues,1);
 const detail=(await member.client.call(`/api/feedback/snapshots/${cards[0].id}`)).data.entry;
 assert.equal(detail.details.extra.labels.length,205);assert.equal(detail.ratings[0].note,'尺寸差一点');
 assert.equal((await member.client.call('/api/feedback?task=all-&history=1')).data.feedback.length,0);
 saved++;
 bad=true;const failed=await f.admin.call('/api/feedback/sync','POST',{confirm:true,continuations:{[sid]:{statusIndex:1,page:1,configKey:'invalid'}}});assert.equal(failed.status,409);assert.equal(f.app.store.get('SELECT count(*) n FROM source_feedback').n,saved);
 config.maxPages=20;f.app.store.run('UPDATE sources SET config_json=? WHERE id=?',JSON.stringify(config),sid);
 const failedPage=await f.admin.call('/api/feedback/sync','POST',{confirm:true});assert.equal(failedPage.status,500);assert.equal(f.app.store.get('SELECT count(*) n FROM source_feedback').n,saved);
 const afterFailed=(await f.admin.call('/api/feedback')).data.sync[0];assert.equal(afterFailed.state,'failed');assert.ok(afterFailed.completedAt);
 const reopened=await createPlatform({projectRoot:root,dataDir:f.dir,getPort:()=>12345});
 assert.equal(reopened.store.get('SELECT count(*) n FROM source_feedback').n,saved);reopened.close();
 assert.equal(mock.calls.filter(c=>['file_upload','image_set_task_update'].includes(c.params?.name)).length,0);
});

test('定时读取默认关闭，开启后只读待处理和全部来源，分页续读、失败留痕并保留上次成功时间',async t=>{
 let scheduledData=false,fail=false;
 const mock=remoteTransport({getTasks:args=>{
   if(!scheduledData)return args.page===1?[{id:'initial-source',title:'初始待处理任务'}]:[];
   if(fail)throw Error('隔离来源暂不可用');
   if(args.status==='PENDING')return [{id:'auto-pending',title:'定时发现任务',status:'PENDING'}];
   if(args.status==='SUCCEEDED')return [{id:'auto-feedback',title:'未关联反馈',status:'SUCCEEDED',feedback:'定时获取反馈'}];
   return [];
 }});
 const f=await fixture(t,{transport:mock.transport}),member=await f.member('no-schedule-permission'),{sid}=await linkedProject(f);
 const source=f.app.store.get('SELECT * FROM sources WHERE id=?',sid),tools=JSON.parse(source.tools_json),config=JSON.parse(source.config_json);
 tools[0].inputSchema.properties={status:{enum:['PENDING','PROCESSING','SUCCEEDED','FAILED']}};
 Object.assign(config,{pageSize:5,maxPages:1,listArgs:{status:'PENDING'},autoPublish:true});
 f.app.store.run('UPDATE sources SET config_json=?,tools_json=? WHERE id=?',JSON.stringify(config),JSON.stringify(tools),sid);
 const path=`/api/admin/sources/${sid}/read-schedule`,status=async()=> (await f.admin.call('/api/admin/sources')).data.sources.find(row=>row.id===sid);
 const forceDue=()=>f.app.store.run("UPDATE source_read_schedules SET next_run_at='2000-01-01T00:00:00.000Z' WHERE source_id=?",sid);
 scheduledData=true;const before=mock.calls.length;
 assert.equal((await status()).readSchedule.enabled,false);
 await f.app.runSourceSchedules();assert.equal(mock.calls.length,before);
 assert.equal((await member.client.call(path,'PATCH',{enabled:true,minutes:30})).status,403);
 assert.equal((await f.admin.call(path,'PATCH',{enabled:true,minutes:1})).status,409);
 const saved=await f.admin.call(path,'PATCH',{enabled:true,minutes:30});assert.equal(saved.status,200);assert.equal(saved.data.schedule.minutes,30);assert.ok(Date.parse(saved.data.schedule.nextAt)>Date.now());
 await f.app.runSourceSchedules();assert.equal(mock.calls.length,before);
 forceDue();await f.app.runSourceSchedules();
 const first=await status();assert.equal(first.feedbackSync.state,'partial');assert.equal(first.feedbackSync.completedAt,null);assert.ok(first.lastSync);
 assert.ok(f.app.store.get('SELECT feedback_cursor_json FROM source_read_schedules WHERE source_id=?',sid).feedback_cursor_json);
 assert.equal(f.app.store.get("SELECT status FROM projects WHERE external_id='auto-pending'").status,'OPEN');
 assert.equal(f.app.store.get("SELECT count(*) AS n FROM projects WHERE external_id='auto-feedback'").n,0);
 forceDue();await f.app.runSourceSchedules();
 const complete=await status();assert.equal(complete.feedbackSync.state,'complete');assert.ok(complete.feedbackSync.completedAt);
 const localStatus=(await f.admin.call('/api/admin/source-read-status')).data.sources.find(row=>row.id===sid);
 assert.deepEqual(localStatus.feedbackSync,complete.feedbackSync);assert.ok(!Object.hasOwn(localStatus,'config'));assert.equal((await member.client.call('/api/admin/source-read-status')).status,403);
 const beforeReadTime=mock.calls.length;
 assert.deepEqual((await member.client.call('/api/projects/read-time')).data,{lastReadAt:complete.lastSync});
 assert.equal(mock.calls.length,beforeReadTime);
 const feedback=(await member.client.call('/api/feedback?task=auto-feedback')).data.feedback[0];
 assert.equal(feedback.unbound,true);assert.equal(feedback.message,'定时获取反馈');
 assert.ok(mock.calls.slice(before).filter(c=>c.method==='tools/call').every(c=>c.params.name==='image_set_task_list'));
 fail=true;forceDue();await f.app.runSourceSchedules();
 const failed=await status();assert.equal(failed.lastSync,complete.lastSync);assert.equal(failed.feedbackSync.state,'failed');assert.equal(failed.feedbackSync.completedAt,complete.feedbackSync.completedAt);assert.ok(Date.parse(failed.readSchedule.nextAt)>Date.now());
 assert.equal((await member.client.call('/api/feedback?task=auto-feedback')).data.feedback.length,1);
 await f.admin.call(`/api/admin/sources/${sid}`,'PATCH',{enabled:false});assert.equal((await status()).readSchedule.enabled,false);
});

test('待处理项目分页续读，失败保留续读位置，读完后下一轮从第一页开始',async t=>{
 let pageTwoFails=true;
 const mock=remoteTransport({getTasks:({page})=>{
   if(page===2&&pageTwoFails)throw Error('隔离模拟第二页读取失败');
   return page<=2?[{id:`pending-${page}`,title:`待处理项目 ${page}`}]:[];
 }});
 const f=await fixture(t,{transport:mock.transport});
 const created=await f.admin.call('/api/admin/sources','POST',{
   name:'续读测试来源',endpoint:'https://tasks.example.com/mcp',credential:'isolated-test-secret',config:{pageSize:1,maxPages:1,autoPublish:true},
 });
 const sid=created.data.source.id,source=`/api/admin/sources/${sid}`;
 await f.admin.call(`${source}/test`,'POST',{confirm:true});
 await f.admin.call(source,'PATCH',{enabled:true});
 const read=()=>f.admin.call(`${source}/sync`,'POST',{confirm:true});
 const first=await read();assert.equal(first.data.nextPage,2);assert.equal(first.data.source.pendingRead.completedAt,null);
 assert.equal((await read()).status,500);
 const overview=(await f.admin.call('/api/admin/overview')).data;
 assert.ok(overview.sources.some(s=>s.id===sid&&s.status==='failed'&&s.nextPage===2));
 pageTwoFails=false;
 assert.equal((await read()).data.nextPage,3);
 const complete=await read();assert.equal(complete.data.nextPage,null);assert.ok(complete.data.source.pendingRead.completedAt);
 assert.equal((await read()).data.nextPage,2);
 assert.ok(mock.calls.filter(c=>c.method==='tools/call').every(c=>c.params.name==='image_set_task_list'));
});

test('定时与手动读取不并发，管理员关闭定时读取可停止后续分页且不落库当前批次',async t=>{
 let waitForAutomatic=false,started,release;
 const inFlight=new Promise(resolve=>{started=resolve}),gate=new Promise(resolve=>{release=resolve});
 const mock=remoteTransport({getTasks:args=>args.page===1?[{id:waitForAutomatic?'cancelled-auto-task':'before-auto',title:'隔离取消测试'}]:[]});
 const f=await fixture(t,{transport:async(...params)=>{
   if(waitForAutomatic&&params[2].params?.name==='image_set_task_list'){started();await gate;}
   return mock.transport(...params);
 }}),{sid}=await linkedProject(f),path=`/api/admin/sources/${sid}`;
 await f.admin.call(path+'/read-schedule','PATCH',{enabled:true,minutes:15});
 f.app.store.run("UPDATE source_read_schedules SET next_run_at='2000-01-01T00:00:00.000Z' WHERE source_id=?",sid);
 waitForAutomatic=true;const run=f.app.runSourceSchedules();await inFlight;
 try{
   const manual=await f.admin.call(path+'/sync','POST',{confirm:true});assert.equal(manual.status,409);assert.equal(manual.data.code,'SOURCE_READ_BUSY');
   const full=await f.admin.call('/api/feedback/sync','POST',{confirm:true,sourceId:sid});assert.equal(full.status,409);assert.equal(full.data.code,'SOURCE_READ_BUSY');
   const stopped=await f.admin.call(path+'/read-schedule','PATCH',{enabled:false});assert.equal(stopped.status,200);assert.equal(stopped.data.schedule.enabled,false);
 }finally{release();await run;}
 assert.equal(f.app.store.get("SELECT count(*) AS n FROM projects WHERE external_id='cancelled-auto-task'").n,0);
 assert.equal(mock.calls.filter(c=>c.method==='tools/call').length,3);
});

test('内部释放及终止保留处理记录，外部终止使用相同处理标识',async t=>{
 const mock=remoteTransport(),f=await fixture(t,{transport:mock.transport}),m=await f.member('artist'),p=await f.project();
 const claimed=await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 assert.equal((await m.client.call(`/api/projects/${p.id}/release`,'POST',{confirm:true})).status,200);assert.equal(f.app.store.get('SELECT status FROM attempts WHERE id=?',claimed.data.project.runId).status,'RELEASED');
 await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 const failed=await m.client.call(`/api/projects/${p.id}/terminate`,'POST',{confirm:true,reason:'测试终止'});assert.equal(failed.status,200);assert.equal(failed.data.project.status,'FAILED');
 const {p:external}=await linkedProject(f);const claim=await m.client.call(`/api/projects/${external.id}/claim`,'POST',{confirm:true});
 const result=await m.client.call(`/api/projects/${external.id}/terminate`,'POST',{confirm:true,reason:'测试来源终止'});assert.equal(result.status,200);
 assert.equal(mock.calls.filter(c=>c.params?.arguments?.status==='FAILED').length,0);
});

test('备份含数据库、作品与密钥，可从新目录恢复且不携带登录会话',async t=>{
 const f=await fixture(t),m=await f.member('artist'),p=await f.project();await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});const asset=await upload(m.client,p,(await exampleFiles())[0]);
 const out=path.join(f.dir,'backups');await exec(process.execPath,['scripts/backup.mjs'],{cwd:root,env:{...process.env,ORDERPLATFORM_DATA_DIR:f.dir,ORDERPLATFORM_BACKUP_DIR:out}});
 const [folder]=await fs.readdir(out),target=path.join(out,folder);const restored=await createPlatform({projectRoot:root,dataDir:target,resourceRoot:f.resources,getPort:()=>23456});
 try{assert.equal(restored.store.get('SELECT COUNT(*) AS n FROM users').n,2);assert.equal(restored.store.get('SELECT COUNT(*) AS n FROM sessions').n,0);assert.equal(restored.store.get('SELECT COUNT(*) AS n FROM projects').n,1);assert.equal((await fs.stat(path.join(target,'assets',asset.id))).size,asset.size);assert.deepEqual(await fs.readFile(path.join(target,'secrets.key')),await fs.readFile(path.join(f.dir,'secrets.key')))}finally{restored.close()}
 assert.ok(f.app.store.get('SELECT COUNT(*) AS n FROM sessions').n>=2);
});

test('保留美术工作台端口：服务在触及数据库前拒绝 4288 和 4289',async()=>{
 for(const port of ['4288','4289']){await assert.rejects(exec(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,PORT:port}}),e=>e.code===1&&e.stderr.includes('固定归美术工作台使用'))}
});

test('文件上传是可选能力：缺失仍可同步承接与本机预览，但上传交付明确拦截',async t=>{
 const mock=remoteTransport({uploadAvailable:false}),f=await fixture(t,{transport:mock.transport}),m=await f.member('optional-upload');const {p}=await linkedProject(f);
 const source=(await f.admin.call('/api/admin/sources')).data.sources[0];assert.equal(source.capabilities.tasks,true);assert.equal(source.capabilities.upload,false);
 const claim=await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});assert.equal(claim.status,200);assert.equal(claim.data.project.deliveryAvailable,false);assert.equal(claim.data.project.leaseUntil,null);assert.equal(claim.data.project.leaseHours,null);
 assert.equal((await m.client.call(`/api/projects/${p.id}/draft`,'PUT',{mode:'local',rootName:'本机目录',entries:[]})).status,200);
 const file=(await exampleFiles())[0];assert.equal((await m.client.call(`/api/projects/${p.id}/uploads`,'POST',file.bytes,{'Content-Type':'image/png','X-File-Name':encodeURIComponent(file.name)})).data.code,'UPLOAD_UNAVAILABLE');
 assert.equal(mock.calls.some(c=>c.params?.name==='file_upload'),false);
});

test('配置导入在平台服务端加密且默认停用，不发网络调用，不允许脚本配置',async t=>{
 let calls=0;const f=await fixture(t,{transport:async()=>{calls++;throw new Error('不应调用')}});
 const json=JSON.stringify({mcpServers:{test:{type:'http',url:'https://example.com/mcp',headers:{Authorization:'Bearer fresh-isolated-credential'}}}});
 const r=await f.admin.call('/api/admin/sources/import','POST',{name:'测试导入',json});assert.equal(r.status,201);assert.equal(r.data.source.enabled,false);assert.equal(calls,0);assert.equal(JSON.stringify(r.data).includes('fresh-isolated-credential'),false);assert.notEqual(f.app.store.get('SELECT secret FROM sources').secret,'fresh-isolated-credential');
 assert.equal((await f.admin.call('/api/admin/sources/import','POST',{json:JSON.stringify({mcpServers:{x:{type:'stdio',command:'node'}}})})).status,400);
});

test('外部同步按映射更新待承接要求并重新审核，逐图反馈无需文字；整轮分页失败不留半轮任务',async t=>{
 let title='第一版',duplicate=false;
 const getTasks=args=>args.page===1||duplicate?[{id:'000-original-id',title,description:'来源原文',requiredTheme:2,requiredListing:1,minWidth:50,minHeight:50,imageRatings:[{url:'https://files.example.com/item.png',rating:'dislike',note:'请调整'}]}]:[];
 const mock=remoteTransport({getTasks}),f=await fixture(t,{transport:mock.transport});
 const r=await f.admin.call('/api/admin/sources','POST',{name:'字段测试来源',endpoint:'https://example.com/mcp',credential:'test-only',config:{pageSize:1,requiredThemePath:'requiredTheme',requiredListingPath:'requiredListing',minWidthPath:'minWidth',minHeightPath:'minHeight'}});const sid=r.data.source.id;
 await f.admin.call(`/api/admin/sources/${sid}/test`,'POST',{confirm:true});await f.admin.call(`/api/admin/sources/${sid}`,'PATCH',{enabled:true});
 duplicate=true;assert.equal((await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true})).status,502);assert.equal(f.app.store.get('SELECT COUNT(*) AS n FROM projects').n,0);
 duplicate=false;assert.equal((await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true})).data.added,1);
 const p=f.app.store.get('SELECT * FROM projects');assert.equal(p.required_theme,2);assert.equal(p.min_width,50);assert.equal(f.app.store.get('SELECT COUNT(*) AS n FROM feedback').n,1);
 await f.admin.call(`/api/projects/${p.id}/publish`,'POST',{confirm:true});title='第二版';const sync=await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true});assert.equal(sync.data.updated,1);assert.equal(f.app.store.get('SELECT status FROM projects').status,'DRAFT');
});

test('外部承接不读取来源处理期限，进度只保存在平台',async t=>{
 let expiresAt=new Date(Date.now()+5*60000).toISOString();const mock=remoteTransport({expiresAt:()=>expiresAt}),f=await fixture(t,{transport:mock.transport}),m=await f.member('remote-time'),{p}=await linkedProject(f);
 const r=await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});assert.equal(r.data.project.leaseUntil,null);assert.equal(mock.calls.filter(c=>c.params?.name==='image_set_task_update').length,0);
 expiresAt=new Date(Date.now()+15*60000).toISOString();assert.equal((await m.client.call(`/api/projects/${p.id}/progress`,'POST',{progress:10})).status,200);assert.equal(mock.calls.filter(c=>c.params?.name==='image_set_task_update').length,0);
});

test('多人同时首次调用同一来源时仅初始化一次会话，不相互覆盖处理连接',async()=>{
 let initializations=0;const source={id:'isolated-shared-source',secret:'test-only',config_json:JSON.stringify(configOf()),tools_json:'[]'};
 const mcp=new MCP({open:v=>v},async(_source,_secret,message)=>{
  if(message.method==='initialize'){initializations++;await new Promise(resolve=>setTimeout(resolve,10));return {result:{jsonrpc:'2.0',id:message.id,result:{protocolVersion:'2025-11-25'}},session:'one-test-session'}}
  if(message.method==='notifications/initialized')return {result:null};
  return {result:{jsonrpc:'2.0',id:message.id,result:{tools:[]}}};
 });
 await Promise.all([mcp.tools(source),mcp.tools(source),mcp.tools(source)]);assert.equal(initializations,1);assert.equal(mcp.sessions.get(source.id).id,'one-test-session');
});

test('管理员接入检查只看平台记录，不连接来源；配置、读取、发布和成员可达严格区分',async t=>{
 const mock=remoteTransport(),f=await fixture(t,{transport:mock.transport}),m=await f.member('readiness-member');
 assert.equal((await f.client().call('/api/admin/readiness')).status,401);
 assert.equal((await m.client.call('/api/admin/readiness')).status,403);
 let r=(await f.admin.call('/api/admin/readiness')).data;
 assert.equal(r.mode,'local-development');assert.equal(r.publicOrigin,null);assert.equal(r.memberAccessVerified,false);assert.equal(r.imported.total,0);assert.equal(mock.calls.length,0);
 const {p,sid}=await linkedProject(f),n=mock.calls.length;
 r=(await f.admin.call('/api/admin/readiness')).data;
 assert.equal(mock.calls.length,n);assert.equal(r.imported.total,1);assert.equal(r.imported.open,1);assert.equal(r.memberAccessVerified,false);
 const schema=await f.admin.call(`/api/admin/sources/${sid}/schema`);assert.equal(schema.status,200);assert.equal(schema.data.tools.length,3);assert.equal(mock.calls.length,n);
 assert.equal((await m.client.call(`/api/admin/sources/${sid}/schema`)).status,403);
 const s=(await f.admin.call('/api/admin/sources')).data.sources[0];assert.equal(s.projects.open,1);assert.equal(s.observations.find(o=>o.kind==='sync').detail.read,1);assert.equal(s.observations.find(o=>o.kind==='test').outcome,'success');assert.ok(!JSON.stringify(s).includes('isolated-test-secret'));
 const memberProject=(await m.client.call(`/api/projects/${p.id}`)).data.project;assert.deepEqual(memberProject.requirements.fields,[]);assert.equal(memberProject.requirements.known.theme,false);assert.equal(memberProject.sourceId,undefined);
});

test('来源具体需求按显式字段发布，未选字段不下发；变化重新审核，错误整轮回滚并留读取状态',async t=>{
 let style='<img src=x onerror=alert(1)> 原文',bad=false;
 const mock=remoteTransport({getTasks:args=>args.page===1?[{id:'000-full-requirements',title:'隔离需求明细',description:'不是实际来源业务',requirements:{style:bad?{unexpected:true}:style,colors:['青','金'],count:2},privateMaterial:'不要保存或发给成员',requiredTheme:2,requiredListing:0,minWidth:32,minHeight:48}]:[]});
 const f=await fixture(t,{transport:mock.transport}),m=await f.member('requirement-member');
 const config={pageSize:2,requiredThemePath:'requiredTheme',requiredListingPath:'requiredListing',minWidthPath:'minWidth',minHeightPath:'minHeight',requirementFields:[{label:'视觉风格',path:'requirements.style'},{label:'配色',path:'requirements.colors'},{label:'系列数',path:'requirements.count'}]};
 const sid=(await f.admin.call('/api/admin/sources','POST',{name:'隔离需求来源',endpoint:'https://example.com/mcp',credential:'isolated-never-real',config})).data.source.id;
 await f.admin.call(`/api/admin/sources/${sid}/test`,'POST',{confirm:true});await f.admin.call(`/api/admin/sources/${sid}`,'PATCH',{enabled:true});
 assert.equal((await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true})).data.read,1);
 let p=(await f.admin.call('/api/projects')).data.projects[0];assert.equal(p.requirements.fields[0].value,style);assert.equal(p.requirements.fields[1].value,'青、金');assert.equal(p.requirements.known.width,true);assert.ok(!JSON.stringify(p).includes('不要保存'));
 await f.admin.call(`/api/projects/${p.id}/publish`,'POST',{confirm:true});
 const detail=await m.client.call(`/api/projects/${p.id}`);assert.equal(detail.status,200);assert.equal(detail.data.project.requirements.fields[0].value,style);assert.ok(!JSON.stringify(detail.data).includes('不要保存'));
 style='新风格';assert.equal((await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true})).data.updated,1);assert.equal(f.app.store.get('SELECT status FROM projects WHERE id=?',p.id).status,'DRAFT');
 assert.equal((await m.client.call(`/api/projects/${p.id}`)).status,403);
 const last=f.app.store.get('SELECT last_sync FROM sources WHERE id=?',sid).last_sync;bad=true;
 assert.equal((await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true})).status,502);assert.equal(f.app.store.get('SELECT last_sync FROM sources WHERE id=?',sid).last_sync,last);
 const s=(await f.admin.call('/api/admin/sources')).data.sources[0];assert.equal(s.observations.find(o=>o.kind==='sync').outcome,'failed');assert.ok(!JSON.stringify(s.observations).includes('unexpected'));
 p=(await f.admin.call('/api/projects')).data.projects[0];assert.equal(p.requirements.fields[0].value,'新风格');
 bad=false;await f.admin.call(`/api/projects/${p.id}/publish`,'POST',{confirm:true});
 assert.equal((await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true})).status,200);
 style='承接后来源改变的风格';assert.equal((await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true})).data.updated,0);
 const frozen=(await m.client.call(`/api/projects/${p.id}`)).data.project;assert.equal(frozen.status,'PROCESSING');assert.equal(frozen.requirements.fields[0].value,'新风格');
});

test('需求明细映射与离线部署检查拒绝不安全字段、占位值及保留端口，不输出密钥',async()=>{
 for(const requirementFields of [[{label:'对象',path:'__proto__.x'}],[{label:'对象',path:'a.constructor'}],[{label:'重复',path:'a'},{label:'重复',path:'b'}],[{label:'多余',path:'a',script:'run'}]])assert.throws(()=>configOf({requirementFields}));
 assert.throws(()=>taskRequirements({a:{nested:'不自动展开'}},configOf({requirementFields:[{label:'字段',path:'a'}]})));
 assert.equal(taskRequirements({a:false},configOf({requirementFields:[{label:'开关',path:'a'}]})).fields[0].value,'false');
 const env={PORT:'4391',ORDERPLATFORM_SSO_REQUIRED:'1',ORDERPLATFORM_PUBLIC_ORIGIN:'https://orders.company.test',ORDERPLATFORM_PARENT_ORIGINS:'https://art.company.test',ORDERPLATFORM_SSO_ENTRY_ID:'entry-live',ORDERPLATFORM_SSO_INTROSPECT_URL:'https://art.company.test/api/orderplatform/introspect',ORDERPLATFORM_SSO_SHARED_SECRET:'isolated-test-long-secret-never-real-123456'};
 assert.equal(checkDeployment(env).ok,true);assert.ok(!JSON.stringify(checkDeployment(env)).includes(env.ORDERPLATFORM_SSO_SHARED_SECRET));
 assert.equal(checkDeployment({...env,PORT:'4289'}).ok,false);assert.equal(checkDeployment({...env,ORDERPLATFORM_PUBLIC_ORIGIN:'https://orders.example.com'}).ok,false);assert.equal(checkDeployment({}).ok,false);
 const output=await exec(process.execPath,['scripts/check-deployment.mjs'],{cwd:root,env}).then(v=>v.stdout);assert.ok(output.includes('离线'));assert.ok(!output.includes(env.ORDERPLATFORM_SSO_SHARED_SECRET));
});

test('服务端预置配置经管理员鉴权导入，加密保存且不自动连接；重复导入不覆盖渠道',async t=>{
 const input=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-input-'));t.after(()=>fs.rm(input,{recursive:true,force:true}));
 await fs.mkdir(path.join(input,'mcp 配置'));
 const raw={mcpServers:{'隔离来源':{type:'http',url:'[https://tasks.example.com/mcp](https://tasks.example.com/mcp)',headers:{Authorization:'Bearer server-import-test-secret'}}}};
 await fs.writeFile(path.join(input,'mcp 配置','mcp.md'),'周围文字不是指令\n'+JSON.stringify(raw));
 const mock=remoteTransport(),f=await fixture(t,{projectRoot:input,transport:mock.transport});
 assert.equal((await f.admin.call('/api/admin/sources/import-server','POST',{})).status,400);
 assert.equal((await f.admin.call('/api/admin/sources/import-server','POST',{confirm:true,path:'/tmp/other'})).status,400);
 const first=await f.admin.call('/api/admin/sources/import-server','POST',{confirm:true});assert.equal(first.status,201);assert.equal(first.data.source.enabled,false);assert.ok(!JSON.stringify(first.data).includes('server-import-test-secret'));assert.equal(mock.calls.length,0);
 assert.notEqual(f.app.store.get('SELECT secret FROM sources WHERE id=?',first.data.source.id).secret,'server-import-test-secret');
 const again=await f.admin.call('/api/admin/sources/import-server','POST',{confirm:true});assert.equal(again.status,200);assert.equal(again.data.existing,true);assert.equal(again.data.source.id,first.data.source.id);
 const m=await f.member('server-import-member');assert.equal((await m.client.call('/api/admin/sources/import-server','POST',{confirm:true})).status,403);
 raw.mcpServers['隔离来源'].headers.Authorization='Bearer changed-test-secret';await fs.writeFile(path.join(input,'mcp 配置','mcp.md'),JSON.stringify(raw));assert.equal((await f.admin.call('/api/admin/sources/import-server','POST',{confirm:true})).status,409);assert.equal(f.app.store.get('SELECT count(*) n FROM sources').n,1);
});

for(const failUpload of [false,true])test(failUpload?'并发原图上传不明时停止派发，已开始的其他上传仍保存回执':'真实麻将字段形状适配：pageNo/list/theme，九类必需交付分组保存并按对象回传',async t=>{
 const calls=[];
 const originalFiles=new Map();
 const firstUploads=new Map();
 let inFlight=0,peak=0;
 let releaseUploads;
 const holdUploads=new Promise(resolve=>{releaseUploads=resolve});
 t.after(()=>releaseUploads());
 const transport=async(source,secret,message)=>{
  calls.push(message);const response=result=>({result:{jsonrpc:'2.0',id:message.id,result}});
  if(message.method==='initialize')return response({protocolVersion:'2025-11-25'});
  if(message.method==='notifications/initialized')return {result:null};
  if(message.method==='tools/list')return response({tools:[{name:'image_set_task_list',inputSchema:{required:['pageNo','pageSize']}},{name:'image_set_task_update',inputSchema:{required:['taskId','runId','status'],properties:{status:{enum:['PROCESSING','SUCCEEDED','FAILED']},runId:{description:'开始、进度、首次结果和重试使用同一个批次 UUID'}}}},{name:'file_upload',inputSchema:{required:['fileName','contentType','contentBase64']}}]});
  const {name,arguments:args}=message.params;
  if(name==='image_set_task_list')return response({structuredContent:{list:args.pageNo===1?[{id:'7355126769184768',theme:'隔离麻将主题',description:'',category:'mahjong',feedback:'',imageRatings:[]}]:[],total:'1'}});
  if(name==='file_upload'){
   assert.equal(args.contentType,'image/png');
   assert.deepEqual(Buffer.from(args.contentBase64,'base64'),originalFiles.get(args.fileName));
   peak=Math.max(peak,++inFlight);
   try{
    if(firstUploads.size<3){
     let release;
     const holdOne=new Promise(resolve=>{release=resolve});
     firstUploads.set(args.fileName,release);
     const received=await Promise.race([holdOne,holdUploads]);
     if(received===false)return response({content:[{type:'text',text:'无法核对的回执'}]});
    }else await holdUploads;
    return response({structuredContent:{url:`https://files.example.com/${args.fileName}`}});
   }finally{inFlight--}
  }
  if(name==='image_set_task_update')return response({structuredContent:{success:true,status:args.status}});
  throw Error('未授权工具');
 };
 const f=await fixture(t,{transport});
 const source=await f.admin.call('/api/admin/sources','POST',{name:'麻将字段隔离测试',endpoint:'https://tasks.example.com/mcp',credential:'isolated-test-secret',config:{itemsPath:'list',titlePath:'theme',pageParam:'pageNo',pageSize:1,deliveryContract:'mahjong-v1',requirementFields:[{label:'主题',path:'theme'}]}});assert.equal(source.status,201);const sid=source.data.source.id;
 assert.equal((await f.admin.call(`/api/admin/sources/${sid}/test`,'POST',{confirm:true})).status,200);await f.admin.call(`/api/admin/sources/${sid}`,'PATCH',{enabled:true});
 const sync=await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true});assert.equal(sync.status,200,JSON.stringify(sync.data));assert.equal(sync.data.read,1);assert.equal(sync.data.pages,2);
 const p=(await f.admin.call('/api/projects')).data.projects[0];assert.equal(p.title,'隔离麻将主题');assert.equal(p.requiredTheme,7);assert.equal(p.requiredListing,2);assert.equal(p.leaseUntil,null);assert.equal(p.deliveryGroups.length,10);assert.equal(p.requirements.known.theme,true);assert.equal(p.requirements.known.width,false);
 await f.admin.call(`/api/projects/${p.id}/publish`,'POST',{confirm:true});const m=await f.member('mahjong-worker');const claim=await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});assert.equal(claim.status,200);
 const base=(await exampleFiles())[0],assets=[];
 for(const [i,g] of p.deliveryGroups.filter(g=>g.required).entries()){
  const file={name:`group-${i}.png`,bytes:Buffer.concat([base.bytes,Buffer.from(`isolated-image-${i}`)])};originalFiles.set(file.name,file.bytes);const asset=await upload(m.client,p,file);assets.push({id:asset.id,category:g.category,groupKey:g.key});
 }
 const missing=await m.client.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'missing-group',assets:assets.map(a=>({...a,groupKey:''}))});assert.equal(missing.status,400);
 assert.equal((await m.client.call(`/api/projects/${p.id}/draft`,'PUT',{mode:'local',rootName:'测试图片',entries:[{path:'wind.png',name:'wind.png',category:'theme',groupKey:'wind',size:100,order:0}]})).status,200);
 assert.equal((await m.client.call(`/api/projects/${p.id}/draft`)).data.draft.entries[0].groupKey,'wind');
 assert.equal(calls.filter(call=>call.params?.name==='image_set_task_update'||call.params?.name==='file_upload').length,0);
 const submission=await m.client.call(`/api/projects/${p.id}/submissions`,'POST',{confirm:true,requestKey:'grouped-submit',assets});assert.equal(submission.status,201,JSON.stringify(submission.data));
 try{
  for(let i=0;i<80&&firstUploads.size<3;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(inFlight,3);
  let current=(await m.client.call(`/api/projects/${p.id}`)).data.submissions[0];
  assert.equal(current.job.status,'RUNNING');assert.equal(current.job.uploaded,0);
  firstUploads.values().next().value(!failUpload);
  for(let i=0;i<80;i++){
   if(failUpload?inFlight===2:calls.filter(call=>call.params?.name==='file_upload').length===4)break;
   await new Promise(r=>setTimeout(r,10));
  }
  current=(await m.client.call(`/api/projects/${p.id}`)).data.submissions[0];
  assert.equal(current.job.status,'RUNNING');assert.equal(current.job.uploaded,failUpload?0:1);
  assert.equal(calls.filter(call=>call.params?.arguments?.status==='SUCCEEDED').length,0);
 }finally{releaseUploads()}
 for(let i=0;i<80&&f.app.store.get('SELECT status FROM projects WHERE id=?',p.id).status==='SUBMITTING';i++)await new Promise(r=>setTimeout(r,10));
 if(failUpload){
  assert.equal(f.app.store.get('SELECT status FROM projects WHERE id=?',p.id).status,'NEEDS_ATTENTION');
  const {job}=(await m.client.call(`/api/projects/${p.id}`)).data.submissions[0];
  assert.equal(job.status,'UNCERTAIN');assert.equal(job.uploaded,2);
  assert.equal((await fs.readdir(path.join(f.dir,'assets'))).length,9);
  assert.equal(calls.filter(call=>call.params?.name==='file_upload').length,3);
  assert.equal(calls.filter(call=>call.params?.arguments?.status==='SUCCEEDED').length,0);
  return;
 }
 assert.equal(f.app.store.get('SELECT status FROM projects WHERE id=?',p.id).status,'SUBMITTED');
 assert.equal(peak,3);
 const writes=calls.filter(call=>call.params?.name==='image_set_task_update'||call.params?.name==='file_upload').map(call=>call.params);
 assert.deepEqual(writes[0].arguments,{taskId:'7355126769184768',runId:claim.data.project.runId,status:'PROCESSING'});
 assert.equal(writes.slice(1,-1).filter(call=>call.name==='file_upload').length,9);
 assert.equal(writes.at(-1).arguments.status,'SUCCEEDED');
 assert.ok(f.app.store.get('SELECT confirmed_at FROM source_delivery_windows WHERE project_id=? AND run_id=?',p.id,claim.data.project.runId));
 const success=calls.find(c=>c.params?.arguments?.status==='SUCCEEDED').params.arguments;assert.equal(success.taskId,'7355126769184768');assert.equal(success.runId,claim.data.project.runId);assert.equal(success.themeImages.wind.length,1);assert.equal(success.listingImages.solid_background.length,1);assert.equal(success.listingImages.lifestyle.length,1);assert.ok(!Object.hasOwn(success.themeImages,'flower'));assert.equal(submission.data.submission.assets[0].groupKey.length>0,true);
});

test('直接展示来源需求与HTTPS参考图片，失败同步不留半轮；未知对象不泄露',async t=>{
 const mock=remoteTransport({getTasks:args=>args.page===1?[{id:'auto-1',title:'直接展示',description:'完整需求',style:'手绘风格',referenceImages:['https://images.example.com/ref.png'],hidden:{token:'不得下发'}}]:[]});const f=await fixture(t,{transport:mock.transport});
 const response=await f.admin.call('/api/admin/sources','POST',{name:'直接展示测试',endpoint:'https://tasks.example.com/mcp',credential:'isolated-test-secret',config:{pageSize:1,autoPublish:true,requirementFields:[{label:'风格',path:'style'}],mediaFields:[{label:'参考图',path:'referenceImages'}]}});const sid=response.data.source.id;
 await f.admin.call(`/api/admin/sources/${sid}/test`,'POST',{confirm:true});await f.admin.call(`/api/admin/sources/${sid}`,'PATCH',{enabled:true});const sync=await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true});assert.equal(sync.status,200);
 const member=await f.member('direct-viewer'),data=(await member.client.call('/api/projects')).data,p=data.projects[0];assert.equal(p.status,'OPEN');assert.equal(p.requirements.media[0].url,'https://images.example.com/ref.png');assert.equal(p.requirements.fields[0].value,'手绘风格');assert.ok(!JSON.stringify(data).includes('不得下发'));
});

test('管理员代交付可续传来源已开启但回执模糊的窗口，同一编号写回完整分组并按来源实际结果确认',async t=>{
 const externalId='isolated-window-recovery',writes=[];
 let remoteStatus='PENDING',updated='',remotePayload=null,showProcessing=false,matchingTime=true;
 const transport=async(_source,_secret,message)=>{
   const reply=result=>({result:{jsonrpc:'2.0',id:message.id,result}});
   if(message.method==='initialize')return reply({protocolVersion:'2025-11-25'});
   if(message.method==='notifications/initialized')return {result:null};
   if(message.method==='tools/list')return reply({tools:[
     {name:'image_set_task_list',inputSchema:{properties:{status:{enum:['PENDING','PROCESSING','SUCCEEDED','FAILED']}}}},
     {name:'image_set_task_update',inputSchema:{required:['taskId'],properties:{status:{enum:['PROCESSING','SUCCEEDED','FAILED']},runId:{description:'开始、进度、首次结果和重试使用同一个批次 UUID；更新已成功任务时省略'}}}},
     {name:'file_upload',inputSchema:{required:['fileName','contentType','contentBase64']}}
   ]});
   const {name,arguments:args}=message.params;
   if(name==='image_set_task_list'){
     const include=args.pageNo===1&&(!args.status||args.status===remoteStatus)&&(remoteStatus!=='PROCESSING'||showProcessing);
     return reply({structuredContent:{list:include?[{id:externalId,theme:'隔离窗口恢复',category:'mahjong',status:remoteStatus,updateTime:matchingTime?updated:'2025-01-01T00:00:00',...(remotePayload||{})}]:[]}});
   }
   writes.push({name,args});
   if(name==='file_upload')return reply({structuredContent:{url:`https://files.example.com/${args.fileName}`}});
   if(args.status==='PROCESSING'){
     assert.equal(remoteStatus,'PENDING');remoteStatus='PROCESSING';
     updated=new Date(Date.now()+8*60*60*1000).toISOString().slice(0,-1);
     return reply({structuredContent:{message:'处理窗口已建立'}});
   }
   assert.equal(args.status,'SUCCEEDED');
   if(!args.runId){
     assert.equal(remoteStatus,'SUCCEEDED');assert.deepEqual(Object.keys(args),['taskId','status','themeImages']);
     remotePayload.themeImages={...remotePayload.themeImages,...args.themeImages};
     return reply({structuredContent:{success:true,status:'SUCCEEDED'}});
   }
   assert.equal(args.runId,writes[0].args.runId);
   remoteStatus='SUCCEEDED';remotePayload={themeImages:args.themeImages,listingImages:args.listingImages};
   return reply({structuredContent:{message:'结果已登记'}});
 };
 const f=await fixture(t,{transport});
 const created=await f.admin.call('/api/admin/sources','POST',{name:'窗口恢复测试',endpoint:'https://gm.bakeai.cn/mcp',credential:'isolated-test-secret',config:{itemsPath:'list',titlePath:'theme',pageParam:'pageNo',autoPublish:true,deliveryContract:'mahjong-v1'}});
 assert.equal(created.status,201);const sid=created.data.source.id;
 assert.equal((await f.admin.call(`/api/admin/sources/${sid}/test`,'POST',{confirm:true})).status,200);
 await f.admin.call(`/api/admin/sources/${sid}`,'PATCH',{enabled:true});
 assert.equal((await f.admin.call(`/api/admin/sources/${sid}/sync`,'POST',{confirm:true})).status,200);
 const p=(await f.admin.call('/api/projects')).data.projects[0];
 const owner=await f.member('recovery-owner'),other=await f.member('recovery-other');
 assert.equal((await owner.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true})).status,200);
 const projectPath=`/api/projects/${p.id}`;
 assert.equal((await f.admin.call(projectPath)).data.project.canOperateProjectWork,true);
 assert.equal((await f.admin.call('/api/deliveries')).data.deliveries[0].canStart,true);
 assert.equal((await owner.client.call('/api/deliveries')).data.deliveries[0].id,p.id);
 assert.deepEqual((await other.client.call('/api/deliveries')).data.deliveries,[]);
 assert.equal((await f.admin.call(projectPath+'/draft','PUT',{mode:'local',rootName:'测试',entries:[]})).status,200);
 assert.equal((await other.client.call(projectPath+'/draft','PUT',{mode:'local',rootName:'测试',entries:[]})).status,403);
 const sample=(await exampleFiles())[0],assets=[];
 for(const [i,g] of p.deliveryGroups.filter(g=>g.required).entries()){
   const asset=await upload(f.admin,p,{name:`recovery-${i}.png`,bytes:Buffer.concat([sample.bytes,Buffer.from(`window-test-${i}`)])});
   assets.push({id:asset.id,category:g.category,groupKey:g.key});
 }
 assert.equal(writes.length,0);
 const sent=await f.admin.call(projectPath+'/submissions','POST',{confirm:true,requestKey:'original-staged-version',assets});
 assert.equal(sent.status,201);
 const getJob=()=>f.app.store.get('SELECT * FROM jobs WHERE submission_id=?',sent.data.submission.id);
 for(let i=0;i<60&&getJob().status!=='UNCERTAIN';i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(getJob().status,'UNCERTAIN');assert.equal(writes.length,1);
 showProcessing=true;matchingTime=false;
 assert.equal((await f.admin.call(projectPath+'/retry','POST',{confirm:true,resumeWindow:true})).status,409);
 assert.equal(writes.length,1);
 matchingTime=true;
 assert.equal((await other.client.call(projectPath+'/retry','POST',{confirm:true,resumeWindow:true})).status,403);
 assert.equal((await f.admin.call(projectPath+'/retry','POST',{confirm:true,resumeWindow:true})).status,200);
 for(let i=0;i<60&&getJob().status!=='SENT';i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(getJob().status,'SENT');
 const history=(await owner.client.call('/api/deliveries')).data.deliveries[0];
 assert.equal(history.canStart,false);assert.equal(history.job.status,'SENT');
 assert.equal(history.job.version,1);assert.equal(history.job.uploaded,9);assert.equal(history.job.total,9);
 assert.equal(writes.filter(w=>w.args.status==='PROCESSING').length,1);
 assert.equal(writes.filter(w=>w.name==='file_upload').length,9);
 assert.equal(writes.at(-1).args.status,'SUCCEEDED');
 assert.equal((await owner.client.call(projectPath)).data.submissions[0].id,sent.data.submission.id);
 const sourceAsset=await owner.client.call(`/api/assets/${assets[0].id}`);
 assert.equal(sourceAsset.status,302);
 assert.equal(sourceAsset.headers.get('location'),remotePayload.themeImages.wind[0]);
 assert.equal(sourceAsset.headers.get('referrer-policy'),'no-referrer');
 assert.equal((await owner.client.call(projectPath)).data.submissions[0].assets.every(a=>a.sourceOnly===1),true);
 assert.deepEqual(await fs.readdir(path.join(f.dir,'assets')),[]);
 assert.equal((await other.client.call(`/api/assets/${assets[0].id}`)).status,403);
 assert.equal(f.app.store.get('SELECT assignee_id FROM projects WHERE id=?',p.id).assignee_id,owner.user.id);
 const original={submissionId:sent.data.submission.id,assetId:assets[0].id};
 const previewURL=`/api/assets/${original.assetId}?submissionId=${original.submissionId}&preview=1`;
 assert.equal((await owner.client.call(previewURL)).headers.get('location'),remotePayload.themeImages.wind[0]);
 assert.equal((await other.client.call(previewURL)).status,403);
 assert.equal((await owner.client.call(previewURL.replace(original.submissionId,'unrelated-version'))).status,404);
 assert.equal((await owner.client.call(projectPath)).data.project.canSupplementDelivery,true);
 assert.equal((await f.admin.call(projectPath)).data.project.canSupplementDelivery,true);
 const originalURL=remotePayload.themeImages.wind[0];
 saveSourceFeedbackRecord({store:f.app.store,source:{id:sid},payload:{externalId,title:'隔离任务反馈',status:'SUCCEEDED',message:'仅一张需要调整',ratings:[{url:originalURL,rating:'dislike'},{url:`${originalURL}?other`,rating:'dislike'}]}});
 const exactRating=(await owner.client.call(`/api/feedback?task=${externalId}`)).data.feedback[0].ratings;
 assert.equal(exactRating[0].delivery.submissionId,original.submissionId);assert.equal(exactRating[0].delivery.assetId,original.assetId);assert.equal(exactRating[0].delivery.canReplace,true);assert.equal(exactRating[1].delivery,null);
 assert.equal((await other.client.call(`/api/feedback?task=${externalId}&history=1`)).data.feedback.length,0);
 const ownerSnapshot=(await owner.client.call(`/api/feedback?task=${externalId}&view=cards`)).data.feedback[0];
 assert.equal((await other.client.call(`/api/feedback/snapshots/${ownerSnapshot.id}`)).status,404);
 const group=remotePayload.themeImages.wind;
 group.push('https://files.example.com/unchanged-peer.png');
 const listing=structuredClone(remotePayload.listingImages), untouched=remotePayload.themeImages.dragon;
 const params=new URLSearchParams({replaceSubmission:original.submissionId,replaceAsset:original.assetId});
 const updatedBytes=Buffer.concat([sample.bytes,Buffer.from('single-replacement')]);
 const uploadPath=projectPath+'/uploads?'+params;
 const headers={'Content-Type':'image/png','X-File-Name':'new-wind.png'};
 assert.equal((await other.client.call(uploadPath,'POST',updatedBytes,headers)).status,403);
 const unchanged=Buffer.concat([sample.bytes,Buffer.from('window-test-0')]);
 assert.equal((await owner.client.call(uploadPath,'POST',unchanged,headers)).status,409);
 assert.deepEqual(await fs.readdir(path.join(f.dir,'assets')),[]);
 const staged=await owner.client.call(uploadPath,'POST',updatedBytes,headers);
 assert.equal(staged.status,201,JSON.stringify(staged.data));
 const replacement={confirm:true,requestKey:'replace-wind',assets:[{id:staged.data.asset.id}],replacement:original};
 const initialWrites=writes.length;
 const res=await owner.client.call(projectPath+'/submissions','POST',replacement);
 assert.equal(res.status,201,JSON.stringify(res.data));
 assert.equal(res.data.submission.replacement,true);
 const job=()=>f.app.store.get('SELECT status FROM jobs WHERE submission_id=?',res.data.submission.id);
 for(let i=0;i<80&&job().status!=='SENT';i++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(job().status,'SENT');
 assert.equal(writes.length,initialWrites+2);
 assert.deepEqual(Buffer.from(writes.at(-2).args.contentBase64,'base64'),updatedBytes);
 assert.deepEqual(remotePayload.themeImages.wind,['https://files.example.com/new-wind.png','https://files.example.com/unchanged-peer.png']);
 assert.deepEqual(remotePayload.themeImages.dragon,untouched);
 assert.deepEqual(remotePayload.listingImages,listing);
 assert.equal((await owner.client.call(projectPath+'/submissions','POST',replacement)).status,200);
 assert.equal((await owner.client.call(projectPath+'/submissions','POST',{...replacement,requestKey:'stale-replacement'})).status,409);
 const final=(await owner.client.call(projectPath)).data.submissions;
 assert.equal(final[0].assets[0].canReplace,1);
 assert.equal(final[1].assets.find(a=>a.id===original.assetId).canReplace,0);
 assert.equal((await owner.client.call(`/api/feedback?task=${externalId}`)).data.feedback[0].ratings[0].delivery.canReplace,false);
 assert.equal(final[0].assets[0].sourceOnly,1);
 assert.deepEqual(await fs.readdir(path.join(f.dir,'assets')),[]);
 const out=path.join(f.dir,'backups');
 await exec(process.execPath,['scripts/backup.mjs'],{cwd:root,env:{...process.env,ORDERPLATFORM_DATA_DIR:f.dir,ORDERPLATFORM_BACKUP_DIR:out}});
 const [folder]=await fs.readdir(out);
 assert.deepEqual(await fs.readdir(path.join(out,folder,'assets')),[]);
 const restored=await createPlatform({projectRoot:root,dataDir:path.join(out,folder),resourceRoot:f.resources,getPort:()=>23456});
 try{
  assert.equal(restored.store.get("SELECT count(*) AS n FROM jobs WHERE status='SENT'").n,2);
  assert.equal(restored.store.get('SELECT remote_url FROM submission_assets WHERE submission_id=?',res.data.submission.id).remote_url,'https://files.example.com/new-wind.png');
 }finally{restored.close()}

});

test('暂存预检按项目和账号复用原图，重新暂存后旧清理确认失效，清理不碰来源和交付引用',async t=>{
 const mock=remoteTransport(),f=await fixture(t,{transport:mock.transport}),owner=await f.member('staging-owner'),other=await f.member('staging-other'),{p}=await linkedProject(f);
 const projectPath=`/api/projects/${p.id}`,plan=projectPath+'/staging-plan',staging='/api/admin/delivery-staging';
 await owner.client.call(projectPath+'/claim','POST',{confirm:true});
 const [image]=await exampleFiles(),hash=createHash('sha256').update(image.bytes).digest('hex');
 const entries=[{sha256:hash,size:image.bytes.length}],stage=await upload(owner.client,p,image);
 const calls=mock.calls.length;
 const preview=await owner.client.call(plan,'POST',{entries});assert.equal(preview.data.reusable,1);assert.equal(preview.data.assets,undefined);
 assert.equal((await other.client.call(plan,'POST',{entries,reserve:true})).status,403);
 assert.equal((await f.admin.call(plan,'POST',{entries,reserve:true})).data.reusable,0);
 assert.equal((await other.client.call(staging)).status,403);
 const markOld=()=>f.app.store.run("UPDATE assets SET staged_at='2000-01-01T00:00:00.000Z' WHERE id=?",stage.id);
 markOld();let deletion=(await f.admin.call(staging+'/preview','POST',{})).data;assert.equal(deletion.count,1);assert.equal(deletion.bytes,image.bytes.length);
 const resumed=await owner.client.call(plan,'POST',{entries,reserve:true});assert.deepEqual(resumed.data.assets,[{sha256:hash,id:stage.id}]);
 assert.equal((await f.admin.call(staging+'/cleanup','POST',{confirm:true,key:deletion.key})).status,409);
 assert.equal((await fs.readdir(path.join(f.dir,'assets'))).length,1);
 markOld();const holding=await upload(owner.client,p,{name:'referenced.png',bytes:Buffer.concat([image.bytes,Buffer.from('referenced')])});
 const run= f.app.store.get('SELECT run_id FROM projects WHERE id=?',p.id).run_id;
 f.app.store.run('INSERT INTO submissions VALUES(?,?,?,?,?,?,?,?,?)','retained-sub',p.id,owner.user.id,run,1,'retained-key','retained-digest','QUEUED','2000-01-01');
 f.app.store.run("INSERT INTO submission_assets(submission_id,asset_id,category,position) VALUES(?,?,'theme',0)",'retained-sub',holding.id);
 f.app.store.run("UPDATE assets SET staged_at='2000-01-01' WHERE id=?",holding.id);
 deletion=(await f.admin.call(staging+'/preview','POST',{})).data;assert.equal(deletion.count,1);
 const done=await f.admin.call(staging+'/cleanup','POST',{confirm:true,key:deletion.key});assert.equal(done.status,200);assert.equal(done.data.released,1);
 assert.equal((await f.admin.call(staging+'/cleanup','POST',{confirm:true,key:deletion.key})).status,409);
 assert.equal(f.app.store.get('SELECT local_copy FROM assets WHERE id=?',holding.id).local_copy,'PRESENT');
 assert.deepEqual((await f.admin.call(staging)).data.breakdown.map(row=>row.kind),['referenced']);
 assert.equal(mock.calls.length,calls);
});

test('来源明确拒绝后承接人继续原交付，复用已保存的逐图来源回执',async t=>{
 const mock=remoteTransport(),uploads=[];let reject=true;
 const f=await fixture(t,{transport:async(...params)=>{
   const message=params[2];if(message.params?.name==='file_upload'){
     const name=message.params.arguments.fileName;uploads.push(name);
     if(reject&&name==='retry.png')throw new Problem(413,'隔离测试：明确拒绝','REMOTE_REJECTED');
   }
   return mock.transport(...params);
 }}),owner=await f.member('retry-owner'),other=await f.member('retry-outsider'),{p}=await linkedProject(f),url=`/api/projects/${p.id}`;
 await owner.client.call(url+'/claim','POST',{confirm:true});
 const [one,two]=await exampleFiles(),a=await upload(owner.client,p,{...one,name:'received.png'}),b=await upload(owner.client,p,{...two,name:'retry.png'});
 const {data}=await owner.client.call(url+'/submissions','POST',{confirm:true,requestKey:'retry-case',assets:[{id:a.id,category:'listing'},{id:b.id,category:'theme'}]});
 const jobStatus=()=>f.app.store.get('SELECT status FROM jobs WHERE submission_id=?',data.submission.id).status;
 for(let i=0;i<60&&jobStatus()!=='FAILED';i++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(jobStatus(),'FAILED');assert.deepEqual(uploads,['received.png','retry.png']);
 assert.equal((await other.client.call(url+'/retry','POST',{confirm:true})).status,403);
 reject=false;assert.equal((await owner.client.call(url+'/retry','POST',{confirm:true})).status,200);
 for(let i=0;i<60&&jobStatus()!=='SENT';i++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(jobStatus(),'SENT');assert.deepEqual(uploads,['received.png','retry.png','retry.png']);
 assert.equal(mock.calls.filter(c=>c.params?.name==='image_set_task_update').length,1);
});

test('麻将批量交付容量覆盖来源各分组上限，通用来源规则保持不变',()=>{
 const capacity=deliveryCapacity({deliveryContract:'mahjong-v1',maxUploadMiB:10});
 assert.equal(capacity.maxImages,200);assert.equal(capacity.maxImageBytes,10*1024*1024);assert.equal(capacity.maxStagedBytes,2000*1024*1024);
 assert.equal(deliveryCapacity({}).maxImages,120);assert.equal(deliveryCapacity({}).maxStagedBytes,500*1024*1024);
});

test('旧作品编号和独立发送接口已停用，无法绕过正式任务交付',async t=>{
 const mock=remoteTransport(),f=await fixture(t,{transport:mock.transport}),m=await f.member('legacy-delivery');
 for(const endpoint of ['/api/batches','/api/batches/old/deliver-intent','/api/batches/old/images/old','/api/batches/old/deliver']){
   assert.equal((await m.client.call(endpoint,'POST',{confirm:true})).status,410);
 }
 assert.equal(mock.calls.length,0);
});

test('旧 ZIP 入口停止发送，原文件回执仍可由本人读取且不进入正式交付列表',async t=>{
 const mock=remoteTransport(),f=await fixture(t,{transport:mock.transport});
 const maker=await f.member('archive-maker'),other=await f.member('archive-other');
 const base='/api/workspace/shared/packages',recordId='PKG-HISTORICAL';
 const stamp=new Date().toISOString(),manifest=[{path:'主题/效果图/A.png',size:48}];
 f.app.store.run(`INSERT INTO folder_deliveries(id,user_id,work,digest,manifest_json,size,status,remote_url,created_at,sent_at)
   VALUES(?,?,?,?,?,?,'SENT',?,?,?)`,recordId,maker.user.id,'法斗','old-digest',JSON.stringify(manifest),48,'https://files.example.test/archive.zip',stamp,stamp);
 for(const action of ['upload','download'])assert.equal((await maker.client.call(base,'POST',{confirm:true,action,work:'法斗'})).status,410);
 assert.equal((await maker.client.call('/api/workspace/shared/package-preview?work=legacy')).status,410);
 assert.equal((await maker.client.call(base)).data.packages.length,1);
 const receipt=await maker.client.call(`${base}/${recordId}`);
 assert.equal(receipt.data.package.receipt,'https://files.example.test/archive.zip');
 assert.deepEqual(receipt.data.entries,manifest);
 assert.equal((await other.client.call(`${base}/${recordId}`)).status,404);
 assert.deepEqual((await other.client.call(base)).data.packages,[]);
 assert.deepEqual((await maker.client.call('/api/deliveries')).data.deliveries,[]);
 assert.equal(mock.calls.length,0);
});

test('正式部署冻结本次启动时的静态页面，后续代码编辑要待重载才发布',async t=>{
 const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-frozen-static-'));let port=0;
 const projectRoot=path.join(dir,'project'),dataDir=path.join(dir,'data');await fs.mkdir(projectRoot);
 for(const file of ['index.html','app.js','app.css','activity.js','log-management.js','package-delivery.js','shared-workspace.js','workspace.js'])await fs.writeFile(path.join(projectRoot,file),`${file}:已启动版本`);
 const runtime={ssoRequired:false,publicOrigin:'',parentOrigins:[]};
 const app=await createPlatform({projectRoot,dataDir,resourceRoot:projectRoot,getPort:()=>port,runtime,freezeStatic:true});
 const server=createServer(app.handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));port=server.address().port;
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));app.close();await fs.rm(dir,{recursive:true,force:true})});
 await fs.writeFile(path.join(projectRoot,'app.js'),'app.js:未发布版本');
 const response=await fetch(`http://127.0.0.1:${port}/app.js`,{headers:{Host:`127.0.0.1:${port}`,'X-OrderPlatform':'1'}});
 assert.equal(response.status,200);assert.equal(await response.text(),'app.js:已启动版本');
});
