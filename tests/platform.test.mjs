import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createPlatform } from '../lib/platform.mjs';
import { inspectImage } from '../lib/images.mjs';
import { validateEndpoint, configOf, MCP, taskRequirements } from '../lib/mcp.mjs';
import { checkDeployment } from '../scripts/check-deployment.mjs';
import { Problem } from '../lib/store.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const password='test-only-strong-password-2026';
async function fixture(t,options={}){
 const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-test-'));let port=0;
 const resources=path.join(dir,'resources');await fs.cp(path.join(root,'work/resource-root'),resources,{recursive:true});
 const app=await createPlatform({projectRoot:root,dataDir:dir,resourceRoot:resources,getPort:()=>port,...options});
 const server=createServer(app.handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));port=server.address().port;const base=`http://127.0.0.1:${port}`;
 t.after(async()=>{await new Promise(resolve=>server.close(resolve));app.close();await fs.rm(dir,{recursive:true,force:true})});
 function client(){let cookie='',csrf='';return {async call(url,method='GET',data,extra={}){const headers={'Connection':'close','X-OrderPlatform':'1',Origin:base,...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{}),...extra};let body;if(data!==undefined){if(Buffer.isBuffer(data)){body=data}else{body=JSON.stringify(data);headers['Content-Type']='application/json'}}const response=await fetch(base+url,{method,headers,body});const contentType=response.headers.get('content-type')||'';const result=contentType.includes('application/json')?await response.json():await response.arrayBuffer();const set=response.headers.get('set-cookie');if(set)cookie=set.split(';')[0];if(result.csrf)csrf=result.csrf;return {status:response.status,data:result,headers:response.headers}},get csrf(){return csrf},get cookie(){return cookie}}}
 const admin=client();assert.equal((await admin.call('/api/setup','POST',{username:'owner',name:'测试管理员',password})).status,200);
 async function member(username){const r=await admin.call('/api/admin/users','POST',{username,name:`测试成员 ${username}`,password,role:'member'});assert.equal(r.status,201);const c=client();assert.equal((await c.call('/api/login','POST',{username,password})).status,200);return {client:c,user:r.data.user}}
 async function project(overrides={}){const r=await admin.call('/api/projects','POST',{title:'测试麻将组图',description:'测试任务要求，非真实外部项目。',requiredTheme:1,requiredListing:1,minWidth:10,minHeight:10,resourcePath:'demo',...overrides});assert.equal(r.status,201,JSON.stringify(r.data));return r.data.project}
 return {app,admin,member,project,client,base,dir,resources};
}
async function exampleFiles(){const files=[['demo/主题图/海盐蓝-主题封面.png','主题.png'],['demo/展示图/雾金-展示成品.png','展示.png']];return Promise.all(files.map(async([p,name])=>({bytes:await fs.readFile(path.join(root,'work/resource-root',p)),name})))}
async function upload(c,p,file){const r=await c.call(`/api/projects/${p.id}/uploads`,'POST',file.bytes,{'Content-Type':'image/png','X-File-Name':encodeURIComponent(file.name)});assert.ok([200,201].includes(r.status),JSON.stringify(r.data));return r.data.asset}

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

function remoteTransport({uncertain=false,uploadAvailable=true,getTasks,expiresAt}={}) {
 const calls=[];
 const transport=async(source,secret,message)=>{
   calls.push({sourceId:source.id,secret,method:message.method,params:message.params});
   const response=result=>({result:{jsonrpc:'2.0',id:message.id,result},session:'test-session'});
   if(message.method==='initialize')return response({protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'测试来源',version:'1'}});
   if(message.method==='notifications/initialized')return {result:null};
   if(message.method==='tools/list')return response({tools:[{name:'image_set_task_list',inputSchema:{required:['page','pageSize']}},{name:'image_set_task_update',inputSchema:{required:['taskId','runId','status']}},...(uploadAvailable?[{name:'file_upload',inputSchema:{required:['fileName','contentType','contentBase64']}}]:[])]});
   const {name,arguments:args}=message.params;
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
 const updates=mock.calls.filter(c=>c.params?.name==='image_set_task_update').map(c=>c.params.arguments);assert.equal(updates.length,3);assert.ok(updates.every(c=>c.taskId==='000012345678901234567890'&&c.runId===claim.data.project.runId));assert.equal(updates[2].status,'SUCCEEDED');assert.equal(updates[2].themeImages.length,1);assert.equal(updates[2].listingImages.length,1);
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

test('内部释放及终止保留处理记录，外部终止使用相同处理标识',async t=>{
 const mock=remoteTransport(),f=await fixture(t,{transport:mock.transport}),m=await f.member('artist'),p=await f.project();
 const claimed=await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 assert.equal((await m.client.call(`/api/projects/${p.id}/release`,'POST',{confirm:true})).status,200);assert.equal(f.app.store.get('SELECT status FROM attempts WHERE id=?',claimed.data.project.runId).status,'RELEASED');
 await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});
 const failed=await m.client.call(`/api/projects/${p.id}/terminate`,'POST',{confirm:true,reason:'测试终止'});assert.equal(failed.status,200);assert.equal(failed.data.project.status,'FAILED');
 const {p:external}=await linkedProject(f);const claim=await m.client.call(`/api/projects/${external.id}/claim`,'POST',{confirm:true});
 const result=await m.client.call(`/api/projects/${external.id}/terminate`,'POST',{confirm:true,reason:'测试来源终止'});assert.equal(result.status,200);
 const update=mock.calls.find(c=>c.params?.arguments?.status==='FAILED').params.arguments;assert.equal(update.runId,claim.data.project.runId);assert.equal(update.failReason,'测试来源终止');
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

test('来源明确提供期限时原样使用，不套内部窗口；来源拒绝过期处理时不误报成功',async t=>{
 let expiresAt=new Date(Date.now()+5*60000).toISOString();const mock=remoteTransport({expiresAt:()=>expiresAt}),f=await fixture(t,{transport:mock.transport}),m=await f.member('remote-time'),{p}=await linkedProject(f);
 const r=await m.client.call(`/api/projects/${p.id}/claim`,'POST',{confirm:true});assert.equal(r.data.project.leaseUntil,expiresAt);
 expiresAt=new Date(Date.now()+15*60000).toISOString();assert.equal((await m.client.call(`/api/projects/${p.id}/progress`,'POST',{progress:10})).data.project.leaseUntil,expiresAt);
 f.app.store.run('UPDATE projects SET lease_until=? WHERE id=?',new Date(Date.now()-1000).toISOString(),p.id);const progress=await m.client.call(`/api/projects/${p.id}/progress`,'POST',{progress:10});assert.equal(progress.status,409);assert.equal(f.app.store.get('SELECT status FROM projects WHERE id=?',p.id).status,'NEEDS_ATTENTION');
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
