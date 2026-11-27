import path from 'node:path';
import { promises as fs, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { Store, Problem, check, text, integer, now, id, safeJSON } from './store.mjs';
import { Vault, passwordHash, verifyPassword, token, hashToken, guards, limited, equal, verifySsoTicket } from './security.mjs';
import { imageTypes, inspectImage, maxImageBytes } from './images.mjs';
import { MCP, configOf, validateEndpoint, at, confirmed, capabilities, parseMcpConfig, taskRequirements } from './mcp.mjs';
import { runtimeConfig, introspectIdentity, requireTicketBinding } from './sso.mjs';

const writableStates = ['PROCESSING','CHANGES_REQUESTED'];
const statusNames = {DRAFT:'待发布',OPEN:'待承接',CLAIM_PENDING:'正在确认',PROCESSING:'制作中',CHANGES_REQUESTED:'需要调整',SUBMITTING:'正在交付',SUBMITTED:'已提交',COMPLETED:'已确认',FAILED:'已终止',NEEDS_ATTENTION:'需要核对',ARCHIVED:'已归档'};
const activityPages={market:'项目广场',mine:'我的项目',delivery:'作品预览',messages:'消息中心',overview:'运营概览',sources:'合作渠道',members:'成员管理',activity:'访问记录'};
const adminPages=new Set(['overview','sources','members','activity']);
const contained=(root,target)=>{const rel=path.relative(root,target);return rel===''||rel!=='..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel)};
const username=value=>{const s=text(value,'登录名',40).toLowerCase();check(/^[a-z0-9][a-z0-9._-]{2,39}$/.test(s),'登录名为 3 至 40 位字母、数字、点、下划线或短横线。');return s};
const publicUser=u=>u?{id:u.id,username:u.username,name:u.name,role:u.role,active:u.active!==0,identitySource:u.identitySource||'local',...(u.workbenchUserId?{workbenchUserId:u.workbenchUserId}:{})}:null;
function relativePath(value){check(typeof value==='string'&&value.length<=1000,'路径格式不正确。');const v=value.replaceAll('\\','/');check(!v.includes('\0')&&!v.startsWith('/')&&!/^[a-z]:/i.test(v)&&!v.split('/').includes('..'),'只允许授权资源目录内的相对路径。');return v.replace(/^\.\//,'').replace(/\/$/,'')}
function cookie(req,secure=false){const raw=req.headers.cookie||'',name=secure?'__Host-orderplatform_session':'orderplatform_session';return raw.split(';').map(v=>v.trim()).find(v=>v.startsWith(`${name}=`))?.slice(name.length+1).match(/^[A-Za-z0-9_-]+$/)?.[0]}
async function body(req,max=512*1024){let size=0;const chunks=[];for await(const c of req){size+=c.length;if(size>max){req.resume();throw new Problem(413,'请求内容超过大小限制。')}chunks.push(c)}return Buffer.concat(chunks)}
async function jsonBody(req){check((req.headers['content-type']||'').split(';')[0]==='application/json','请使用 JSON 格式提交。',415);try{return JSON.parse((await body(req)).toString('utf8'))}catch(e){if(e instanceof Problem)throw e;throw new Problem(400,'提交内容不是有效的 JSON。')}}
export function send(res,status,value,headers={}){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers});res.end(JSON.stringify(value))}

export async function createPlatform({projectRoot,dataDir=path.join(projectRoot,'.data'),resourceRoot=path.join(projectRoot,'work/resource-root'),getPort,transport,runtime=runtimeConfig(),identityTransport}={}){
  const store=new Store(dataDir),vault=new Vault(dataDir),mcp=new MCP(vault,transport),limits=new Map();
  const assetsDir=path.join(dataDir,'assets');await fs.mkdir(assetsDir,{recursive:true,mode:0o700});
  const dummy=await passwordHash(token());let uploads=0,workerActive=false,closed=false;
  const {ssoRequired,publicOrigin,parentOrigins}=runtime;
  const projectWrites=new Set();
  const sourceWrites=new Set();
  const requireAdmin=u=>check(u.role==='admin','此操作仅向管理员开放。',403);
  const projectBy=idValue=>{const p=store.get('SELECT p.*,u.name AS assignee_name,s.name AS source_name FROM projects p LEFT JOIN users u ON u.id=p.assignee_id LEFT JOIN sources s ON s.id=p.source_id WHERE p.id=?',idValue);check(p,'项目不存在。',404);return p};
  const canRead=(u,p)=>u.role==='admin'||p.assignee_id===u.id||p.status==='OPEN';
  const canWork=(u,p)=>p.assignee_id===u.id;
  const leaseValid=p=>p.source_id&&!p.lease_until||p.lease_until>now();
  function work(u,p){check(canWork(u,p),'只有当前承接成员可以整理和提交本项目。',403);check(writableStates.includes(p.status),'当前状态不能修改作品，请先核对项目状态。',409);check(leaseValid(p),'本次制作窗口已失效，请刷新项目。',409)}
  function audit(u,action,p,detail=''){store.audit(u,action,p?.id||p||null,detail)}
  function expire(){
    for(const p of store.all("SELECT * FROM projects WHERE status IN ('PROCESSING','CHANGES_REQUESTED') AND lease_until<=?",now())){
      store.atomic(()=>{store.run('UPDATE projects SET status=?,assignee_id=?,progress=0,updated_at=?,revision=revision+1 WHERE id=?',p.source_id?'NEEDS_ATTENTION':'OPEN',p.source_id?p.assignee_id:null,now(),p.id);store.run("UPDATE attempts SET status='EXPIRED',ended_at=? WHERE id=?",now(),p.run_id);if(p.assignee_id)store.notify(p.assignee_id,p.id,'制作窗口已到期',p.source_id?'请联系管理员核对合作方状态。':'项目已回到待承接列表，原制作记录已保留。');audit(null,'制作窗口到期',p)});
    }
  }
  function projectJSON(p,u){return {id:p.id,title:p.title,description:p.description,requirements:p.source_id?safeJSON(store.get('SELECT content_json FROM project_requirements WHERE project_id=?',p.id)?.content_json,{fields:[],known:{}}):null,category:p.category,status:p.status,statusName:statusNames[p.status]||p.status,assigneeId:p.assignee_id,assigneeName:p.assignee_name||'',progress:p.progress,leaseUntil:p.lease_until,leaseHours:p.source_id?null:p.lease_hours,deliveryAvailable:!p.source_id||!!sourceBy(p.source_id).enabled&&capabilities(sourceBy(p.source_id)).upload,maxUploadMiB:p.source_id?configOf(safeJSON(sourceBy(p.source_id).config_json)).maxUploadMiB:50,requiredTheme:p.required_theme,requiredListing:p.required_listing,minWidth:p.min_width,minHeight:p.min_height,hasServerResources:!!p.resource_path,sourceName:p.source_name||'平台项目',external:!!p.source_id,runId:canWork(u,p)||u.role==='admin'?p.run_id:null,revision:p.revision,createdAt:p.created_at,updatedAt:p.updated_at,...(u.role==='admin'?{resourcePath:p.resource_path,sourceId:p.source_id,externalId:p.external_id}:{})}}
  function submissionJSON(row){return {...row,assets:store.all('SELECT a.id,a.name,a.mime,a.size,a.width,a.height,sa.category,sa.position FROM submission_assets sa JOIN assets a ON a.id=sa.asset_id WHERE sa.submission_id=? ORDER BY sa.category,sa.position',row.id).map(a=>({...a,url:`/api/assets/${a.id}`})),job:store.get('SELECT id,status,error FROM jobs WHERE submission_id=?',row.id)||null}}
  function projectDetail(p,u){check(canRead(u,p),'无权查看该项目。',403);const privileged=u.role==='admin'||canWork(u,p);return {project:projectJSON(p,u),submissions:privileged?store.all('SELECT * FROM submissions WHERE project_id=? ORDER BY version DESC',p.id).map(submissionJSON):[],feedback:privileged?store.all('SELECT f.*,u.name AS author_name FROM feedback f LEFT JOIN users u ON u.id=f.author_id WHERE project_id=? ORDER BY f.created_at DESC LIMIT 100',p.id).map(f=>({...f,ratings:safeJSON(f.ratings_json,[]),ratings_json:undefined})):[]}}
  function notifyAdmins(p,title,message){for(const u of store.all("SELECT id FROM users WHERE active=1 AND role='admin'"))store.notify(u.id,p.id,title,message)}
  async function authorizeBinding(u,binding){
    try{const live=await introspectIdentity(runtime,binding,identityTransport);store.run('UPDATE users SET name=?,role=? WHERE id=?',live.name||u.name,live.role,u.id);if(live.accountName)store.run('UPDATE identities SET account_name=? WHERE user_id=?',live.accountName,u.id);return {...u,name:live.name||u.name,role:live.role,identitySource:'workbench',workbenchUserId:binding.subject}}catch(e){if(e.code==='SSO_REVOKED')store.run('DELETE FROM sessions WHERE user_id=?',u.id);throw e}
  }
  async function auth(req){const t=cookie(req,!!publicOrigin);if(!t)return null;const u=store.get('SELECT u.*,s.csrf,s.hash AS session_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires_at>? AND u.active=1',hashToken(t),now());if(!u)return null;const binding=store.get('SELECT * FROM sso_sessions WHERE hash=?',u.session_hash);if(ssoRequired&&!binding)return null;return binding?authorizeBinding(u,binding):u}
  function session(res,u,binding){const raw=token(),csrf=token(),hash=hashToken(raw);store.atomic(()=>{store.run('INSERT INTO sessions VALUES(?,?,?,?)',hash,u.id,csrf,new Date(Date.now()+8*3600000).toISOString());if(binding)store.run('INSERT INTO sso_sessions VALUES(?,?,?,?,?)',hash,runtime.issuer,binding.subject,binding.entry_id,binding.host_session)});const cookieFlags=publicOrigin?'HttpOnly; Secure; SameSite=None':'HttpOnly; SameSite=Strict';return send(res,200,{user:publicUser(u),csrf},{'Set-Cookie':`${publicOrigin?'__Host-orderplatform_session':'orderplatform_session'}=${raw}; ${cookieFlags}; Path=/; Max-Age=28800`})}
  function ssoUsername(issuer,subject){return `sso_${hashToken(`${issuer}\0${subject}`).slice(0,32)}`}
  async function exchangeSso(req,res,payload){
    const binding=requireTicketBinding(payload,runtime);
    const live=await introspectIdentity(runtime,binding,identityTransport);
    const existing=store.get('SELECT u.* FROM identities i JOIN users u ON u.id=i.user_id WHERE i.issuer=? AND i.subject=?',payload.iss,payload.userId);
    check(!existing||existing.active,'本平台访问已被暂停，请联系负责人。',403);
    const display=text(live.name||payload.displayName||payload.username||payload.userId,'显示名称',60);
    const role=live.role,stamp=now();
    let user=existing;
    store.atomic(()=>{
      if(!user){
        const uid=id();
        store.run('INSERT INTO users VALUES(?,?,?,?,?,?,?)',uid,ssoUsername(payload.iss,payload.userId),display,`sso:${token()}`,role,1,stamp);
        store.run('INSERT INTO identities(issuer,subject,user_id,created_at,updated_at) VALUES(?,?,?,?,?)',payload.iss,payload.userId,uid,stamp,stamp);
        user=store.get('SELECT * FROM users WHERE id=?',uid);
      }else{
        store.run('UPDATE users SET name=?,role=? WHERE id=?',display,role,user.id);
        store.run('UPDATE identities SET updated_at=? WHERE issuer=? AND subject=?',stamp,payload.iss,payload.userId);
        user=store.get('SELECT * FROM users WHERE id=?',user.id);
      }
      const accountName=live.accountName||(typeof payload.username==='string'&&!/[\u0000-\u001f]/.test(payload.username)?payload.username.trim().slice(0,80):'');
      if(accountName)store.run('UPDATE identities SET account_name=? WHERE user_id=?',accountName,user.id);
      store.run('DELETE FROM sso_replays WHERE expires_at<=?',stamp);
      check(!store.get('SELECT jti FROM sso_replays WHERE jti=?',payload.jti),'工作台身份票据已经使用，请重新进入。',401,'SSO_REPLAYED');
      store.run('INSERT INTO sso_replays VALUES(?,?)',payload.jti,new Date(payload.exp*1000).toISOString());
      const previous=cookie(req,!!publicOrigin);if(previous)store.run('DELETE FROM sessions WHERE hash=?',hashToken(previous));
      audit({id:user.id},'工作台身份进入',null,`${payload.iss}:${payload.userId}`);
    });
    return session(res,{...user,identitySource:'workbench',workbenchUserId:binding.subject},binding);
  }
  function sourceBy(sourceId){const s=store.get('SELECT * FROM sources WHERE id=?',sourceId);check(s,'合作渠道不存在。',404);return s}
  function observe(sourceId,kind,outcome,detail){store.run('INSERT INTO source_observations VALUES(?,?,?,?,?) ON CONFLICT(source_id,kind) DO UPDATE SET outcome=excluded.outcome,detail_json=excluded.detail_json,checked_at=excluded.checked_at',sourceId,kind,outcome,JSON.stringify(detail),now())}
  const sourceJSON=s=>({id:s.id,name:s.name,endpoint:s.endpoint,enabled:!!s.enabled,hasCredential:!!s.secret,config:safeJSON(s.config_json),tools:safeJSON(s.tools_json).map(t=>t.name),capabilities:capabilities(s),lastSync:s.last_sync,observations:store.all('SELECT kind,outcome,detail_json,checked_at FROM source_observations WHERE source_id=?',s.id).map(o=>({kind:o.kind,outcome:o.outcome,detail:safeJSON(o.detail_json),checkedAt:o.checked_at})),projects:store.get("SELECT COUNT(*) AS total,COALESCE(SUM(status='DRAFT'),0) AS drafts,COALESCE(SUM(status='OPEN'),0) AS open FROM projects WHERE source_id=?",s.id)});
  function readiness(){
    const sources=store.all('SELECT * FROM sources').map(sourceJSON);
    const imported=store.get("SELECT COUNT(*) AS total,COALESCE(SUM(status='DRAFT'),0) AS drafts,COALESCE(SUM(status='OPEN'),0) AS open FROM projects WHERE source_id IS NOT NULL");
    const identities=store.get('SELECT COUNT(*) AS n FROM identities').n;
    const checks=[
      {label:'平台侧来源配置',state:sources.length?'configured':'pending',detail:sources.length?`已登记 ${sources.length} 个来源；凭证仅保存在服务端。`:'尚未登记来源，成员不会看到外部需求。'},
      {label:'来源读取记录',state:sources.some(s=>s.lastSync)?'observed':'pending',detail:sources.some(s=>s.lastSync)?`已有成功读取记录；已保存 ${imported.total} 项，其中待审核 ${imported.drafts} 项、待承接 ${imported.open} 项。`:'尚无成功读取记录，保存配置或工具检查不代表已读到真实需求。'},
      {label:'成员展示',state:imported.open?'observed':'pending',detail:imported.open?`${imported.open} 项来源需求已发布，可由授权成员查看。`:'尚无已发布的来源需求；读取后请到项目管理核对并发布。'},
      {label:'统一身份与正式地址',state:ssoRequired&&publicOrigin?'configured':'pending',detail:ssoRequired&&publicOrigin?'正式身份与地址已配置，仍须核验代理和工作台实际接入。':'当前为本机开发模式，不能把本机地址作为成员共享链接。'},
      {label:'工作台身份进入记录',state:identities?'observed':'pending',detail:identities?`已有 ${identities} 个工作台身份映射；历史进入记录不代表当前会话仍有权限。`:'尚无工作台身份成功进入记录。'},
      {label:'跨电脑验收',state:'manual',detail:'须用两台实际成员电脑验证 HTTPS 访问、账号归属、承接、预览和撤权；配置检查不能证明成员网络可达。'}
    ];
    return {mode:ssoRequired?'workbench-sso':'local-development',publicOrigin:publicOrigin||null,memberAccessVerified:false,imported,checks};
  }
  function deliveryReady(p){if(!p.source_id)return;const source=sourceBy(p.source_id);check(source.enabled,'项目合作渠道未启用。',409);check(capabilities(source).upload,'来源文件接收能力尚未配置，当前可预览整理，请联系负责人后再交付。',409,'UPLOAD_UNAVAILABLE')}
  async function jobAuthorization(submission){if(!ssoRequired)return;const binding=store.get('SELECT b.*,u.* FROM sso_sessions b JOIN sessions s ON s.hash=b.hash JOIN users u ON u.id=s.user_id WHERE s.user_id=? AND s.expires_at>? AND u.active=1 ORDER BY s.expires_at DESC LIMIT 1',submission.user_id,now());check(binding,'交付成员的工作台会话已失效，成果保留，请重新进入后核对重试。',403);await authorizeBinding(binding,binding)}
  async function safeResourceRoot(u,p){check(u.role==='admin'||canWork(u,p),'请先承接项目再读取项目资源。',403);check(p.resource_path,'当前项目未配置服务器资源，请选择本机文件夹。',409);const rootReal=await fs.realpath(resourceRoot),target=await fs.realpath(path.resolve(resourceRoot,relativePath(p.resource_path)));check(contained(rootReal,target),'项目资源超出授权范围。',403);return target}
  async function safeResourceTarget(u,p,rel){const root=await safeResourceRoot(u,p),target=await fs.realpath(path.resolve(root,relativePath(rel)||'.'));check(contained(root,target),'不允许访问授权范围外的资源。',403);return {root,target}}
  async function remoteProgress(p,status,extra={}){
    const source=sourceBy(p.source_id);check(source.enabled,'项目合作渠道未启用，请联系管理员。',409);const config=configOf(safeJSON(source.config_json));
    const result=await mcp.call(source,config.updateTool,{taskId:p.external_id,runId:p.run_id,status,...extra});check(confirmed(result,status),'合作渠道未明确确认本次操作，需核对状态。',502,'REMOTE_UNCERTAIN');
    const lease=at(result,config.leasePath)||at(result.data,config.leasePath);
    if(status==='PROCESSING'&&lease){check(typeof lease==='string'&&Number.isFinite(Date.parse(lease))&&Date.parse(lease)>Date.now(),'合作方返回的处理窗口不可用，请先核对状态。',502,'REMOTE_UNCERTAIN');store.run('UPDATE projects SET lease_until=? WHERE id=? AND run_id=?',new Date(lease).toISOString(),p.id,p.run_id)}
    return result;
  }
  async function runJob(job){
    const submission=store.get('SELECT * FROM submissions WHERE id=?',job.submission_id),p=projectBy(submission.project_id);
    check(p.status==='SUBMITTING'&&p.run_id===submission.run_id,'项目处理窗口或提交状态已改变，已停止回传。',409);
    check(leaseValid(p),'制作窗口已过期，已停止回传。',409);deliveryReady(p);await jobAuthorization(submission);
    const source=sourceBy(p.source_id);check(source.enabled,'项目合作渠道未启用。',409);const config=safeJSON(source.config_json);
    const files=store.all('SELECT a.*,sa.category,sa.position,sa.remote_url FROM submission_assets sa JOIN assets a ON a.id=sa.asset_id WHERE sa.submission_id=? ORDER BY sa.category,sa.position',submission.id);
    for(const f of files){
      if(f.remote_url)continue;
      await jobAuthorization(submission);
      check(leaseValid(projectBy(p.id)),'制作窗口已失效，停止后续发送。',409);
      check(sourceBy(p.source_id).enabled,'合作渠道已停用，停止后续作品发送。',409);
      check(f.size<=config.maxUploadMiB*1024*1024,`图片超过该渠道 ${config.maxUploadMiB} MiB 上传上限，请重新整理。`,413);
      const bytes=await fs.readFile(path.join(assetsDir,f.storage));
      const result=await mcp.call(source,config.uploadTool,{fileName:f.name,contentType:f.mime,contentBase64:bytes.toString('base64')});
      const value=result.url||result.data?.url;let url;try{url=new URL(value)}catch{throw new Problem(502,'合作渠道未返回有效的成果地址，需先核对上传结果。','REMOTE_UNCERTAIN')}
      check(url.protocol==='https:'&&!url.username&&!url.password,'合作渠道返回的成果地址不符合要求，请先核对上传结果。',502,'REMOTE_UNCERTAIN');
      store.run('UPDATE submission_assets SET remote_url=? WHERE submission_id=? AND asset_id=?',url.href,submission.id,f.id);f.remote_url=url.href;
    }
    const latest=projectBy(p.id);check(leaseValid(latest)&&latest.run_id===submission.run_id,'制作窗口已失效，成果已保留，停止回传。',409);await jobAuthorization(submission);
    await remoteProgress(latest,'SUCCEEDED',{themeImages:files.filter(f=>f.category==='theme').map(f=>f.remote_url),listingImages:files.filter(f=>f.category==='listing').map(f=>f.remote_url)});
    store.atomic(()=>{store.run("UPDATE submissions SET status='SENT' WHERE id=?",submission.id);store.run("UPDATE jobs SET status='SENT',error='',updated_at=? WHERE id=?",now(),job.id);store.run("UPDATE projects SET status='SUBMITTED',progress=99,updated_at=?,revision=revision+1 WHERE id=?",now(),p.id);store.notify(submission.user_id,p.id,'作品已送达合作方','合作方已确认收到，本次提交不代表验收结果。');audit({id:submission.user_id},'合作方确认接收',p,`交付版本 ${submission.version}`)});
  }
  async function drain(){if(workerActive||closed)return;workerActive=true;try{for(const job of store.all("SELECT * FROM jobs WHERE status='PENDING' ORDER BY created_at LIMIT 10")){store.run("UPDATE jobs SET status='RUNNING',updated_at=? WHERE id=?",now(),job.id);try{await runJob(job)}catch(e){const uncertain=e.code==='REMOTE_UNCERTAIN';store.atomic(()=>{store.run('UPDATE jobs SET status=?,error=?,updated_at=? WHERE id=?',uncertain?'UNCERTAIN':'FAILED',e instanceof Problem?e.message:'发送失败，请联系管理员核对连接。',now(),job.id);const sub=store.get('SELECT * FROM submissions WHERE id=?',job.submission_id);store.run("UPDATE projects SET status='NEEDS_ATTENTION',updated_at=?,revision=revision+1 WHERE id=?",now(),sub.project_id);store.notify(sub.user_id,sub.project_id,'交付需要处理',uncertain?'发送结果需要人工核对，作品已经保存。':'作品已经保存，请查看提交记录并联系管理员。');audit({id:sub.user_id},'交付异常',sub.project_id,uncertain?'结果待核对':'发送失败')})}}}finally{workerActive=false}}

  async function api(req,res,url){
    guards(req,getPort(),publicOrigin);expire();const method=req.method,pathname=url.pathname;
    limited(limits,`all:${req.socket.remoteAddress}`,600,60000);
    if(method==='GET'&&pathname==='/api/auth/config')return send(res,200,{ssoRequired,parentOrigins,entryId:ssoRequired?runtime.entryId:'',publicOrigin});
    if(method==='GET'&&pathname==='/api/health')return send(res,200,{ok:true,mode:ssoRequired?'workbench':'local-development',version:'0.3.0'});
    if(method==='POST'&&pathname==='/api/sso/exchange'){
      const b=await jsonBody(req);
      check(ssoRequired,'当前环境未开启工作台身份入口。',409,'SSO_DISABLED');
      limited(limits,`sso:${req.socket.remoteAddress}`,30,60000);
      const payload=verifySsoTicket(text(b.ticket,'工作台身份票据',12000),runtime.secret,{issuer:runtime.issuer,audience:runtime.audience});
      check(!store.get('SELECT jti FROM sso_replays WHERE jti=?',payload.jti),'工作台身份票据已经使用，请从工作台重新进入。',401,'SSO_REPLAYED');
      return exchangeSso(req,res,payload);
    }
    let u=await auth(req);
    if(method==='GET'&&pathname==='/api/session')return send(res,200,{setupRequired:!ssoRequired&&!store.get('SELECT id FROM users LIMIT 1'),ssoRequired,user:publicUser(u),csrf:u?.csrf||null});
    if(method==='POST'&&['/api/setup','/api/login'].includes(pathname)){
      check(!ssoRequired,'正式入口使用美术工作台身份进入，不开放独立账号登录。',403,'SSO_REQUIRED');
      limited(limits,`login:${req.socket.remoteAddress}`,12,15*60000);const data=await jsonBody(req),name=username(data.username);
      if(pathname==='/api/setup'){
        check(!store.get('SELECT id FROM users LIMIT 1'),'管理员已创建，请登录。',409);const display=text(data.name,'显示名称',60),hash=await passwordHash(data.password);
        const user={id:id(),username:name,name:display,role:'admin'};
        store.atomic(()=>{check(!store.get('SELECT id FROM users LIMIT 1'),'管理员已创建，请登录。',409);store.run('INSERT INTO users VALUES(?,?,?,?,?,?,?)',user.id,name,display,hash,'admin',1,now());audit(user,'创建首位管理员',null)});return session(res,user);
      }
      const user=store.get('SELECT * FROM users WHERE username=?',name);const valid=await verifyPassword(data.password,user?.password||dummy);
      check(user&&user.active&&valid,'登录名或密码不正确，或账号已停用。',401,'LOGIN_FAILED');audit(user,'登录',null);return session(res,user);
    }
    check(u,'请先登录工作台。',401,'AUTH_REQUIRED');
    if(!['GET','HEAD'].includes(method)){check(equal(req.headers['x-csrf-token'],u.csrf),'登录状态已变化，请刷新后重试。',403);limited(limits,`write:${u.id}`,180,60000)}
    if(method==='POST'&&pathname==='/api/logout'){store.atomic(()=>{audit(u,'退出接单平台',null);store.run('DELETE FROM sessions WHERE hash=?',u.session_hash)});return send(res,200,{ok:true},{'Set-Cookie':`${publicOrigin?'__Host-orderplatform_session':'orderplatform_session'}=; HttpOnly; ${publicOrigin?'Secure; SameSite=None':'SameSite=Strict'}; Path=/; Max-Age=0`})}
    if(method==='POST'&&pathname==='/api/activity/visit'){
      const b=await jsonBody(req);check(b&&typeof b==='object'&&!Array.isArray(b)&&Object.keys(b).every(k=>['route','projectId'].includes(k)),'访问记录仅接受页面与项目标识。');
      check(typeof b.route==='string'&&Object.hasOwn(activityPages,b.route),'访问页面不正确。');if(adminPages.has(b.route))requireAdmin(u);
      let project=null;if(b.projectId){check(b.route==='delivery','只有作品页面可关联项目。');const p=projectBy(text(b.projectId,'项目编号',100));check(canRead(u,p),'无权访问该项目。',403);project=p.id}
      limited(limits,`visit:${u.id}`,60,60000);store.recordActivity(u,{kind:'view',action:`浏览${activityPages[b.route]}`,route:b.route,project});return send(res,201,{ok:true});
    }
    if(method==='GET'&&pathname==='/api/admin/activity'){
      requireAdmin(u);const params=url.searchParams,clauses=[],args=[];
      const identity=params.get('identity')||'all',kind=params.get('kind')||'all';
      check(['all','workbench','local','system'].includes(identity)&&['all','access','view','operation'].includes(kind),'记录筛选条件不正确。');
      if(identity!=='all'){clauses.push('identity_source=?');args.push(identity)}if(kind!=='all'){clauses.push('kind=?');args.push(kind)}
      const q=params.get('q')||'';check(q.length<=100,'账号或操作关键词过长。');if(q){clauses.push("(instr(display_name,?)>0 OR instr(account_name,?)>0 OR instr(subject,?)>0 OR instr(action,?)>0 OR instr(project_title,?)>0)");args.push(q,q,q,q,q)}
      const from=params.get('from'),to=params.get('to');
      for(const [key,value] of [['from',from],['to',to]])if(value){check(value.length<=30&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value,'记录时间格式不正确。');clauses.push(`created_at ${key==='from'?'>=':'<='} ?`);args.push(value)}
      check(!from||!to||from<=to,'开始时间不能晚于结束时间。');
      const before=params.get('before');if(before){check(/^[1-9]\d{0,14}$/.test(before)&&Number.isSafeInteger(Number(before)),'分页位置不正确。');clauses.push('id<?');args.push(Number(before))}
      const rows=store.all(`SELECT * FROM activity_events ${clauses.length?'WHERE '+clauses.join(' AND '):''} ORDER BY id DESC LIMIT 51`,...args),hasMore=rows.length>50,records=rows.slice(0,50);
      return send(res,200,{records,hasMore,nextBefore:hasMore?records.at(-1).id:null});
    }
    if(method==='POST'&&pathname==='/api/password'){
      check(u.identitySource!=='workbench','请在美术工作台管理账号与密码。',403);
      const b=await jsonBody(req);check(await verifyPassword(b.currentPassword,u.password),'当前密码不正确。',403);const hash=await passwordHash(b.password);store.atomic(()=>{store.run('UPDATE users SET password=? WHERE id=?',hash,u.id);store.run('DELETE FROM sessions WHERE user_id=?',u.id);audit(u,'修改密码',null)});return session(res,u);
    }
    if(pathname==='/api/projects'&&method==='GET'){
      const rows=store.all('SELECT p.*,u.name AS assignee_name,s.name AS source_name FROM projects p LEFT JOIN users u ON u.id=p.assignee_id LEFT JOIN sources s ON s.id=p.source_id ORDER BY p.created_at DESC').filter(p=>canRead(u,p));
      return send(res,200,{projects:rows.map(p=>projectJSON(p,u)),favorites:store.all('SELECT project_id FROM favorites WHERE user_id=?',u.id).map(f=>f.project_id)});
    }
    if(pathname==='/api/projects'&&method==='POST'){
      requireAdmin(u);const b=await jsonBody(req),pid=id(),stamp=now();
      const title=text(b.title,'项目名称',120),description=text(b.description,'项目要求',10000),category=['主题组图','商品展示'].includes(b.category)?b.category:'主题组图';
      const rt=integer(b.requiredTheme??1,'主题作品数量',0,60),rl=integer(b.requiredListing??1,'展示作品数量',0,60);check(rt+rl>0,'至少需要一类交付作品。');
      const rp=relativePath(b.resourcePath||'');if(rp){const realRoot=await fs.realpath(resourceRoot),real=await fs.realpath(path.resolve(resourceRoot,rp));check(contained(realRoot,real)&&(await fs.stat(real)).isDirectory(),'服务器资源路径不可用。')}
      store.run('INSERT INTO projects(id,title,description,category,status,lease_hours,required_theme,required_listing,min_width,min_height,resource_path,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',pid,title,description,category,b.publish===false?'DRAFT':'OPEN',integer(b.leaseHours??24,'制作窗口小时数',1,168),rt,rl,integer(b.minWidth??1,'最小宽度',1,20000),integer(b.minHeight??1,'最小高度',1,20000),rp,stamp,stamp);
      audit(u,'创建项目',pid);return send(res,201,{project:projectJSON(projectBy(pid),u)});
    }
    let match=pathname.match(/^\/api\/projects\/([^/]+)(?:\/(.+))?$/);
    if(match){const p=projectBy(match[1]),action=match[2];check(canRead(u,p),'无权访问该项目。',403);
      if(!action&&method==='GET')return send(res,200,projectDetail(p,u));
      if(action==='favorite'&&method==='POST'){const b=await jsonBody(req);b.saved?store.run('INSERT OR IGNORE INTO favorites VALUES(?,?)',u.id,p.id):store.run('DELETE FROM favorites WHERE user_id=? AND project_id=?',u.id,p.id);return send(res,200,{saved:!!b.saved})}
      if(action==='claim'&&method==='POST'){
        const b=await jsonBody(req);check(b.confirm===true,'请先确认项目要求和必要的信息使用说明。');check(u.active,'账号不可用。',403);check(p.status==='OPEN','项目已被承接或状态发生变化。',409);
        const runId=id(),lease=p.source_id?null:new Date(Date.now()+p.lease_hours*3600000).toISOString();
        store.atomic(()=>{check(store.get('SELECT COUNT(*) AS n FROM projects WHERE assignee_id=? AND status IN (\'PROCESSING\',\'CHANGES_REQUESTED\',\'CLAIM_PENDING\')',u.id).n<5,'同时制作的项目已达 5 个，请先完成现有项目。',409);const result=store.run("UPDATE projects SET status=?,assignee_id=?,run_id=?,lease_until=?,progress=0,updated_at=?,revision=revision+1 WHERE id=? AND status='OPEN'",p.source_id?'CLAIM_PENDING':'PROCESSING',u.id,runId,lease,now(),p.id);check(result.changes===1,'项目已被其他成员承接。',409);store.run('INSERT INTO attempts VALUES(?,?,?,?,?,?)',runId,p.id,u.id,'PROCESSING',now(),null);audit(u,'承接项目',p);});
        if(p.source_id){try{const result=await remoteProgress({...p,run_id:runId},'PROCESSING');const config=configOf(safeJSON(sourceBy(p.source_id).config_json));const remoteLease=at(result,config.leasePath)||at(result.data,config.leasePath);if(remoteLease)check(Number.isFinite(Date.parse(remoteLease))&&Date.parse(remoteLease)>Date.now(),'合作方返回的处理窗口不可用。',502,'REMOTE_UNCERTAIN');store.run("UPDATE projects SET status='PROCESSING',lease_until=?,updated_at=? WHERE id=? AND run_id=?",remoteLease?new Date(remoteLease).toISOString():lease,now(),p.id,runId)}catch(e){const uncertain=e.code!=='REMOTE_REJECTED';store.run('UPDATE projects SET status=?,assignee_id=?,updated_at=? WHERE id=?',uncertain?'NEEDS_ATTENTION':'OPEN',uncertain?u.id:null,now(),p.id);store.run('UPDATE attempts SET status=?,ended_at=? WHERE id=?',uncertain?'UNCERTAIN':'REJECTED',now(),runId);throw e}}
        audit(u,'确认承接',p);return send(res,200,{project:projectJSON(projectBy(p.id),u)});
      }
      if(action==='progress'&&method==='POST'){work(u,p);const b=await jsonBody(req),progress=integer(b.progress,'制作进度',0,99);if(p.source_id)await remoteProgress(p,'PROCESSING',{progress});store.run('UPDATE projects SET progress=?,updated_at=?,revision=revision+1 WHERE id=?',progress,now(),p.id);audit(u,'更新制作进度',p,`${progress}%`);return send(res,200,{project:projectJSON(projectBy(p.id),u)})}
      if(action==='draft'&&method==='GET'){check(canWork(u,p),'无权查看此草稿。',403);const row=store.get('SELECT * FROM drafts WHERE project_id=? AND user_id=? AND run_id=?',p.id,u.id,p.run_id);return send(res,200,{draft:row?safeJSON(row.content_json):null,updatedAt:row?.updated_at})}
      if(action==='draft'&&method==='PUT'){
        work(u,p);const b=await jsonBody(req);check(Array.isArray(b.entries)&&b.entries.length<=2500,'草稿条目数量不正确。');
        const entries=b.entries.map(e=>{check(e&&['theme','listing','backup',''].includes(e.category),'作品分类不正确。');return {path:relativePath(e.path),name:text(e.name,'文件名',255),category:e.category,size:integer(e.size,'文件大小',0,maxImageBytes),modifiedAt:typeof e.modifiedAt==='string'?e.modifiedAt.slice(0,40):'',order:integer(e.order??0,'排列顺序',0,10000)}});
        const content={mode:b.mode==='server'?'server':'local',rootName:text(b.rootName||'','目录名称',255,true),entries};
        store.run('INSERT INTO drafts VALUES(?,?,?,?,?) ON CONFLICT(project_id,user_id,run_id) DO UPDATE SET content_json=excluded.content_json,updated_at=excluded.updated_at',p.id,u.id,p.run_id,JSON.stringify(content),now());return send(res,200,{savedAt:now()});
      }
      if(action==='uploads'&&method==='POST'){
        work(u,p);deliveryReady(p);limited(limits,`upload:${u.id}`,100,60000);check(uploads<2,'正在接收其他作品，请稍后重试。',429);check(Number(req.headers['content-length']||0)<=maxImageBytes,'图片超过 50 MiB。',413);uploads++;
        try{
          const uploadLimit=p.source_id?configOf(safeJSON(sourceBy(p.source_id).config_json)).maxUploadMiB*1024*1024:maxImageBytes;const bytes=await body(req,uploadLimit),info=inspectImage(bytes);check(info.mime===(req.headers['content-type']||'').split(';')[0],'图片内容与文件类型不一致。',415);
          let filename;try{filename=decodeURIComponent(req.headers['x-file-name']||'')}catch{throw new Problem(400,'文件名编码不正确。')}
          filename=text(filename,'文件名',255);check(!/[\\/]/.test(filename),'文件名不能包含目录。');const sha=createHash('sha256').update(bytes).digest('hex');
          const old=store.get('SELECT * FROM assets WHERE project_id=? AND user_id=? AND sha256=?',p.id,u.id,sha);if(old)return send(res,200,{asset:{id:old.id,name:old.name,size:old.size,mime:old.mime,width:old.width,height:old.height,sha256:old.sha256}});
          const total=store.get('SELECT COALESCE(SUM(size),0) AS n FROM assets WHERE project_id=?',p.id).n;check(total+bytes.length<=500*1024*1024,'本项目暂存作品已达 500 MiB，请联系管理员整理。',413);
          const aid=id(),storage=aid;await fs.writeFile(path.join(assetsDir,storage),bytes,{flag:'wx',mode:0o600});
          try{if(ssoRequired)await auth(req);work(u,projectBy(p.id));store.run('INSERT INTO assets VALUES(?,?,?,?,?,?,?,?,?,?,?)',aid,p.id,u.id,filename,storage,sha,bytes.length,info.mime,info.width,info.height,now())}catch(e){await fs.unlink(path.join(assetsDir,storage));throw e}
          audit(u,'暂存交付作品',p,filename);return send(res,201,{asset:{id:aid,name:filename,size:bytes.length,mime:info.mime,width:info.width,height:info.height,sha256:sha}});
        }finally{uploads--}
      }
      if(action==='submissions'&&method==='POST'){
        const b=await jsonBody(req);check(b.confirm===true,'请确认本次提交作品。');const requestKey=text(b.requestKey,'提交标识',100);check(Array.isArray(b.assets)&&b.assets.length>0&&b.assets.length<=120,'提交作品数量不正确。');
        const normalized=b.assets.map(a=>{check(['theme','listing'].includes(a.category),'提交作品必须分为主题作品或展示作品。');return {id:text(a.id,'作品编号',100),category:a.category}});
        const digest=createHash('sha256').update(JSON.stringify(normalized)).digest('hex');const old=store.get('SELECT * FROM submissions WHERE project_id=? AND request_key=?',p.id,requestKey);
        if(old){check(old.user_id===u.id&&old.manifest_hash===digest,'同一次提交标识对应的作品不一致，请重新核对。',409);return send(res,200,{submission:submissionJSON(old),project:projectJSON(p,u)})}
        work(u,p);deliveryReady(p);check(new Set(normalized.map(a=>a.id)).size===normalized.length,'同一张图片不能重复提交。');
        const files=normalized.map(a=>{const row=store.get('SELECT * FROM assets WHERE id=? AND project_id=? AND user_id=?',a.id,p.id,u.id);check(row,'有图片尚未传入本平台，请重新整理。',409);check(row.width>=p.min_width&&row.height>=p.min_height,`${row.name} 未达到项目尺寸要求。`);return {...row,category:a.category}});
        check(files.filter(a=>a.category==='theme').length>=p.required_theme&&files.filter(a=>a.category==='listing').length>=p.required_listing,'主题作品或展示作品数量未达到项目要求。');check(new Set(files.map(a=>a.sha256)).size===files.length,'交付中有内容完全相同的图片，请去重。');
        const sid=id(),version=store.get('SELECT COALESCE(MAX(version),0)+1 AS n FROM submissions WHERE project_id=?',p.id).n;
        store.atomic(()=>{work(u,projectBy(p.id));store.run('INSERT INTO submissions VALUES(?,?,?,?,?,?,?,?,?)',sid,p.id,u.id,p.run_id,version,requestKey,digest,p.source_id?'QUEUED':'RECEIVED',now());files.forEach((a,i)=>store.run('INSERT INTO submission_assets VALUES(?,?,?,?,?)',sid,a.id,a.category,i,null));store.run('UPDATE projects SET status=?,progress=99,updated_at=?,revision=revision+1 WHERE id=?',p.source_id?'SUBMITTING':'SUBMITTED',now(),p.id);if(p.source_id)store.run('INSERT INTO jobs VALUES(?,?,?,?,?,?)',id(),sid,'PENDING','',now(),now());else{notifyAdmins(p,'收到项目作品',`${u.name} 提交了第 ${version} 版作品。`);store.notify(u.id,p.id,'作品已提交到本平台',`第 ${version} 版已保存，等待项目反馈。`)}audit(u,'提交作品',p,`版本 ${version}，${files.length} 张`)});
        if(p.source_id)void drain();return send(res,201,{submission:submissionJSON(store.get('SELECT * FROM submissions WHERE id=?',sid)),project:projectJSON(projectBy(p.id),u)});
      }
      if(action==='feedback'&&method==='POST'){
        requireAdmin(u);const b=await jsonBody(req);check(!p.source_id,'外部项目结果以合作方反馈为准，请通过渠道同步更新。',409);check(p.status==='SUBMITTED','仅能处理当前待反馈的提交。',409);
        const sub=store.get('SELECT * FROM submissions WHERE id=? AND project_id=?',b.submissionId,p.id),latest=store.get('SELECT id FROM submissions WHERE project_id=? ORDER BY version DESC LIMIT 1',p.id);check(sub&&sub.id===latest.id,'请对最新交付版本反馈。',409);
        check(['revision','confirmed'].includes(b.decision),'请选择反馈结论。');const message=text(b.message,'反馈说明',5000);check(Array.isArray(b.ratings)&&b.ratings.length<=120,'图片评价格式不正确。');
        const ids=new Set(store.all('SELECT asset_id FROM submission_assets WHERE submission_id=?',sub.id).map(a=>a.asset_id));const ratings=b.ratings.map(r=>{check(ids.has(r.assetId)&&['like','dislike'].includes(r.rating),'图片评价不属于本次提交。');return {assetId:r.assetId,rating:r.rating,note:text(r.note||'','图片说明',1000,true)}});check(new Set(ratings.map(r=>r.assetId)).size===ratings.length,'一张图片只能提交一条评价。');
        store.atomic(()=>{check(projectBy(p.id).status==='SUBMITTED','项目状态已变化，请刷新。',409);store.run('INSERT INTO feedback VALUES(?,?,?,?,?,?,?,?,?)',id(),p.id,sub.id,u.id,b.decision,message,JSON.stringify(ratings),null,now());store.run('UPDATE projects SET status=?,lease_until=?,updated_at=?,revision=revision+1 WHERE id=?',b.decision==='revision'?'CHANGES_REQUESTED':'COMPLETED',b.decision==='revision'?new Date(Date.now()+p.lease_hours*3600000).toISOString():p.lease_until,now(),p.id);if(b.decision==='confirmed')store.run("UPDATE attempts SET status='COMPLETED',ended_at=? WHERE id=?",now(),p.run_id);store.notify(p.assignee_id,p.id,b.decision==='revision'?'项目需要调整':'作品已确认',message);audit(u,'提交项目反馈',p,b.decision==='revision'?'需要调整':'确认作品')});return send(res,200,projectDetail(projectBy(p.id),u));
      }
      if(action==='publish'&&method==='POST'){requireAdmin(u);check(p.status==='DRAFT','当前项目不能发布。',409);const b=await jsonBody(req);check(b.confirm===true,'请确认项目素材与对外展示范围已获授权。');store.run("UPDATE projects SET status='OPEN',updated_at=?,revision=revision+1 WHERE id=?",now(),p.id);audit(u,'发布项目',p);return send(res,200,{project:projectJSON(projectBy(p.id),u)})}
      if(action==='archive'&&method==='POST'){requireAdmin(u);check(['OPEN','DRAFT','COMPLETED','FAILED'].includes(p.status),'进行中的项目不能直接归档。',409);store.run("UPDATE projects SET status='ARCHIVED',updated_at=?,revision=revision+1 WHERE id=?",now(),p.id);audit(u,'归档项目',p);return send(res,200,{project:projectJSON(projectBy(p.id),u)})}
      if(action==='release'&&method==='POST'){work(u,p);check(!p.source_id,'外部项目不能直接释放，请联系管理员按来源规则处理。',409);const b=await jsonBody(req);check(b.confirm===true,'请确认放弃本次承接。');store.atomic(()=>{store.run("UPDATE attempts SET status='RELEASED',ended_at=? WHERE id=?",now(),p.run_id);store.run("UPDATE projects SET status='OPEN',assignee_id=NULL,run_id=NULL,lease_until=NULL,progress=0,updated_at=?,revision=revision+1 WHERE id=?",now(),p.id);audit(u,'释放项目',p)});return send(res,200,{ok:true})}
      if(action==='retry'&&method==='POST'){requireAdmin(u);const b=await jsonBody(req);check(b.confirm===true,'请先核对合作方状态再重试。');const job=store.get('SELECT j.* FROM jobs j JOIN submissions s ON s.id=j.submission_id WHERE s.project_id=? ORDER BY j.created_at DESC LIMIT 1',p.id);check(job&&job.status==='FAILED','仅明确失败的发送可以重试；结果不明时必须先核对合作方。',409);check(leaseValid(p),'制作窗口已过期，不能重试。',409);store.atomic(()=>{store.run("UPDATE jobs SET status='PENDING',error='',updated_at=? WHERE id=?",now(),job.id);store.run("UPDATE projects SET status='SUBMITTING',updated_at=? WHERE id=?",now(),p.id);audit(u,'重试交付',p)});void drain();return send(res,200,{ok:true})}
      if(action==='resolve'&&method==='POST'){
        requireAdmin(u);const b=await jsonBody(req);check(b.confirm===true,'请先在合作方核对本次提交结果。');const evidence=text(b.evidence,'核对依据',2000);check(['received','not-received'].includes(b.result),'请选择已核对的结果。');
        const job=store.get('SELECT j.*,s.user_id,s.id AS submission_id FROM jobs j JOIN submissions s ON s.id=j.submission_id WHERE s.project_id=? ORDER BY j.created_at DESC LIMIT 1',p.id);
        check(job?.status==='UNCERTAIN','仅结果不明的交付需要登记核对。',409);
        store.atomic(()=>{store.run('UPDATE jobs SET status=?,error=?,updated_at=? WHERE id=?',b.result==='received'?'SENT':'FAILED',b.result==='received'?'':'管理员已核对合作方未收到本次成果；重试前请确认处理窗口仍有效。',now(),job.id);store.run('UPDATE submissions SET status=? WHERE id=?',b.result==='received'?'SENT':'QUEUED',job.submission_id);store.run('UPDATE projects SET status=?,updated_at=?,revision=revision+1 WHERE id=?',b.result==='received'?'SUBMITTED':'NEEDS_ATTENTION',now(),p.id);store.notify(job.user_id,p.id,'交付核对已登记',b.result==='received'?'管理员已核对合作方收到本次成果。':'管理员已核对合作方未收到本次成果，请跟进重试安排。');audit(u,'登记交付核对',p,`${b.result==='received'?'已收到':'未收到'}：${evidence}`)});return send(res,200,projectDetail(projectBy(p.id),u));
      }
      if(action==='terminate'&&method==='POST'){
        check(u.role==='admin'||canWork(u,p),'无权终止该项目。',403);check(['PROCESSING','CHANGES_REQUESTED','NEEDS_ATTENTION'].includes(p.status),'当前项目不能终止。',409);const b=await jsonBody(req);check(b.confirm===true,'请确认终止本次制作。');const reason=text(b.reason,'终止说明',1000);
        check(!store.get("SELECT id FROM jobs WHERE submission_id IN (SELECT id FROM submissions WHERE project_id=?) AND status IN ('RUNNING','PENDING','UNCERTAIN')",p.id),'存在正在发送或结果待核对的交付，请先处理交付记录。',409);
        if(p.source_id){check(leaseValid(p),'合作方处理窗口已失效，请先联系对方核对。',409);await remoteProgress(p,'FAILED',{failReason:reason})}
        store.atomic(()=>{store.run("UPDATE projects SET status='FAILED',updated_at=?,revision=revision+1 WHERE id=?",now(),p.id);store.run("UPDATE attempts SET status='FAILED',ended_at=? WHERE id=?",now(),p.run_id);if(p.assignee_id)store.notify(p.assignee_id,p.id,'本次制作已终止',reason);audit(u,'终止本次制作',p,reason)});return send(res,200,{project:projectJSON(projectBy(p.id),u)});
      }
      throw new Problem(404,'操作不存在。');
    }
    if(method==='GET'&&pathname.startsWith('/api/assets/')){
      const aid=pathname.slice('/api/assets/'.length),a=store.get('SELECT * FROM assets WHERE id=?',aid);check(a,'作品不存在。',404);const p=projectBy(a.project_id);check(u.role==='admin'||canWork(u,p)&&a.user_id===u.id,'无权访问该作品。',403);
      res.writeHead(200,{'Content-Type':a.mime,'Content-Length':a.size,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox"});return createReadStream(path.join(assetsDir,a.storage)).on('error',()=>res.destroy()).pipe(res);
    }
    if(method==='GET'&&['/api/resources','/api/preview'].includes(pathname)){
      const p=projectBy(url.searchParams.get('projectId'));const rel=relativePath(url.searchParams.get('path')||'');const {root,target}=await safeResourceTarget(u,p,rel);
      if(pathname==='/api/preview'){const info=await fs.stat(target),mime=imageTypes.get(path.extname(target).toLowerCase());check(info.isFile()&&mime&&info.size<=maxImageBytes,'图片不可预览。',415);res.writeHead(200,{'Content-Type':mime,'Content-Length':info.size,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox"});return createReadStream(target).on('error',()=>res.destroy()).pipe(res)}
      check((await fs.stat(target)).isDirectory(),'所选路径不是目录。');const entries=[];let scanned=0,truncated=false;
      async function walk(dir,prefix,depth){if(depth>12||scanned>=2500){truncated=true;return}for(const child of await fs.readdir(dir,{withFileTypes:true})){if(child.name.startsWith('.'))continue;if(scanned>=2500){truncated=true;return}scanned++;if(child.isSymbolicLink())continue;const abs=path.join(dir,child.name),r=path.posix.join(prefix,child.name);const stat=await fs.lstat(abs);if(stat.isSymbolicLink())continue;const real=await fs.realpath(abs);if(!contained(root,real))continue;if(child.isDirectory()){if(depth===0)entries.push({type:'directory',name:child.name,path:r});await walk(real,r,depth+1)}else if(child.isFile()&&imageTypes.has(path.extname(child.name).toLowerCase())&&stat.size<=maxImageBytes){entries.push({type:'image',name:child.name,path:r,size:stat.size,modifiedAt:stat.mtime.toISOString(),mimeType:imageTypes.get(path.extname(child.name).toLowerCase()),previewUrl:`/api/preview?projectId=${encodeURIComponent(p.id)}&path=${encodeURIComponent(r)}`})}}}
      await walk(target,rel,0);entries.sort((a,b)=>a.type===b.type?a.path.localeCompare(b.path,'zh-CN',{numeric:true}):a.type==='directory'?-1:1);return send(res,200,{path:rel,entries,scanned,truncated});
    }
    if(pathname==='/api/notifications'&&method==='GET')return send(res,200,{notifications:store.all('SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 200',u.id)});
    if(pathname==='/api/notifications/read'&&method==='POST'){store.run('UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL',now(),u.id);return send(res,200,{ok:true})}
    if(pathname==='/api/admin/users'){
      requireAdmin(u);if(method==='GET')return send(res,200,{users:store.all('SELECT u.*,i.subject AS workbenchUserId FROM users u LEFT JOIN identities i ON i.user_id=u.id ORDER BY u.created_at').map(row=>publicUser({...row,identitySource:row.workbenchUserId?'workbench':'local'}))});
      if(method==='POST'){check(!ssoRequired,'正式入口的成员身份由美术工作台统一管理。',403,'SSO_REQUIRED');const b=await jsonBody(req),hash=await passwordHash(b.password),uid=id(),name=username(b.username);check(['admin','member'].includes(b.role),'角色不正确。');check(!store.get('SELECT id FROM users WHERE username=?',name),'登录名已存在。',409);store.run('INSERT INTO users VALUES(?,?,?,?,?,?,?)',uid,name,text(b.name,'显示名称',60),hash,b.role,1,now());audit(u,'创建成员',null,uid);return send(res,201,{user:publicUser(store.get('SELECT * FROM users WHERE id=?',uid))})}
    }
    match=pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
    if(match&&method==='PATCH'){requireAdmin(u);const b=await jsonBody(req),target=store.get('SELECT * FROM users WHERE id=?',match[1]);check(target,'成员不存在。',404);check(typeof b.active==='boolean','账号状态不正确。');check(target.id!==u.id,'不能停用当前登录账号。');check(b.active||target.role!=='admin'||store.get("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND active=1").n>1,'至少保留一位有效管理员。');store.atomic(()=>{store.run('UPDATE users SET active=? WHERE id=?',b.active?1:0,target.id);if(!b.active)store.run('DELETE FROM sessions WHERE user_id=?',target.id);audit(u,b.active?'启用成员':'停用成员',null,target.id)});return send(res,200,{ok:true})}
    if(pathname==='/api/admin/readiness'&&method==='GET'){requireAdmin(u);return send(res,200,readiness())}
    if(pathname==='/api/admin/overview'&&method==='GET'){
      requireAdmin(u);return send(res,200,{counts:store.all('SELECT status,COUNT(*) AS count FROM projects GROUP BY status'),members:store.all("SELECT u.id,u.name,u.role,COUNT(p.id) AS activeProjects FROM users u LEFT JOIN projects p ON p.assignee_id=u.id AND p.status IN ('PROCESSING','CHANGES_REQUESTED','SUBMITTING','NEEDS_ATTENTION') WHERE u.active=1 GROUP BY u.id"),audit:store.all('SELECT a.*,u.name AS actor_name FROM audit a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 100'),jobs:store.all("SELECT j.id,j.status,j.error,s.project_id FROM jobs j JOIN submissions s ON s.id=j.submission_id WHERE j.status NOT IN ('SENT') ORDER BY j.created_at DESC LIMIT 50")})
    }
    if(pathname==='/api/admin/sources/import'&&method==='POST'){
      requireAdmin(u);const b=await jsonBody(req),parsed=parseMcpConfig(b.json),sid=id();
      store.run('INSERT INTO sources VALUES(?,?,?,?,?,?,?,?,?)',sid,text(b.name||parsed.name,'渠道名称',120),parsed.endpoint,vault.seal(parsed.credential),0,JSON.stringify(configOf()),'[]',null,now());
      audit(u,'导入待验证渠道',null,sid);return send(res,201,{source:sourceJSON(sourceBy(sid))});
    }
    if(pathname==='/api/admin/sources'){
      requireAdmin(u);if(method==='GET')return send(res,200,{sources:store.all('SELECT * FROM sources ORDER BY created_at').map(sourceJSON)});
      if(method==='POST'){const b=await jsonBody(req),endpoint=validateEndpoint(text(b.endpoint,'连接地址',1000)).href,secret=text(b.credential,'连接凭证',2000);check(!/[\r\n]/.test(secret),'凭证格式不正确。');const sid=id(),config=configOf(b.config);store.run('INSERT INTO sources VALUES(?,?,?,?,?,?,?,?,?)',sid,text(b.name,'渠道名称',120),endpoint,vault.seal(secret),0,JSON.stringify(config),'[]',null,now());audit(u,'保存待启用渠道',null,sid);return send(res,201,{source:sourceJSON(sourceBy(sid))})}
    }
    match=pathname.match(/^\/api\/admin\/sources\/([^/]+)(?:\/(.+))?$/);
    if(match){requireAdmin(u);const source=sourceBy(match[1]),action=match[2];
      if(action==='schema'&&method==='GET')return send(res,200,{tools:safeJSON(source.tools_json,[])});
      if(!action&&method==='PATCH'){
        const b=await jsonBody(req);
        if(b.config||b.credential||b.endpoint||b.name){
          check(!store.get("SELECT id FROM projects WHERE source_id=? AND status IN ('CLAIM_PENDING','PROCESSING','CHANGES_REQUESTED','SUBMITTING','NEEDS_ATTENTION') LIMIT 1",source.id),'渠道仍有进行中或待核对项目，请先处理后再修改连接。',409);
          const config=b.config?configOf(b.config):safeJSON(source.config_json),endpoint=b.endpoint?validateEndpoint(text(b.endpoint,'连接地址',1000)).href:source.endpoint;
          let secret=source.secret;if(b.credential){const credential=text(b.credential,'连接凭证',2000);check(!/[\r\n]/.test(credential),'凭证格式不正确。');secret=vault.seal(credential)}
          store.atomic(()=>{store.run("UPDATE sources SET name=?,endpoint=?,secret=?,config_json=?,enabled=0,tools_json='[]',last_sync=NULL WHERE id=?",b.name?text(b.name,'渠道名称',120):source.name,endpoint,secret,JSON.stringify(config),source.id);store.run('DELETE FROM source_observations WHERE source_id=?',source.id)});mcp.clear(source.id);audit(u,'更新合作渠道，重新停用待验证',null,source.id);
        }else{check(typeof b.enabled==='boolean','渠道状态不正确。');if(b.enabled)check(capabilities(source).tasks,'先检查连接与工具权限，再启用渠道。',409);store.run('UPDATE sources SET enabled=? WHERE id=?',b.enabled?1:0,source.id);audit(u,b.enabled?'启用合作渠道':'停用合作渠道',null,source.id)}
        return send(res,200,{source:sourceJSON(sourceBy(source.id))});
      }
      if(action==='test'&&method==='POST'){
        const b=await jsonBody(req);check(b.confirm===true,'请确认允许向该渠道验证连接。');
        try{const tools=await mcp.tools(source),config=safeJSON(source.config_json);check([config.listTool,config.updateTool].every(name=>tools.some(t=>t.name===name)),'合作渠道未提供所需的查询或处理工具。',409);store.run('UPDATE sources SET tools_json=? WHERE id=?',JSON.stringify(tools),source.id);observe(source.id,'test','success',{toolCount:tools.length});audit(u,'验证渠道工具',null,source.id);return send(res,200,{source:sourceJSON(sourceBy(source.id))})}
        catch(e){observe(source.id,'test','failed',{message:'最近连接检查未通过，请核对来源授权、网络与工具契约。'});throw e}
      }
      if(action==='sync'&&method==='POST'){
        check(source.enabled,'请先验证并启用合作渠道。',409);const b=await jsonBody(req);check(b.confirm===true,'请确认从该渠道读取任务。');const config=configOf(safeJSON(source.config_json));let added=0,updated=0,seenIds=new Set(),pages=0;const tasks=[];
        try{
        for(let page=1;page<=config.maxPages;page++){
          const value=await mcp.call(source,config.listTool,{...config.listArgs,[config.pageParam]:page,[config.pageSizeParam]:config.pageSize});const items=at(value,config.itemsPath);check(Array.isArray(items),'任务列表字段不符合当前映射，请联系来源方核对。',502);pages++;
          if(!items.length)break;
          for(const item of items){
            const externalId=at(item,config.idPath);check(typeof externalId==='string'&&externalId.length>0&&externalId.length<=200,'任务编号必须是原样字符串，请核对来源字段。',502);check(!seenIds.has(externalId),'来源分页出现重复任务，已停止继续读取。',502);seenIds.add(externalId);
            const field=(key,label,min,max,fallback)=>config[key]?integer(at(item,config[key]),label,min,max):fallback;
            const feedback=at(item,config.feedbackPath),ratings=at(item,config.ratingsPath);
            const message=feedback==null?'':typeof feedback==='string'?feedback:JSON.stringify(feedback);
            check(message.length<=20000,'来源反馈内容超过限制。',502);check(ratings==null||Array.isArray(ratings),'来源逐图反馈不是列表。',502);const ratingsJSON=JSON.stringify(ratings||[]);check(ratingsJSON.length<=100000,'来源逐图反馈过大。',502);
            tasks.push({externalId,title:text(at(item,config.titlePath),'来源项目名称',120),description:text(at(item,config.descriptionPath)||'请向项目合作方核对具体要求。','来源要求',10000),theme:field('requiredThemePath','主题作品数量',0,60,1),listing:field('requiredListingPath','展示作品数量',0,60,1),width:field('minWidthPath','最小宽度',1,20000,1),height:field('minHeightPath','最小高度',1,20000,1),requirementsJSON:JSON.stringify(taskRequirements(item,config)),message,ratingsJSON});
            check(tasks.at(-1).theme+tasks.at(-1).listing>0,'来源交付要求至少包含一类作品。',502);
          }
          if(items.length<config.pageSize)break;
        }
        // 全部页通过校验后再落库；不因半轮分页失败留下未经核对的新任务。
        store.atomic(()=>{for(const item of tasks){
          let project=store.get('SELECT * FROM projects WHERE source_id=? AND external_id=?',source.id,item.externalId);
          if(!project){const pid=id();store.run('INSERT INTO projects(id,title,description,status,source_id,external_id,required_theme,required_listing,min_width,min_height,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',pid,item.title,item.description,'DRAFT',source.id,item.externalId,item.theme,item.listing,item.width,item.height,now(),now());added++;project=projectBy(pid)}
          else if(['OPEN','DRAFT'].includes(project.status)&&(project.title!==item.title||project.description!==item.description||project.required_theme!==item.theme||project.required_listing!==item.listing||project.min_width!==item.width||project.min_height!==item.height||store.get('SELECT content_json FROM project_requirements WHERE project_id=?',project.id)?.content_json!==item.requirementsJSON)){
            store.run("UPDATE projects SET title=?,description=?,required_theme=?,required_listing=?,min_width=?,min_height=?,status='DRAFT',updated_at=?,revision=revision+1 WHERE id=?",item.title,item.description,item.theme,item.listing,item.width,item.height,now(),project.id);updated++;
          }
          if(['OPEN','DRAFT'].includes(project.status))store.run('INSERT INTO project_requirements VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET content_json=excluded.content_json',project.id,item.requirementsJSON);
          if(item.message||item.ratingsJSON!=='[]'){const key=createHash('sha256').update(source.id+'\0'+item.externalId+'\0'+item.message+'\0'+item.ratingsJSON).digest('hex');if(!store.get('SELECT id FROM feedback WHERE external_key=?',key)){store.run('INSERT INTO feedback VALUES(?,?,?,?,?,?,?,?,?)',id(),project.id,null,null,'external',item.message,item.ratingsJSON,key,now());if(project.assignee_id)store.notify(project.assignee_id,project.id,'合作方反馈已更新',item.message.slice(0,300))}}
        }store.run('UPDATE sources SET last_sync=? WHERE id=?',now(),source.id);observe(source.id,'sync','success',{read:tasks.length,added,updated,pages,capped:pages===config.maxPages});audit(u,'同步合作渠道',null,`新增 ${added} 项，变更 ${updated} 项；待审核发布`)});
        return send(res,200,{added,updated,read:tasks.length,pages,capped:pages===config.maxPages,source:sourceJSON(sourceBy(source.id))});
        }catch(e){observe(source.id,'sync','failed',{message:'最近读取未完成，本轮未导入新需求；请核对网络、授权和字段映射。'});throw e}
      }
      throw new Problem(404,'渠道操作不存在。');
    }
    throw new Problem(404,'接口不存在。');
  }
  async function handler(req,res){
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','same-origin');
    try{
      const url=new URL(req.url,'http://localhost');
      if(url.pathname.startsWith('/api/')){
        const projectWrite = !['GET','HEAD'].includes(req.method) && url.pathname.match(/^\/api\/projects\/([^/]+)\//)?.[1];
        const sourceWrite = !['GET','HEAD'].includes(req.method) && url.pathname.match(/^\/api\/admin\/sources\/([^/]+)/)?.[1];
        if(projectWrite){check(!projectWrites.has(projectWrite),'该项目正在保存另一项操作，请稍后重试。',409);projectWrites.add(projectWrite)}
        if(sourceWrite){check(!sourceWrites.has(sourceWrite),'该渠道正在处理另一项操作，请稍后重试。',409);sourceWrites.add(sourceWrite)}
        try{return await api(req,res,url)}finally{if(projectWrite)projectWrites.delete(projectWrite);if(sourceWrite)sourceWrites.delete(sourceWrite)}
      }
      guards(req,getPort(),publicOrigin);
      const files={'/':'index.html','/index.html':'index.html','/app.js':'app.js','/app.css':'app.css'};
      if(req.method==='GET'&&files[url.pathname]){
        const parents=parentOrigins.length?parentOrigins.join(' '):'http://127.0.0.1:4288 http://127.0.0.1:4289 http://localhost:4288 http://localhost:4289';
        res.writeHead(200,{'Content-Type':url.pathname.endsWith('.js')?'text/javascript; charset=utf-8':url.pathname.endsWith('.css')?'text/css; charset=utf-8':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self' ${parents}`});return createReadStream(path.join(projectRoot,files[url.pathname])).on('error',()=>res.destroy()).pipe(res);
      }
      if(url.pathname==='/favicon.ico'){res.writeHead(204);return res.end()}
      return send(res,404,{error:'页面不存在。'});
    }catch(e){if(res.headersSent)return res.destroy();const msg=e instanceof Problem?e.message:e.code==='ENOENT'?'该目录或文件不存在。':e.code==='EACCES'||e.code==='EPERM'?'没有读取这个位置的权限。':'操作暂未完成，请稍后重试或联系管理员。';send(res,e.status||500,{error:msg,code:e.code||'SERVER_ERROR'})}
  }
  const timer=setInterval(()=>{if(!closed){expire();void drain()}},30000);timer.unref();
  return {handler,store,vault,mcp,drain,close(){closed=true;clearInterval(timer);store.close()}};
}
