import path from 'node:path';
import { promises as fs, createReadStream, statSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Store, Problem, check, text, integer, now, id, safeJSON } from './store.mjs';
import { Vault, passwordHash, verifyPassword, token, hashToken, guards, limited, equal } from './security.mjs';
import { imageTypes, inspectImage, maxImageBytes } from './images.mjs';
import { MCP, configOf, validateEndpoint, at, confirmed, capabilities, parseMcpConfig, taskRequirements } from './mcp.mjs';
import { runtimeConfig, introspectIdentity, requireTicketBinding, acceptedOrigins, verifyConfiguredTicket } from './sso.mjs';
import { readServerSourceConfig } from './source-config.mjs';
import { deliveryGroups, deliveryCapacity, validateGroup, validateDeliveryGroups, resultImages } from './delivery-groups.mjs';
import { createBatchAPI } from './batches.mjs';
import { createLogManagementAPI } from './log-management.mjs';
import { createSharedResourcesAPI } from './shared-resources.mjs';
import { createFeedbackAPI, saveSourceFeedbackRecord, sourceReadKey } from './feedback.mjs';
import { readSourceTask, sourceTaskSnapshot } from './source-task-read.mjs';

const writableStates = ['PROCESSING','CHANGES_REQUESTED'];
const readScheduleMinutes=[15,30,60,120];
const staticFiles={'/package-delivery.js':'package-delivery.js','/shared-workspace.js':'shared-workspace.js','/activity.js':'activity.js','/log-management.js':'log-management.js','/workspace.js':'workspace.js','/':'index.html','/index.html':'index.html','/app.js':'app.js','/app.css':'app.css'};
const statusNames = {DRAFT:'待发布',OPEN:'待承接',CLAIM_PENDING:'正在确认',RELEASE_PENDING:'等待来源释放',PROCESSING:'制作中',CHANGES_REQUESTED:'需要调整',SUBMITTING:'正在交付',SUBMITTED:'已提交',COMPLETED:'已确认',FAILED:'已终止',NEEDS_ATTENTION:'需要核对',ARCHIVED:'已归档'};
const activityPages={feedback:'反馈中心',workspace:'作品区',packages:'交付区',market:'项目广场',mine:'我的项目',archived:'已归档',delivery:'作品预览',messages:'消息中心',overview:'运营概览',sources:'合作渠道',members:'成员管理',activity:'最近操作'};
const adminPages=new Set(['overview','sources','members','activity']);
const contained=(root,target)=>{const rel=path.relative(root,target);return rel===''||rel!=='..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel)};
const username=value=>{const s=text(value,'登录名',40).toLowerCase();check(/^[a-z0-9][a-z0-9._-]{2,39}$/.test(s),'登录名为 3 至 40 位字母、数字、点、下划线或短横线。');return s};
const publicUser=u=>u?{id:u.id,username:u.username,name:u.name,role:u.role,active:u.active!==0,identitySource:u.identitySource||'local',...(u.workbenchUserId?{workbenchUserId:u.workbenchUserId}:{})}:null;
function relativePath(value){check(typeof value==='string'&&value.length<=1000,'路径格式不正确。');const v=value.replaceAll('\\','/');check(!v.includes('\0')&&!v.startsWith('/')&&!/^[a-z]:/i.test(v)&&!v.split('/').includes('..'),'只允许授权资源目录内的相对路径。');return v.replace(/^\.\//,'').replace(/\/$/,'')}
function cookie(req,secure=false){const raw=req.headers.cookie||'',name=secure?'__Host-orderplatform_session':'orderplatform_session';return raw.split(';').map(v=>v.trim()).find(v=>v.startsWith(`${name}=`))?.slice(name.length+1).match(/^[A-Za-z0-9_-]+$/)?.[0]}
async function body(req,max=512*1024){let size=0;const chunks=[];for await(const c of req){size+=c.length;if(size>max){req.resume();throw new Problem(413,'请求内容超过大小限制。')}chunks.push(c)}return Buffer.concat(chunks)}
async function jsonBody(req){check((req.headers['content-type']||'').split(';')[0]==='application/json','请使用 JSON 格式提交。',415);try{return JSON.parse((await body(req)).toString('utf8'))}catch(e){if(e instanceof Problem)throw e;throw new Problem(400,'提交内容不是有效的 JSON。')}}
export function send(res,status,value,headers={}){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers});res.end(JSON.stringify(value))}

export async function createPlatform({projectRoot,dataDir=path.join(projectRoot,'.data'),resourceRoot=path.join(projectRoot,'work/resource-root'),getPort,transport,runtime=runtimeConfig(),identityTransport,freezeStatic=false,staticRoot=projectRoot,release=null,maintenanceFile=null}={}){
  const publishedFiles=freezeStatic?new Map(await Promise.all([...new Set(Object.values(staticFiles))].map(async file=>[file,await fs.readFile(path.join(staticRoot,file))]))):null;
  const store=new Store(dataDir),vault=new Vault(dataDir),mcp=new MCP(vault,transport),limits=new Map();
  const workbenchIssuers=['development','stable'].map(profileId=>runtime.profiles?.find(profile=>profile.id===profileId)?.issuer);
  const pairedWorkbench=runtime.ssoRequired&&workbenchIssuers.every(Boolean)&&new Set(workbenchIssuers).size===2;
  if(pairedWorkbench)store.mergeWorkbenchAccounts(...workbenchIssuers);
  const readPage=(source,page,status)=>mcp.readTaskPage(source,page,status);
  const assetsDir=path.join(dataDir,'assets');await fs.mkdir(assetsDir,{recursive:true,mode:0o700});
  function releaseConfirmedCopies(){
    for(const asset of store.all("SELECT id,storage FROM assets WHERE local_copy='RELEASING' ORDER BY id LIMIT 200")){
      if(!/^[0-9a-f-]{36}$/.test(asset.storage))continue;
      try{unlinkSync(path.join(assetsDir,asset.storage))}
      catch(error){if(error.code!=='ENOENT')continue}
      store.run("UPDATE assets SET local_copy='RELEASED' WHERE id=? AND local_copy='RELEASING'",asset.id);
    }
  }
  const dummy=await passwordHash(token());let uploads=0,workerActive=false,closed=false;
  const {ssoRequired,publicOrigin,parentOrigins}=runtime;
  const guardOrigins=acceptedOrigins(runtime);
  const projectWrites=new Set(),stagingCleanup=new Map();
  const sourceWrites=new Set(),sourceReads=new Set();
  let activeWrites=0;
  function maintenanceActive(){
    if(!maintenanceFile)return false;
    try{statSync(maintenanceFile);return true;}catch(error){return error.code!=='ENOENT';}
  }
  async function withSourceRead(sourceId,read){
    check(!sourceReads.has(sourceId),'该来源已有读取在进行，请稍候，无需重复触发。',409,'SOURCE_READ_BUSY');
    sourceReads.add(sourceId);
    try{return await read();}finally{sourceReads.delete(sourceId);}
  }
  const requireAdmin=u=>check(u.role==='admin','此操作仅向管理员开放。',403);
  const projectBy=idValue=>{const p=store.get('SELECT p.*,u.name AS assignee_name,s.name AS source_name FROM projects p LEFT JOIN users u ON u.id=p.assignee_id LEFT JOIN sources s ON s.id=p.source_id WHERE p.id=?',idValue);check(p,'项目不存在。',404);return p};
  const canRead=(u,p)=>u.role==='admin'||p.assignee_id===u.id||p.status==='OPEN';
  const publicProjectStates=new Set(['OPEN','RELEASE_PENDING','CLAIM_PENDING','PROCESSING','CHANGES_REQUESTED','SUBMITTING','SUBMITTED','COMPLETED','FAILED','NEEDS_ATTENTION']);
  function projectSummary(p){
    const media=safeJSON(store.get('SELECT content_json FROM project_requirements WHERE project_id=?',p.id)?.content_json,{}).media||[];
    return {id:p.id,title:p.title,category:p.category,status:p.status,statusName:statusNames[p.status]||p.status,assigneeName:p.assignee_name||'',createdAt:p.created_at,updatedAt:p.updated_at,requirements:{media},summaryOnly:true};
  }
  const canWork=(u,p)=>p.assignee_id===u.id;
  const canOperateWork=(u,p)=>!!p.assignee_id&&(canWork(u,p)||u.role==='admin');
  // 承接、取消和制作进度属于本平台状态；来源只在明确交付时接收交付数据。
  const claimNeedsReview=()=>false;
  const leaseValid=p=>p.source_id&&!p.lease_until||p.lease_until>now();
  function work(u,p,{supplement=false}={}){check(canOperateWork(u,p),'只有当前承接人和管理员可以整理和提交本项目。',403);check(writableStates.includes(p.status)||supplement&&['SUBMITTED','COMPLETED'].includes(p.status),'当前状态不能修改作品，请先核对项目状态。',409);check(leaseValid(p),'本次制作窗口已失效，请刷新项目。',409)}
  function audit(u,action,p,detail=''){store.audit(u,action,p?.id||p||null,detail)}
  function completeRelease(p,actor){
    store.run("UPDATE attempts SET status='RELEASED',ended_at=? WHERE id=?",now(),p.run_id);
    store.run("UPDATE projects SET status='OPEN',assignee_id=NULL,run_id=NULL,lease_until=NULL,progress=0,updated_at=?,revision=revision+1 WHERE id=?",now(),p.id);
    store.run('DELETE FROM project_releases WHERE project_id=?',p.id);
    if(p.assignee_id)store.notify(p.assignee_id,p.id,'承接已取消','项目已回到项目广场，可由其他成员重新承接。原制作记录保留。');
    audit(actor,'取消承接完成',p);
  }
  function migrateLegacyExternalLifecycle(){
    // 旧版曾把外部承接结果设为 NEEDS_ATTENTION/UNCERTAIN，并等待来源确认。
    // 现行规则以本平台承接为准：没有提交记录的旧承接直接恢复为制作中。
    const legacyClaims=store.all("SELECT p.* FROM projects p JOIN attempts a ON a.id=p.run_id WHERE p.status IN ('CLAIM_PENDING','NEEDS_ATTENTION') AND p.assignee_id IS NOT NULL AND a.status IN ('PROCESSING','UNCERTAIN') AND NOT EXISTS (SELECT 1 FROM submissions s WHERE s.project_id=p.id) AND NOT EXISTS (SELECT 1 FROM delivery_batches b WHERE b.project_id=p.id AND b.run_id=p.run_id AND b.status='UNCERTAIN')");
    for(const p of legacyClaims){
      store.atomic(()=>{
        store.run("UPDATE projects SET status='PROCESSING',lease_until=NULL,updated_at=?,revision=revision+1 WHERE id=? AND run_id=?",now(),p.id,p.run_id);
        store.run("UPDATE attempts SET status='PROCESSING',ended_at=NULL WHERE id=?",p.run_id);
        audit(null,'迁移旧版承接状态',p,'承接与制作状态改由接单平台维护。');
      });
    }
    // 旧版的 RELEASE_PENDING 也不再等待来源释放，取消立即在平台内完成。
    const pendingReleases=store.all("SELECT p.* FROM projects p WHERE p.status='RELEASE_PENDING' AND p.assignee_id IS NOT NULL");
    for(const p of pendingReleases)store.atomic(()=>completeRelease(p,null));
  }
  function expire(){
    for(const p of store.all("SELECT * FROM projects WHERE status IN ('PROCESSING','CHANGES_REQUESTED') AND lease_until<=?",now())){
      store.atomic(()=>{store.run('UPDATE projects SET status=?,assignee_id=?,progress=0,updated_at=?,revision=revision+1 WHERE id=?',p.source_id?'NEEDS_ATTENTION':'OPEN',p.source_id?p.assignee_id:null,now(),p.id);store.run("UPDATE attempts SET status='EXPIRED',ended_at=? WHERE id=?",now(),p.run_id);if(p.assignee_id)store.notify(p.assignee_id,p.id,'制作窗口已到期',p.source_id?'请联系管理员核对合作方状态。':'项目已回到待承接列表，原制作记录已保留。');audit(null,'制作窗口到期',p)});
    }
  }
  function supportsReplacement(source){
    const config=configOf(safeJSON(source.config_json));
    const tools=safeJSON(source.tools_json,[]);
    const update=tools.find(tool=>tool.name===config.updateTool)?.inputSchema;
    const list=tools.find(tool=>tool.name===config.listTool)?.inputSchema;
    return config.deliveryContract==='mahjong-v1'&&/更新已成功任务时省略/.test(update?.properties?.runId?.description||'')&&
      !update?.required?.includes('runId')&&list?.properties?.status?.enum?.includes('SUCCEEDED');
  }
  function canSupplementDelivery(p,u){
    return !!(p.source_id&&canOperateWork(u,p)&&['SUBMITTED','COMPLETED','CHANGES_REQUESTED'].includes(p.status)&&leaseValid(p)&&supportsReplacement(sourceBy(p.source_id)));
  }
  function replacementOriginal(p,submissionId,assetId){
    const asset=store.get(`SELECT a.sha256,sa.category,sa.group_key,sa.remote_url
      FROM submissions s JOIN jobs j ON j.submission_id=s.id
      JOIN submission_assets sa ON sa.submission_id=s.id JOIN assets a ON a.id=sa.asset_id
      WHERE s.id=? AND sa.asset_id=? AND s.project_id=? AND s.run_id=? AND j.status='SENT' AND sa.remote_url IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM delivery_replacements r JOIN jobs next ON next.submission_id=r.submission_id
          WHERE r.original_submission_id=s.id AND r.original_asset_id=sa.asset_id AND next.status='SENT')`,submissionId,assetId,p.id,p.run_id);
    check(asset,'这张图片已更新或没有可核对的来源回执，请从当前交付记录选择。',409);
    return asset;
  }
  function projectJSON(p,u){return {claimNeedsReview:claimNeedsReview(p),archivePreviousStatus:p.status==='ARCHIVED'?store.get('SELECT previous_status FROM project_archives WHERE project_id=?',p.id)?.previous_status||null:null,id:p.id,title:p.title,description:p.description,requirements:p.source_id?safeJSON(store.get('SELECT content_json FROM project_requirements WHERE project_id=?',p.id)?.content_json,{fields:[],known:{}}):null,deliveryGroups:p.source_id?deliveryGroups(safeJSON(sourceBy(p.source_id).config_json)):[],category:p.category,status:p.status,statusName:statusNames[p.status]||p.status,assigneeId:p.assignee_id,assigneeName:p.assignee_name||'',progress:p.progress,leaseUntil:p.lease_until,leaseHours:p.source_id?null:p.lease_hours,deliverySourceId:canWork(u,p)||u.role==='admin'?p.source_id:null,structuredFolderDelivery:true,canSupplementDelivery:canSupplementDelivery(p,u),canOperateProjectWork:canOperateWork(u,p),deliveryAvailable:!p.source_id||!!sourceBy(p.source_id).enabled&&capabilities(sourceBy(p.source_id)).upload,maxUploadMiB:p.source_id?configOf(safeJSON(sourceBy(p.source_id).config_json)).maxUploadMiB:50,requiredTheme:p.required_theme,requiredListing:p.required_listing,minWidth:p.min_width,minHeight:p.min_height,hasServerResources:!!p.resource_path,sourceName:p.source_name||'平台项目',external:!!p.source_id,runId:canWork(u,p)||u.role==='admin'?p.run_id:null,revision:p.revision,createdAt:p.created_at,updatedAt:p.updated_at,...(u.role==='admin'?{resourcePath:p.resource_path,sourceId:p.source_id,externalId:p.external_id}:{})}}
  function submissionJSON(row){return {...row,replacement:!!store.get('SELECT 1 FROM delivery_replacements WHERE submission_id=?',row.id),assets:store.all(`SELECT a.id,a.name,a.mime,a.size,a.width,a.height,sa.category,sa.group_key AS groupKey,sa.position,
    a.local_copy<>'PRESENT' AS sourceOnly,
    CASE WHEN sa.remote_url IS NOT NULL AND NOT EXISTS (SELECT 1 FROM delivery_replacements r JOIN jobs j ON j.submission_id=r.submission_id
      WHERE r.original_submission_id=sa.submission_id AND r.original_asset_id=sa.asset_id AND j.status='SENT') THEN 1 ELSE 0 END AS canReplace
    FROM submission_assets sa JOIN assets a ON a.id=sa.asset_id WHERE sa.submission_id=? ORDER BY sa.category,sa.position`,row.id).map(a=>({...a,url:`/api/assets/${a.id}`})),job:store.get(`SELECT id,status,error,
    (SELECT count(*) FROM submission_assets WHERE submission_id=jobs.submission_id AND remote_url IS NOT NULL) AS uploaded
    FROM jobs WHERE submission_id=?`,row.id)||null}}
  function projectDetail(p,u){
    check(canRead(u,p),'无权查看该项目。',403);const admin=u.role==='admin',privileged=admin||canWork(u,p);
    const owned=admin?'':' AND user_id=?',args=admin?[p.id]:[p.id,u.id];
    const submittedBy=admin?'':' AND (user_id=? OR run_id=?)',submissionArgs=admin?[p.id]:[p.id,u.id,p.run_id];
    const started=store.get('SELECT started_at FROM attempts WHERE id=?',p.run_id)?.started_at||now();
    return {project:projectJSON(p,u),
      batches:privileged?store.all(`SELECT id,title,status,created_at FROM delivery_batches WHERE project_id=?${owned} ORDER BY created_at DESC`,...args).map(b=>({...b,files:store.all('SELECT code,name,status FROM batch_images WHERE batch_id=? ORDER BY position',b.id)})):[],
      submissions:privileged?store.all(`SELECT * FROM submissions WHERE project_id=?${submittedBy} ORDER BY version DESC`,...submissionArgs).map(submissionJSON):[],
      feedback:privileged?store.all(`SELECT f.*,u.name AS author_name FROM feedback f LEFT JOIN users u ON u.id=f.author_id WHERE project_id=?${admin?'':" AND (f.submission_id IN (SELECT id FROM submissions WHERE project_id=f.project_id AND (user_id=? OR run_id=?)) OR (f.submission_id IS NULL AND f.created_at>=?))"} ORDER BY f.created_at DESC LIMIT 100`,...admin?[p.id]:[p.id,u.id,p.run_id,started]).map(f=>({...f,ratings:safeJSON(f.ratings_json,[]),ratings_json:undefined})):[]};
  }
  function notifyAdmins(p,title,message){for(const u of store.all("SELECT id FROM users WHERE active=1 AND role='admin'"))store.notify(u.id,p.id,title,message)}
  async function authorizeBinding(u,binding){
    try{
      const live=await introspectIdentity(runtime,binding,identityTransport);
      check(store.get('SELECT active FROM users WHERE id=?',u.id)?.active,'本平台访问已被暂停，请联系负责人。',403);
      const name=live.name||u.name;
      store.run('UPDATE users SET name=?,role=? WHERE id=?',name,live.role,u.id);
      if(live.accountName)store.run('UPDATE identities SET account_name=? WHERE issuer=? AND subject=?',live.accountName,binding.issuer,binding.subject);
      return {...u,name,role:live.role,identitySource:'workbench',identityIssuer:binding.issuer,workbenchUserId:binding.subject};
    }catch(error){
      if(error.code==='SSO_REVOKED')store.run('DELETE FROM sessions WHERE user_id=? AND hash IN (SELECT hash FROM sso_sessions WHERE issuer=? AND subject=? AND host_session=?)',u.id,binding.issuer,binding.subject,binding.host_session);
      throw error;
    }
  }
  async function auth(req){const t=cookie(req,!!publicOrigin);if(!t)return null;const u=store.get('SELECT u.*,s.csrf,s.hash AS session_hash FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expires_at>? AND u.active=1',hashToken(t),now());if(!u)return null;const binding=store.get('SELECT * FROM sso_sessions WHERE hash=?',u.session_hash);if(ssoRequired&&!binding)return null;return binding?authorizeBinding(u,binding):u}
  function session(res,u,binding){const raw=token(),csrf=token(),hash=hashToken(raw);store.atomic(()=>{store.run('INSERT INTO sessions VALUES(?,?,?,?)',hash,u.id,csrf,new Date(Date.now()+8*3600000).toISOString());if(binding)store.run('INSERT INTO sso_sessions VALUES(?,?,?,?,?)',hash,binding.issuer||runtime.issuer,binding.subject,binding.entry_id,binding.host_session)});const cookieFlags=publicOrigin?'HttpOnly; Secure; SameSite=None':'HttpOnly; SameSite=Strict';return send(res,200,{user:publicUser(u),csrf},{'Set-Cookie':`${publicOrigin?'__Host-orderplatform_session':'orderplatform_session'}=${raw}; ${cookieFlags}; Path=/; Max-Age=28800`})}
  function ssoUsername(issuer,subject){return `sso_${hashToken(`${issuer}\0${subject}`).slice(0,32)}`}
  async function exchangeSso(req,res,payload){
    const binding=requireTicketBinding(payload,runtime);
    const live=await introspectIdentity(runtime,binding,identityTransport);
    const display=text(live.name||payload.displayName||payload.username||payload.userId,'显示名称',60);
    const role=live.role,stamp=now();
    let user;
    store.atomic(()=>{
      const own=store.get('SELECT user_id FROM identities WHERE issuer=? AND subject=?',binding.issuer,binding.subject);
      const otherIssuer=pairedWorkbench&&workbenchIssuers.includes(binding.issuer)?workbenchIssuers.find(issuer=>issuer!==binding.issuer):null;
      const memberId=own?.user_id||(otherIssuer?store.get('SELECT user_id FROM identities WHERE issuer=? AND subject=?',otherIssuer,binding.subject)?.user_id:null);
      if(memberId)user=store.get('SELECT * FROM users WHERE id=?',memberId);
      check(!user||user.active,'本平台访问已被暂停，请联系负责人。',403);
      if(!user){
        const uid=id();
        store.run('INSERT INTO users VALUES(?,?,?,?,?,?,?)',uid,ssoUsername(payload.iss,payload.userId),display,`sso:${token()}`,role,1,stamp);
        user=store.get('SELECT * FROM users WHERE id=?',uid);
      }else{
        store.run('UPDATE users SET name=?,role=? WHERE id=?',display,role,user.id);
        user={...user,name:display,role};
      }
      const accountName=live.accountName||(typeof payload.username==='string'&&!/[\u0000-\u001f]/.test(payload.username)?payload.username.trim().slice(0,80):'');
      store.run(`INSERT INTO identities(issuer,subject,user_id,created_at,updated_at,account_name) VALUES(?,?,?,?,?,?)
        ON CONFLICT(issuer,subject) DO UPDATE SET updated_at=excluded.updated_at,account_name=coalesce(nullif(excluded.account_name,''),identities.account_name)`,
        binding.issuer,binding.subject,user.id,stamp,stamp,accountName);
      store.run('DELETE FROM sso_replays WHERE expires_at<=?',stamp);
      check(!store.get('SELECT jti FROM sso_replays WHERE jti=?',payload.jti),'工作台身份票据已经使用，请重新进入。',401,'SSO_REPLAYED');
      store.run('INSERT INTO sso_replays VALUES(?,?)',payload.jti,new Date(payload.exp*1000).toISOString());
      const previous=cookie(req,!!publicOrigin);if(previous)store.run('DELETE FROM sessions WHERE hash=?',hashToken(previous));
      audit({id:user.id,identityIssuer:binding.issuer,workbenchUserId:binding.subject},'工作台身份进入',null,`${payload.iss}:${payload.userId}`);
    });
    return session(res,{...user,identitySource:'workbench',workbenchUserId:binding.subject},binding);
  }
  function sourceBy(sourceId){const s=store.get('SELECT * FROM sources WHERE id=?',sourceId);check(s,'合作渠道不存在。',404);return s}
  function observe(sourceId,kind,outcome,detail){store.run('INSERT INTO source_observations VALUES(?,?,?,?,?) ON CONFLICT(source_id,kind) DO UPDATE SET outcome=excluded.outcome,detail_json=excluded.detail_json,checked_at=excluded.checked_at',sourceId,kind,outcome,JSON.stringify(detail),now())}
  function pendingReadInfo(source){
    const row=store.get('SELECT * FROM source_pending_reads WHERE source_id=? AND config_key=?',source.id,sourceReadKey(source));
    const result=store.get("SELECT checked_at,outcome FROM source_observations WHERE source_id=? AND kind='sync'",source.id);
    return {nextPage:row?.next_page??null,completedAt:row?.completed_at??null,checkedAt:result?.checked_at??null,failed:result?.outcome==='failed'};
  }
  const readSchedule=sourceId=>store.get('SELECT * FROM source_read_schedules WHERE source_id=?',sourceId);
  const readScheduleJSON=sourceId=>{
    const row=readSchedule(sourceId);
    return {enabled:!!row,minutes:row?.minutes??30,nextAt:row?.next_run_at??null,running:sourceReads.has(sourceId)};
  };
  const nextRead=minutes=>new Date(Date.now()+minutes*60000).toISOString();
  const sourceJSON=s=>({id:s.id,name:s.name,endpoint:s.endpoint,enabled:!!s.enabled,hasCredential:!!s.secret,config:safeJSON(s.config_json),tools:safeJSON(s.tools_json).map(t=>t.name),capabilities:capabilities(s),lastSync:s.last_sync,pendingRead:pendingReadInfo(s),feedbackSync:feedbackAPI.summary(s.id),readSchedule:readScheduleJSON(s.id),observations:store.all('SELECT kind,outcome,detail_json,checked_at FROM source_observations WHERE source_id=?',s.id).map(o=>({kind:o.kind,outcome:o.outcome,detail:safeJSON(o.detail_json),checkedAt:o.checked_at})),projects:store.get("SELECT COUNT(*) AS total,COALESCE(SUM(status='DRAFT'),0) AS drafts,COALESCE(SUM(status='OPEN'),0) AS open FROM projects WHERE source_id=?",s.id)});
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
  function deliveryReady(p){if(!p.source_id)return;check(p.external_id,'项目没有关联来源任务，不能回传。',409);const source=sourceBy(p.source_id);check(source.enabled,'项目合作渠道未启用。',409);check(capabilities(source).upload,'来源文件接收能力尚未配置，当前可预览整理，请联系负责人后再交付。',409,'UPLOAD_UNAVAILABLE')}
  const projectDeliveryConfig=p=>p.source_id?configOf(safeJSON(sourceBy(p.source_id).config_json)):{};
  const stagedBytes=pid=>store.get("SELECT COALESCE(SUM(size),0) AS n FROM assets WHERE project_id=? AND local_copy<>'RELEASED'",pid).n;
  function checkStagingCapacity(project,newBytes,freeBytes){
    if(!newBytes)return;
    const {maxStagedBytes}=deliveryCapacity(projectDeliveryConfig(project));
    check(stagedBytes(project.id)+newBytes<=maxStagedBytes,'项目暂存空间不足。请先续传未完成的交付，或请管理员检查无提交引用的暂存。',413,'STAGING_QUOTA');
    check(freeBytes>=newBytes+128*1024*1024,'服务端剩余空间不足以暂存本次原图，请联系管理员。',507,'STAGING_DISK');
  }
  const diskFree=async()=>{const d=await fs.statfs(assetsDir);return d.bavail*d.bsize};
  const staleStaging="a.local_copy='PRESENT' AND p.source_id IS NOT NULL AND COALESCE(a.staged_at,a.created_at)<? AND NOT EXISTS (SELECT 1 FROM submission_assets sa WHERE sa.asset_id=a.id)";
  const stagingCutoff=()=>new Date(Date.now()-24*3600000).toISOString();
  const memberOwners='(SELECT ? UNION ALL SELECT legacy_id FROM merged_members WHERE member_id=?)';
  const stagedAsset=(p,u,sha)=>store.get(`SELECT id,storage,size FROM assets WHERE project_id=? AND user_id IN ${memberOwners} AND sha256=? AND local_copy='PRESENT' ORDER BY user_id=? DESC,id`,p.id,u.id,u.id,sha,u.id);
  async function jobAuthorization(job,project){
    const actorId=job.authorized_by;
    check(actorId,'这笔交付缺少正式确认记录，请核对后重新确认继续。',409,'DELIVERY_CONFIRMATION_REQUIRED');
    let actor=store.get('SELECT * FROM users WHERE id=? AND active=1',actorId);
    check(actor,'交付操作者已失效，请由管理员核对后恢复。',403);
    if(ssoRequired){
      check(job.authorized_session_hash,'这笔交付缺少确认时的工作台会话，请重新确认继续。',409,'DELIVERY_CONFIRMATION_REQUIRED');
      const binding=store.get('SELECT b.* FROM sso_sessions b JOIN sessions s ON s.hash=b.hash WHERE s.user_id=? AND s.expires_at>? AND s.hash=?',actorId,now(),job.authorized_session_hash);
      check(binding,'交付操作者的工作台会话已失效，成果保留，请重新进入后核对重试。',403);
      actor=await authorizeBinding(actor,binding);
    }
    check(canOperateWork(actor,project),'交付操作者已无权继续发送本项目。',403);
    return actor;
  }
  async function safeResourceRoot(u,p){check(u.role==='admin'||canWork(u,p),'请先承接项目再读取项目资源。',403);check(p.resource_path,'当前项目未配置服务器资源，请选择本机文件夹。',409);const rootReal=await fs.realpath(resourceRoot),target=await fs.realpath(path.resolve(resourceRoot,relativePath(p.resource_path)));check(contained(rootReal,target),'项目资源超出授权范围。',403);return target}
  async function safeResourceTarget(u,p,rel){const root=await safeResourceRoot(u,p),target=await fs.realpath(path.resolve(root,relativePath(rel)||'.'));check(contained(root,target),'不允许访问授权范围外的资源。',403);return {root,target}}
  function isWindowContract(source,config){
    const fields=safeJSON(source.tools_json,[]).find(tool=>tool.name===config.updateTool)?.inputSchema?.properties;
    const runDescription=fields?.runId?.description||'';
    return config.deliveryContract==='mahjong-v1'&&fields?.status?.enum?.includes('PROCESSING')&&runDescription.includes('开始')&&runDescription.includes('首次结果');
  }
  async function sourceTaskForDelivery(project,source,status,authorize){
    const {matched}=await readSourceTask({source,readPage,externalId:project.external_id,status,authorize});
    return matched?.status===status?matched:null;
  }
  async function recoverDeliveryWindow(project,source,{from,to},authorize){
    const matched=await sourceTaskForDelivery(project,source,'PROCESSING',authorize);
    if(!matched)return false;
    if(matched.runId!==undefined&&matched.runId!==null&&matched.runId!=='')return matched.runId===project.run_id;
    // 当前来源列表不回显 runId，更新时间采用北京时间。只有与该次窗口请求的时间吻合才继续。
    // 最终任务写回仍携带原 runId，由来源核验当前处理窗口。
    if(source.endpoint!=='https://gm.bakeai.cn/mcp'||typeof matched.updateTime!=='string')return false;
    const localTime=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(matched.updateTime);
    const updated=Date.parse(localTime?matched.updateTime+'+08:00':matched.updateTime);
    const slack=2000;
    return updated>=from-slack&&updated<=to+slack&&Date.now()-updated<86400000;
  }
  function sameDeliveryResult(task,payload){
    if(!task)return false;
    return Object.entries(payload).every(([category,groups])=>
      Object.entries(groups).every(([key,urls])=>{
        const actual=task[category]?.[key];
        return Array.isArray(actual)&&actual.length===urls.length&&actual.every((value,index)=>value===urls[index]);
      }));
  }
  async function ensureSourceDeliveryWindow(p,source,config,authorize,openWindow){
    if(!isWindowContract(source,config)||store.get('SELECT 1 FROM source_delivery_windows WHERE project_id=? AND run_id=?',p.id,p.run_id))return;
    const snapshot=store.get('SELECT task_status FROM source_feedback WHERE source_id=? AND external_id=? ORDER BY last_seen_at DESC,rowid DESC LIMIT 1',source.id,p.external_id);
    check(snapshot?.task_status!=='SUCCEEDED','来源任务已有交付结果，请从已完成任务的补交入口更新。',409);
    const from=Date.now();
    try{
      // 正式提交已持久化且通过在线授权后，才建立交付所需的来源窗口。
      await openWindow();
    }catch(error){
      const to=Date.now();
      const recovered=error.code==='REMOTE_UNCERTAIN'&&await recoverDeliveryWindow(p,source,{from,to},authorize).catch(()=>false);
      if(!recovered){error.message=`来源处理窗口未能建立。${error.message}`;throw error}
    }
    store.run('INSERT INTO source_delivery_windows VALUES(?,?,?)',p.id,p.run_id,now());
  }
  async function runJob(job){
    const submission=store.get('SELECT * FROM submissions WHERE id=?',job.submission_id),p=projectBy(submission.project_id);
    check(p.status==='SUBMITTING'&&p.run_id===submission.run_id,'项目处理窗口或提交状态已改变，已停止回传。',409);
    check(leaseValid(p),'制作窗口已过期，已停止回传。',409);deliveryReady(p);await jobAuthorization(job,p);
    const source=sourceBy(p.source_id);check(source.enabled,'项目合作渠道未启用。',409);const config=configOf(safeJSON(source.config_json));
    const files=store.all('SELECT a.*,sa.category,sa.group_key,sa.position,sa.remote_url FROM submission_assets sa JOIN assets a ON a.id=sa.asset_id WHERE sa.submission_id=? ORDER BY sa.category,sa.position',submission.id);
    const replacement=store.get('SELECT * FROM delivery_replacements WHERE submission_id=?',submission.id);
    validateDeliveryGroups(config,files,{allowPartial:!!replacement});
    for(const f of files)check(f.size<=config.maxUploadMiB*1024*1024,`图片超过该渠道 ${config.maxUploadMiB} MiB 上传上限，请重新整理。`,413);
    const authorize=()=>jobAuthorization(job,projectBy(p.id));
    const deliverySourceKey=sourceReadKey(source);
    let sender;
    function assertDeliveryCurrent(){
      const current=projectBy(p.id),latestSource=sourceBy(p.source_id);
      check(current.status==='SUBMITTING'&&current.run_id===submission.run_id&&leaseValid(current),'制作窗口已失效，停止后续发送。',409);
      check(latestSource.enabled&&sourceReadKey(latestSource)===deliverySourceKey,'合作渠道已停用或配置已变化，停止后续发送。',409);
    }
    // 写入入口仅在已确认的交付任务内部可用。参数由交付清单生成，不接收浏览器自报的来源参数。
    async function sendTaskResult(images){
      const status=images?'SUCCEEDED':'PROCESSING';
      const run=replacement?{}:{runId:submission.run_id};
      const args={taskId:p.external_id,...run,status};
      if(images)for(const key of ['themeImages','listingImages'])if(Object.hasOwn(images,key))args[key]=images[key];
      const actor=await authorize();
      assertDeliveryCurrent();
      if(images)sender=actor;
      const result=await mcp.call(source,config.updateTool,args);
      if(!confirmed(result,status,{taskId:p.external_id,...run})){
        const signal=value=>({success:typeof value?.success==='boolean'?value.success:null,status:['PENDING','PROCESSING','SUCCEEDED','FAILED'].includes(value?.status)?value.status:'未识别'});
        audit(null,'来源确认结果不明确',p,JSON.stringify({expected:status,outer:signal(result),data:signal(result?.data)}));
        throw new Problem(502,'合作渠道未明确确认本次操作，需核对状态。','REMOTE_UNCERTAIN');
      }
      if(!images){
        const lease=at(result,config.leasePath)||at(result.data,config.leasePath);
        if(lease){
          check(typeof lease==='string'&&Number.isFinite(Date.parse(lease))&&Date.parse(lease)>Date.now(),'合作方返回的处理窗口不可用，请先核对状态。',502,'REMOTE_UNCERTAIN');
          store.run('UPDATE projects SET lease_until=? WHERE id=? AND run_id=?',new Date(lease).toISOString(),p.id,submission.run_id);
        }
      }
    }
    let original, initialGroup;
    async function readReplacementGroup(){
      const current=await sourceTaskForDelivery(p,source,'SUCCEEDED',authorize);
      const urls=current?.[`${original.category}Images`]?.[original.group_key];
      check(Array.isArray(urls)&&urls.every(url=>typeof url==='string')&&urls.filter(url=>url===original.remote_url).length===1,
        '来源当前结果中无法唯一定位原图，请核对该任务的当前图片。',409);
      return urls;
    }
    if(replacement){
      check(supportsReplacement(source),'来源当前不支持更新已成功任务。',409);
      original=replacementOriginal(p,replacement.original_submission_id,replacement.original_asset_id);
      initialGroup=await readReplacementGroup();
    }else await ensureSourceDeliveryWindow(p,source,config,authorize,()=>sendTaskResult());
    const pending=files.filter(file=>!file.remote_url);
    const parallel=config.deliveryContract==='mahjong-v1'?3:1;
    let next=0,failure;
    async function uploadOriginals(){
      while(!failure&&next<pending.length){
        const file=pending[next++];
        try{
          const bytes=await fs.readFile(path.join(assetsDir,file.storage));
          if(failure)return;
          await authorize();
          if(failure)return;
          assertDeliveryCurrent();
          const result=await mcp.call(source,config.uploadTool,{fileName:file.name,contentType:file.mime,contentBase64:bytes.toString('base64')});
          check(result?.success!==false&&result?.data?.success!==false,'来源未确认接收图片，请核对上传结果。',502,'REMOTE_UNCERTAIN');
          let url;
          try{url=new URL(result?.url||result?.data?.url)}catch{throw new Problem(502,'合作渠道未返回有效的成果地址，需先核对上传结果。','REMOTE_UNCERTAIN')}
          check(url.protocol==='https:'&&!url.username&&!url.password,'合作渠道返回的成果地址不符合要求，请先核对上传结果。',502,'REMOTE_UNCERTAIN');
          store.run('UPDATE submission_assets SET remote_url=? WHERE submission_id=? AND asset_id=?',url.href,submission.id,file.id);
          file.remote_url=url.href;
        }catch(error){
          if(!failure||error.code==='REMOTE_UNCERTAIN')failure=error;
        }
      }
    }
    // 已开始的上传收完回执后再结束任务，防止核对或重试时遗漏已收到的图片。
    await Promise.all(Array.from({length:Math.min(parallel,pending.length)},uploadOriginals));
    if(failure)throw failure;
    const latest=projectBy(p.id);check(leaseValid(latest)&&latest.run_id===submission.run_id,'制作窗口已失效，成果已保留，停止回传。',409);
    let payload;
    if(replacement){
      const urls=await readReplacementGroup();
      check(JSON.stringify(urls)===JSON.stringify(initialGroup),'上传期间来源图片已变化，请核对后重试。',409);
      check(!urls.includes(files[0].remote_url),'来源返回了该分组中已有的图片地址，无法核对新版。',409);
      payload={[`${original.category}Images`]:{[original.group_key]:urls.map(url=>url===original.remote_url?files[0].remote_url:url)}};
    }else payload=resultImages(config,files);
    let verifiedByReadback=false;
    try{await sendTaskResult(payload)}catch(error){
      if(error.code!=='REMOTE_UNCERTAIN'||!replacement&&!isWindowContract(source,config))throw error;
      const result=await sourceTaskForDelivery(latest,source,'SUCCEEDED',authorize).catch(()=>null);
      if((!replacement&&result?.runId&&result.runId!==submission.run_id)||!sameDeliveryResult(result,payload))throw error;
      verifiedByReadback=true;
    }
    if(replacement&&!verifiedByReadback){
      const result=await sourceTaskForDelivery(latest,source,'SUCCEEDED',authorize).catch(()=>null);
      check(sameDeliveryResult(result,payload),'来源已响应，改图结果仍需核对。',502,'REMOTE_UNCERTAIN');
    }
    store.atomic(()=>{
      store.run("UPDATE submissions SET status='SENT' WHERE id=?",submission.id);
      store.run("UPDATE jobs SET status='SENT',error='',updated_at=? WHERE id=?",now(),job.id);
      store.run("UPDATE projects SET status='SUBMITTED',progress=99,updated_at=?,revision=revision+1 WHERE id=?",now(),p.id);
      store.notify(submission.user_id,p.id,'作品已送达合作方','合作方已确认收到，本次提交不代表验收结果。');
      if(p.assignee_id!==submission.user_id)store.notify(p.assignee_id,p.id,'管理员代交付已送达','来源已登记本项目作品。');
      audit(sender,'合作方确认接收',p,`交付版本 ${submission.version}`);
      store.run(`UPDATE assets SET local_copy='RELEASING' WHERE local_copy='PRESENT'
        AND id IN (SELECT asset_id FROM submission_assets WHERE submission_id=? AND remote_url IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM submission_assets sa LEFT JOIN jobs j ON j.submission_id=sa.submission_id
          WHERE sa.asset_id=assets.id AND (j.status IS NULL OR j.status<>'SENT'))`,submission.id);
    });
  }
  async function drain(){if(workerActive||closed)return;workerActive=true;try{for(const job of store.all("SELECT * FROM jobs WHERE status='PENDING' ORDER BY created_at LIMIT 10")){store.run("UPDATE jobs SET status='RUNNING',updated_at=? WHERE id=?",now(),job.id);try{await runJob(job)}catch(e){const uncertain=e.code==='REMOTE_UNCERTAIN';store.atomic(()=>{store.run('UPDATE jobs SET status=?,error=?,updated_at=? WHERE id=?',uncertain?'UNCERTAIN':'FAILED',e instanceof Problem?e.message:'发送失败，请联系管理员核对连接。',now(),job.id);const sub=store.get('SELECT * FROM submissions WHERE id=?',job.submission_id);store.run("UPDATE projects SET status='NEEDS_ATTENTION',updated_at=?,revision=revision+1 WHERE id=?",now(),sub.project_id);store.notify(sub.user_id,sub.project_id,'交付需要处理',uncertain?'发送结果需要人工核对，作品已经保存。':'作品已经保存，请查看提交记录并联系管理员。');audit({id:sub.user_id},'交付异常',sub.project_id,uncertain?'结果待核对':'发送失败')})}}}finally{workerActive=false;if(!closed)releaseConfirmedCopies()}}

  const feedbackAPI=createFeedbackAPI({store,readPage,send,jsonBody,auth,sourceBy,projectBy,audit,canSupplementDelivery,withSourceRead});
  const batchAPI=createBatchAPI({store,send,projectBy});
  const sharedResourcesAPI=await createSharedResourcesAPI({store,dataDir,resourceRoot,send,jsonBody,requireAdmin,audit});
  const logManagementAPI=createLogManagementAPI({store,requireAdmin,jsonBody,send,auth});
  async function readPendingSource(source,{actor,authorize}){
    const config=configOf(safeJSON(source.config_json));let added=0,updated=0,pages=0,capped=false;const seenIds=new Set(),tasks=[];
    const configKey=sourceReadKey(source);
    const saved=store.get('SELECT next_page,completed_at FROM source_pending_reads WHERE source_id=? AND config_key=?',source.id,configKey);
    const startPage=saved?.next_page??1,lastPage=startPage+config.maxPages-1;
    const syncStartedAt=now(),statusSchema=safeJSON(source.tools_json,[]).find(t=>t.name===config.listTool)?.inputSchema?.properties?.status;
    const pendingQuery=statusSchema?.enum?.includes('PENDING')&&(config.listArgs.status??statusSchema.default)==='PENDING';
    try{
      for(let page=startPage;page<=lastPage;page++){
        await authorize();
        const value=await readPage(source,page);const items=at(value,config.itemsPath);check(Array.isArray(items),'任务列表字段不符合当前映射，请联系来源方核对。',502);pages++;
        check(items.length||value.hasMore!==true,'来源返回空页却报告后续内容，请核对分页。',502);
        if(!items.length)break;
        for(const item of items){
          const externalId=at(item,config.idPath);check(typeof externalId==='string'&&externalId.length>0&&externalId.length<=200,'任务编号必须是原样字符串，请核对来源字段。',502);check(!seenIds.has(externalId),'来源分页出现重复任务，已停止继续读取。',502);seenIds.add(externalId);
          const field=(key,label,min,max,fallback)=>config[key]?integer(at(item,config[key]),label,min,max):fallback;
          const feedback=at(item,config.feedbackPath),ratings=at(item,config.ratingsPath);
          const message=feedback==null?'':typeof feedback==='string'?feedback:JSON.stringify(feedback);
          check(message.length<=20000,'来源反馈内容超过限制。',502);check(ratings==null||Array.isArray(ratings),'来源逐图反馈不是列表。',502);const ratingsJSON=JSON.stringify(ratings||[]);check(ratingsJSON.length<=100000,'来源逐图反馈过大。',502);
          tasks.push({externalId,title:text(at(item,config.titlePath),'来源项目名称',120),description:text(at(item,config.descriptionPath)||'请向项目合作方核对具体要求。','来源要求',10000),theme:field('requiredThemePath','主题作品数量',0,60,config.deliveryContract==='mahjong-v1'?7:1),listing:field('requiredListingPath','展示作品数量',0,60,config.deliveryContract==='mahjong-v1'?2:1),width:field('minWidthPath','最小宽度',1,20000,1),height:field('minHeightPath','最小高度',1,20000,1),requirementsJSON:JSON.stringify(taskRequirements(item,config)),message,ratingsJSON});
          check(tasks.at(-1).theme+tasks.at(-1).listing>0,'来源交付要求至少包含一类作品。',502);
          tasks.at(-1).confirmedPending=pendingQuery&&item.status==='PENDING';
          tasks.at(-1).details=sourceTaskSnapshot(item);
          tasks.at(-1).sourceStatus=typeof item.status==='string'?item.status:'';
        }
        const total=typeof value.total==='number'||typeof value.total==='string'&&/^\d+$/.test(value.total)?Number(value.total):null;
        // 兼容来源只在末页给空列表的契约；有显式更多时，短页也继续。
        const more=value.hasMore===true||Number.isSafeInteger(total)&&total>page*config.pageSize||value.hasMore!==false&&items.length>=config.pageSize;
        if(!more)break;
        if(page===lastPage)capped=true;
      }
      await authorize();
      // 本轮页全部通过校验后再落库；不因半轮分页失败留下未经核对的新任务。
      store.atomic(()=>{for(const item of tasks){
        let project=store.get('SELECT * FROM projects WHERE source_id=? AND external_id=?',source.id,item.externalId);
        if(actor&&project?.status==='RELEASE_PENDING'&&item.confirmedPending){
          const release=store.get('SELECT * FROM project_releases WHERE project_id=?',project.id);
          if(release&&release.run_id===project.run_id&&release.requested_at<syncStartedAt&&!projectWrites.has(project.id)){completeRelease(project,actor);project=projectBy(project.id)}
        }
        if(!project){const pid=id();store.run('INSERT INTO projects(id,title,description,status,source_id,external_id,required_theme,required_listing,min_width,min_height,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',pid,item.title,item.description,config.autoPublish?'OPEN':'DRAFT',source.id,item.externalId,item.theme,item.listing,item.width,item.height,now(),now());added++;project=projectBy(pid)}
        else if(['OPEN','DRAFT'].includes(project.status)&&(project.title!==item.title||project.description!==item.description||project.required_theme!==item.theme||project.required_listing!==item.listing||project.min_width!==item.width||project.min_height!==item.height||store.get('SELECT content_json FROM project_requirements WHERE project_id=?',project.id)?.content_json!==item.requirementsJSON)){
          store.run("UPDATE projects SET title=?,description=?,required_theme=?,required_listing=?,min_width=?,min_height=?,status='DRAFT',updated_at=?,revision=revision+1 WHERE id=?",item.title,item.description,item.theme,item.listing,item.width,item.height,now(),project.id);updated++;
        }
        if(config.autoPublish&&['OPEN','DRAFT'].includes(project.status))store.run("UPDATE projects SET status='OPEN' WHERE id=?",project.id);
        if(['OPEN','DRAFT'].includes(project.status))store.run('INSERT INTO project_requirements VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET content_json=excluded.content_json',project.id,item.requirementsJSON);
        saveSourceFeedbackRecord({store,source,payload:{externalId:item.externalId,title:item.title,status:item.sourceStatus,message:item.message,ratings:safeJSON(item.ratingsJSON,[]),details:item.details}});
      }
        const stamp=now(),nextPage=capped?lastPage+1:null;
        store.run('UPDATE sources SET last_sync=? WHERE id=?',stamp,source.id);
        store.run(`INSERT INTO source_pending_reads VALUES(?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET
          config_key=excluded.config_key,next_page=excluded.next_page,completed_at=excluded.completed_at`,source.id,configKey,nextPage,capped?saved?.completed_at??null:stamp);
        observe(source.id,'sync','success',{read:tasks.length,added,updated,pages,capped,nextPage,trigger:actor?'manual':'scheduled'});
        audit(actor,actor?'同步合作渠道':'定时读取待处理项目',null,`新增 ${added} 项，变更 ${updated} 项；${config.autoPublish?'直接展示':'待审核发布'}`);
      });
      return {added,updated,read:tasks.length,pages,capped,nextPage:capped?lastPage+1:null};
    }catch(e){if(!['SOURCE_READ_STOPPED','PLATFORM_CLOSED'].includes(e.code))observe(source.id,'sync','failed',{message:'最近读取未完成，本轮未导入新需求；请核对网络、授权和字段映射。',trigger:actor?'manual':'scheduled'});throw e}
  }
  let scheduleActive=false;
  async function runSourceSchedules(){
    if(closed||scheduleActive||maintenanceActive())return;
    scheduleActive=true;
    try{
      const due=store.all(`SELECT r.source_id,r.generation FROM source_read_schedules r JOIN sources s ON s.id=r.source_id
        WHERE s.enabled=1 AND r.next_run_at<=? ORDER BY r.next_run_at,r.source_id LIMIT 8`,now());
      for(const entry of due){
        if(closed||maintenanceActive())return;
        if(sourceReads.has(entry.source_id)||sourceWrites.has(entry.source_id))continue;
        await withSourceRead(entry.source_id,async()=>{
          const schedule=readSchedule(entry.source_id),source=sourceBy(entry.source_id);
          if(!source.enabled||schedule?.generation!==entry.generation||schedule.next_run_at>now())return;
          const key=sourceReadKey(source);
          const authorize=()=>{
            check(!closed,'服务正在关闭，停止定时读取。',409,'PLATFORM_CLOSED');
            const latest=sourceBy(source.id),active=readSchedule(source.id);
            check(latest.enabled&&active?.generation===schedule.generation&&sourceReadKey(latest)===key,'定时读取已停用或配置变化。',409,'SOURCE_READ_STOPPED');
          };
          // 先占用本次时段。重载或中断不会集中补跑错过的时段。
          const advance=()=>store.run('UPDATE source_read_schedules SET next_run_at=? WHERE source_id=? AND generation=?',nextRead(schedule.minutes),source.id,schedule.generation);
          advance();
          try{
            await readPendingSource(source,{actor:null,authorize});
          }catch(error){
            if(['SOURCE_READ_STOPPED','PLATFORM_CLOSED'].includes(error.code))return;
            // 待处理项目字段异常时，仍尝试按反馈契约读取来源信息。
          }
          const saved=safeJSON(schedule.feedback_cursor_json,null);
          let start=saved?.configKey===key?saved:null;
          try{
            // 每次最多两个分页批次；未读完记录位置，下个周期从这里继续。
            for(let batch=0;batch<2;batch++){
              authorize();
              const result=await feedbackAPI.readBatch(source,{actor:null,authorize,start});
              authorize();
              store.run('UPDATE source_read_schedules SET feedback_cursor_json=? WHERE source_id=? AND generation=?',result.next?JSON.stringify(result.next):null,source.id,schedule.generation);
              if(!result.next)break;
              start=result.next;
            }
          }catch{/* 读取模块已保存安全的失败/未读完状态，不重试外部请求。 */}
          finally{if(!closed&&readSchedule(source.id)?.generation===schedule.generation)advance();}
        });
      }
    }finally{scheduleActive=false;}
  }
  async function api(req,res,url){
    guards(req,getPort(),guardOrigins);expire();const method=req.method,pathname=url.pathname;
    limited(limits,`all:${req.socket.remoteAddress}`,600,60000);
    if(method==='GET'&&pathname==='/api/auth/config')return send(res,200,{ssoRequired,parentOrigins,entryId:ssoRequired?runtime.entryId:'',publicOrigin:publicOrigin?`https://${req.headers.host}`:''});
    if(method==='GET'&&pathname==='/api/health'){
      const maintenance=maintenanceActive();
      return send(res,200,{ok:true,mode:ssoRequired?'workbench':'local-development',version:release?.version||'0.3.0',...(maintenanceFile?{releaseId:release?.id??null,frontendDigest:release?.frontendDigest??null,maintenance,draining:maintenance&&Boolean(activeWrites||sourceReads.size||workerActive)}:{})});
    }
    if(method==='POST'&&pathname==='/api/sso/exchange'){
      const b=await jsonBody(req);
      check(ssoRequired,'当前环境未开启工作台身份入口。',409,'SSO_DISABLED');
      limited(limits,`sso:${req.socket.remoteAddress}`,30,60000);
      const payload=verifyConfiguredTicket(text(b.ticket,'工作台身份票据',12000),runtime,b.parentOrigin);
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
    if(!['GET','HEAD'].includes(method)){check(equal(req.headers['x-csrf-token'],u.csrf),'登录状态已变化，请刷新后重试。',403);if(!/^\/api\/projects\/[^/]+\/uploads$/.test(pathname))limited(limits,`write:${u.id}`,180,60000)}
    if(await feedbackAPI.handle(req,res,url,u))return;
    if(method!=='GET'&&/^\/api\/batches(?:\/|$)/.test(pathname))return send(res,410,{error:'请从交付区打开来源任务，确认后交付。'});
    if(await batchAPI(req,res,url,u))return;
    if(await sharedResourcesAPI(req,res,url,u))return;
    if(await logManagementAPI(req,res,url,u))return;
    if(method==='POST'&&pathname==='/api/logout'){store.atomic(()=>{audit(u,'退出接单平台',null);store.run('DELETE FROM sessions WHERE hash=?',u.session_hash)});return send(res,200,{ok:true},{'Set-Cookie':`${publicOrigin?'__Host-orderplatform_session':'orderplatform_session'}=; HttpOnly; ${publicOrigin?'Secure; SameSite=None':'SameSite=Strict'}; Path=/; Max-Age=0`})}
    if(method==='POST'&&pathname==='/api/activity/visit'){
      const b=await jsonBody(req);check(b&&typeof b==='object'&&!Array.isArray(b)&&Object.keys(b).every(k=>['route','projectId'].includes(k)),'访问记录仅接受页面与项目标识。');
      check(typeof b.route==='string'&&Object.hasOwn(activityPages,b.route),'访问页面不正确。');if(adminPages.has(b.route))requireAdmin(u);
      let project=null;if(b.projectId){check(b.route==='delivery','只有作品页面可关联项目。');const p=projectBy(text(b.projectId,'项目编号',100));check(canRead(u,p),'无权访问该项目。',403);project=p.id}
      limited(limits,`visit:${u.id}`,60,60000);store.recordActivity(u,{kind:'view',action:`浏览${activityPages[b.route]}`,route:b.route,project});return send(res,201,{ok:true});
    }
    if(method==='GET'&&pathname==='/api/admin/activity'){
      requireAdmin(u);const params=url.searchParams,clauses=["(kind<>'view' OR audit_id IS NOT NULL OR latest_view=1)"],args=[];
      const identity=params.get('identity')||'all',kind=params.get('kind')||'all';
      check(['all','workbench','local','system'].includes(identity)&&['all','access','view','operation'].includes(kind),'记录筛选条件不正确。');
      if(identity!=='all'){clauses.push('identity_source=?');args.push(identity)}if(kind!=='all'){clauses.push('kind=?');args.push(kind)}
      const q=params.get('q')||'';check(q.length<=100,'账号或操作关键词过长。');if(q){clauses.push("(instr(display_name,?)>0 OR instr(account_name,?)>0 OR instr(subject,?)>0 OR instr(action,?)>0 OR instr(project_title,?)>0)");args.push(q,q,q,q,q)}
      const from=params.get('from'),to=params.get('to');
      for(const [key,value] of [['from',from],['to',to]])if(value){check(value.length<=30&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value,'记录时间格式不正确。');clauses.push(`created_at ${key==='from'?'>=':'<='} ?`);args.push(value)}
      check(!from||!to||from<=to,'开始时间不能晚于结束时间。');
      const before=params.get('before');if(before){check(/^[1-9]\d{0,14}$/.test(before)&&Number.isSafeInteger(Number(before)),'分页位置不正确。');const anchor=store.get('SELECT created_at FROM activity_events WHERE id=?',Number(before));if(anchor){clauses.push('(created_at<? OR (created_at=? AND id<?))');args.push(anchor.created_at,anchor.created_at,Number(before))}else clauses.push('0')}
      const rows=store.all(`SELECT * FROM activity_events WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT 51`,...args),hasMore=rows.length>50,records=rows.slice(0,50);
      return send(res,200,{records,hasMore,nextBefore:hasMore?records.at(-1).id:null});
    }
    if(method==='POST'&&pathname==='/api/password'){
      check(u.identitySource!=='workbench','请在美术工作台管理账号与密码。',403);
      const b=await jsonBody(req);check(await verifyPassword(b.currentPassword,u.password),'当前密码不正确。',403);const hash=await passwordHash(b.password);store.atomic(()=>{store.run('UPDATE users SET password=? WHERE id=?',hash,u.id);store.run('DELETE FROM sessions WHERE user_id=?',u.id);audit(u,'修改密码',null)});return session(res,u);
    }
    if(pathname==='/api/admin/delivery-staging'&&method==='GET'){
      requireAdmin(u);
      const breakdown=store.all(`SELECT kind,COUNT(*) AS count,SUM(size) AS bytes FROM (
        SELECT a.size,CASE WHEN a.local_copy='RELEASING' THEN 'releasing'
        WHEN EXISTS (SELECT 1 FROM submission_assets sa JOIN jobs j ON j.submission_id=sa.submission_id WHERE sa.asset_id=a.id AND j.status='UNCERTAIN') THEN 'uncertain'
        WHEN EXISTS (SELECT 1 FROM submission_assets sa JOIN jobs j ON j.submission_id=sa.submission_id WHERE sa.asset_id=a.id AND j.status='FAILED') THEN 'retry'
        WHEN EXISTS (SELECT 1 FROM submission_assets sa WHERE sa.asset_id=a.id) THEN 'referenced'
        WHEN COALESCE(a.staged_at,a.created_at)<? THEN 'eligible' ELSE 'unsubmitted' END AS kind
        FROM assets a JOIN projects p ON p.id=a.project_id WHERE p.source_id IS NOT NULL AND a.local_copy<>'RELEASED') GROUP BY kind`,stagingCutoff());
      return send(res,200,{breakdown});
    }
    if(method==='POST'&&['/api/admin/delivery-staging/preview','/api/admin/delivery-staging/cleanup'].includes(pathname)){
      requireAdmin(u);const b=await jsonBody(req),cutoff=stagingCutoff();
      for(const [key,value] of stagingCleanup)if(value.expires<=Date.now())stagingCleanup.delete(key);
      if(pathname.endsWith('/preview')){
        const rows=store.all(`SELECT a.id,a.size,COALESCE(a.staged_at,a.created_at) AS stamp FROM assets a JOIN projects p ON p.id=a.project_id WHERE ${staleStaging} ORDER BY stamp,a.id LIMIT 200`,cutoff);
        const key=rows.length?id():null;
        stagingCleanup.delete(u.session_hash);
        if(key)stagingCleanup.set(u.session_hash,{key,rows,expires:Date.now()+120000});
        return send(res,200,{key,count:rows.length,bytes:rows.reduce((n,row)=>n+row.size,0)});
      }
      const preview=stagingCleanup.get(u.session_hash);
      check(b.confirm===true&&preview&&b.key===preview.key,'清理核对已过期，请重新预览。',409);
      stagingCleanup.delete(u.session_hash);
      store.atomic(()=>{
        for(const row of preview.rows){
          check(store.get(`SELECT 1 FROM assets a JOIN projects p ON p.id=a.project_id WHERE ${staleStaging} AND a.id=? AND COALESCE(a.staged_at,a.created_at)=?`,cutoff,row.id,row.stamp),'暂存已有变化，未清理任何文件。请重新核对。',409);
          store.run("UPDATE assets SET local_copy='RELEASING' WHERE id=?",row.id);
        }
        audit(u,'清理未提交原图暂存',null,`${preview.rows.length} 张`);
      });
      releaseConfirmedCopies();
      const released=preview.rows.filter(row=>store.get('SELECT local_copy FROM assets WHERE id=?',row.id)?.local_copy==='RELEASED');
      return send(res,200,{released:released.length,bytes:released.reduce((n,row)=>n+row.size,0),remaining:preview.rows.length-released.length});
    }
    if(pathname==='/api/deliveries'&&method==='GET'){
      const admin=u.role==='admin';
      const rows=store.all(`SELECT p.id,p.title,p.status,p.assignee_id,p.lease_until,p.source_id,p.updated_at,
          u.name AS assignee_name,s.name AS source_name,sub.version,sub.run_id AS submission_run,p.run_id,j.status AS job_status,j.updated_at AS job_updated_at,
          (SELECT MAX(previous.version) FROM submissions previous JOIN jobs pj ON pj.submission_id=previous.id
            WHERE previous.project_id=p.id AND previous.run_id=p.run_id AND pj.status='SENT' AND previous.version<sub.version) AS previous_confirmed_version,
          (SELECT count(*) FROM submission_assets WHERE submission_id=sub.id) AS total,
          (SELECT count(*) FROM submission_assets WHERE submission_id=sub.id AND remote_url IS NOT NULL) AS uploaded
        FROM projects p JOIN sources s ON s.id=p.source_id JOIN users u ON u.id=p.assignee_id
        LEFT JOIN submissions sub ON sub.id=(SELECT id FROM submissions WHERE project_id=p.id${admin?'':' AND (user_id=? OR run_id=p.run_id)'} ORDER BY version DESC LIMIT 1)
        LEFT JOIN jobs j ON j.submission_id=sub.id
        WHERE p.status!='ARCHIVED' AND p.external_id IS NOT NULL AND p.external_id!=''${admin?'':' AND p.assignee_id=?'}
          AND (j.id IS NOT NULL OR p.status IN ('PROCESSING','CHANGES_REQUESTED','SUBMITTING','NEEDS_ATTENTION'))
        ORDER BY COALESCE(j.updated_at,p.updated_at) DESC,p.id`,...admin?[]:[u.id,u.id]);
      const deliveries=rows.map(row=>{
        const source=sourceBy(row.source_id),available=!!source.enabled&&capabilities(source).upload&&leaseValid(row);
        return {
          id:row.id,title:row.title,status:row.status,assigneeName:row.assignee_name,sourceName:row.source_name,
          canStart:writableStates.includes(row.status)&&available,
          canContinue:row.job_status==='FAILED'&&row.status==='NEEDS_ATTENTION'&&row.submission_run===row.run_id&&available,
          canReview:row.job_status==='UNCERTAIN'&&u.role==='admin',
          canReplace:row.job_status==='SENT'&&canSupplementDelivery(projectBy(row.id),u),
          previousConfirmedVersion:row.previous_confirmed_version,
          job:row.job_status?{status:row.job_status,version:row.version,updatedAt:row.job_updated_at,total:row.total,uploaded:row.uploaded}:null,
        };
      });
      return send(res,200,{deliveries});
    }
    if(pathname==='/api/projects/read-time'&&method==='GET'){
      const {lastReadAt}=store.get('SELECT max(last_sync) AS lastReadAt FROM sources WHERE enabled=1');
      return send(res,200,{lastReadAt});
    }
    if(pathname==='/api/projects'&&method==='GET'){
      const rows=store.all('SELECT p.*,u.name AS assignee_name,s.name AS source_name FROM projects p LEFT JOIN users u ON u.id=p.assignee_id LEFT JOIN sources s ON s.id=p.source_id ORDER BY p.created_at DESC').filter(p=>canRead(u,p)||publicProjectStates.has(p.status));
      return send(res,200,{projects:rows.map(p=>canRead(u,p)?projectJSON(p,u):projectSummary(p)),favorites:store.all('SELECT project_id FROM favorites WHERE user_id=?',u.id).map(f=>f.project_id)});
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
      if(action==='check-claim'&&method==='POST')throw new Problem(409,'承接状态由接单平台记录，请刷新项目。');
      if(action==='favorite'&&method==='POST'){const b=await jsonBody(req);b.saved?store.run('INSERT OR IGNORE INTO favorites VALUES(?,?)',u.id,p.id):store.run('DELETE FROM favorites WHERE user_id=? AND project_id=?',u.id,p.id);return send(res,200,{saved:!!b.saved})}
      if(action==='claim'&&method==='POST'){
        const b=await jsonBody(req);check(b.confirm===true,'请先确认项目要求和必要的信息使用说明。');check(u.active,'账号不可用。',403);check(p.status==='OPEN','项目已被承接或状态发生变化。',409,'CLAIM_CONFLICT');
        const runId=id(),lease=p.source_id?null:new Date(Date.now()+p.lease_hours*3600000).toISOString();
        store.atomic(()=>{check(store.get('SELECT COUNT(*) AS n FROM projects WHERE assignee_id=? AND status IN (\'PROCESSING\',\'CHANGES_REQUESTED\')',u.id).n<5,'同时制作的项目已达 5 个，请先完成现有项目。',409,'CLAIM_LIMIT');const result=store.run("UPDATE projects SET status='PROCESSING',assignee_id=?,run_id=?,lease_until=?,progress=0,updated_at=?,revision=revision+1 WHERE id=? AND status='OPEN'",u.id,runId,lease,now(),p.id);check(result.changes===1,'项目已被其他成员承接。',409,'CLAIM_CONFLICT');store.run('INSERT INTO attempts VALUES(?,?,?,?,?,?)',runId,p.id,u.id,'PROCESSING',now(),null);audit(u,'承接项目',p,'仅记录在接单平台，未向需求方发送承接或进度信息。');});
        return send(res,200,{project:projectJSON(projectBy(p.id),u)});
      }
      if(action==='progress'&&method==='POST'){work(u,p);const b=await jsonBody(req),progress=integer(b.progress,'制作进度',0,99);store.run('UPDATE projects SET progress=?,updated_at=?,revision=revision+1 WHERE id=?',progress,now(),p.id);audit(u,'更新制作进度',p,`${progress}%`);return send(res,200,{project:projectJSON(projectBy(p.id),u)})}
      if(action==='draft'&&method==='GET'){check(canOperateWork(u,p),'无权查看此草稿。',403);const row=store.get(`SELECT * FROM drafts WHERE project_id=? AND user_id IN ${memberOwners} AND run_id=? ORDER BY updated_at DESC,user_id=? DESC`,p.id,u.id,u.id,p.run_id,u.id);return send(res,200,{draft:row?safeJSON(row.content_json):null,updatedAt:row?.updated_at})}
      if(action==='draft'&&method==='PUT'){
        work(u,p);const b=await jsonBody(req);check(Array.isArray(b.entries)&&b.entries.length<=2500,'草稿条目数量不正确。');
        const entries=b.entries.map(e=>{check(e&&['theme','listing','backup',''].includes(e.category),'作品分类不正确。');return {path:relativePath(e.path),name:text(e.name,'文件名',255),category:e.category,...e.groupKey?{groupKey:validateGroup(p.source_id?safeJSON(sourceBy(p.source_id).config_json):{},e.category,e.groupKey)}:{},size:integer(e.size,'文件大小',0,maxImageBytes),modifiedAt:typeof e.modifiedAt==='string'?e.modifiedAt.slice(0,40):'',order:integer(e.order??0,'排列顺序',0,10000)}});
        const content={mode:b.mode==='server'?'server':'local',rootName:text(b.rootName||'','目录名称',255,true),entries};
        store.run('INSERT INTO drafts VALUES(?,?,?,?,?) ON CONFLICT(project_id,user_id,run_id) DO UPDATE SET content_json=excluded.content_json,updated_at=excluded.updated_at',p.id,u.id,p.run_id,JSON.stringify(content),now());return send(res,200,{savedAt:now()});
      }
      if(action==='staging-plan'&&method==='POST'){
        const b=await jsonBody(req);check(b&&typeof b==='object'&&!Array.isArray(b),'暂存核对信息无效。');const reserve=b.reserve===true;
        if(b.replacement){
          check(b.entries?.length===1&&canSupplementDelivery(p,u),'当前项目无法更新单张图片。',409);
          const original=replacementOriginal(p,text(b.replacement.submissionId,'原交付记录',100),text(b.replacement.assetId,'原作品编号',100));
          check(original.sha256!==b.entries[0]?.sha256,'新版图片内容与原图相同。',409);
        }else work(u,p);
        deliveryReady(p);
        const {maxImages,maxImageBytes:maxBytes,maxStagedBytes}=deliveryCapacity(projectDeliveryConfig(p));
        check(Array.isArray(b.entries)&&b.entries.length>0&&b.entries.length<=maxImages,'提交作品数量不正确。');
        const freeBytes=await diskFree(),seen=new Set(),available=[];let newBytes=0;
        for(const entry of b.entries){
          check(typeof entry?.sha256==='string'&&/^[a-f0-9]{64}$/.test(entry.sha256)&&!seen.has(entry.sha256),'作品校验值不正确或重复。');
          seen.add(entry.sha256);
          const size=integer(entry.size,'作品大小',1,maxBytes),asset=stagedAsset(p,u,entry.sha256);
          if(asset?.size===size)available.push({sha256:entry.sha256,id:asset.id});else newBytes+=size;
        }
        checkStagingCapacity(p,newBytes,freeBytes);
        if(reserve)for(const asset of available)store.run("UPDATE assets SET staged_at=? WHERE id=? AND local_copy='PRESENT'",now(),asset.id);
        return send(res,200,{reusable:available.length,...reserve?{assets:available}:{},newBytes,maxStagedBytes});
      }
      if(action==='uploads'&&method==='POST'){
        const replaceSubmission=url.searchParams.get('replaceSubmission'),replaceAsset=url.searchParams.get('replaceAsset');
        const validateWork=(actor,project)=>{
          if(!replaceSubmission&&!replaceAsset)return work(actor,project);
          check(replaceSubmission&&replaceAsset&&canSupplementDelivery(project,actor),'当前项目无法更新单张图片。',409);
          return replacementOriginal(project,replaceSubmission,replaceAsset);
        };
        const original=validateWork(u,p);deliveryReady(p);check(uploads<2,'平台正在接收其他作品，当前图片稍后重试。',429,'STAGING_BUSY');limited(limits,`upload:${u.id}`,420,60000);check(Number(req.headers['content-length']||0)<=maxImageBytes,'图片超过 50 MiB。',413);uploads++;
        try{
          const uploadLimit=p.source_id?configOf(safeJSON(sourceBy(p.source_id).config_json)).maxUploadMiB*1024*1024:maxImageBytes;const bytes=await body(req,uploadLimit),info=inspectImage(bytes);check(info.mime===(req.headers['content-type']||'').split(';')[0],'图片内容与文件类型不一致。',415);
          let filename;try{filename=decodeURIComponent(req.headers['x-file-name']||'')}catch{throw new Problem(400,'文件名编码不正确。')}
          filename=text(filename,'文件名',255);check(!/[\\/]/.test(filename),'文件名不能包含目录。');const sha=createHash('sha256').update(bytes).digest('hex');
          check(!req.headers['x-file-sha256']||req.headers['x-file-sha256']===sha,'原图内容已变化，请重新核对。',409);
          check(!original||original.sha256!==sha,'新版图片内容与原图相同。',409);
          const old=store.get(`SELECT * FROM assets WHERE project_id=? AND user_id IN ${memberOwners} AND sha256=? ORDER BY local_copy='PRESENT' DESC,user_id=? DESC,id`,p.id,u.id,u.id,sha,u.id);
          const assetJSON=a=>({id:a.id,name:a.name,size:a.size,mime:a.mime,width:a.width,height:a.height,sha256:a.sha256});
          if(old?.local_copy==='PRESENT'){store.run('UPDATE assets SET staged_at=? WHERE id=?',now(),old.id);return send(res,200,{asset:assetJSON(old)});}
          // 先完成已登记的释放，避免重新暂存时覆盖待清理的文件索引。
          if(old?.local_copy==='RELEASING'){
            releaseConfirmedCopies();
            check(store.get('SELECT local_copy FROM assets WHERE id=?',old.id).local_copy==='RELEASED','原图副本正在清理，请稍后重试。',409);
          }
          checkStagingCapacity(p,bytes.length,await diskFree());
          const assetId=old?.id||id(),storage=old?id():assetId;
          await fs.writeFile(path.join(assetsDir,storage),bytes,{flag:'wx',mode:0o600});
          try{
            const live=ssoRequired?await auth(req):u;
            check(live?.id===u.id,'工作台授权已失效。',401);
            validateWork(live,projectBy(p.id));
            if(old)store.run("UPDATE assets SET storage=?,local_copy='PRESENT',staged_at=? WHERE id=?",storage,now(),assetId);
            else store.run('INSERT INTO assets(id,project_id,user_id,name,storage,sha256,size,mime,width,height,created_at,staged_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',assetId,p.id,u.id,filename,storage,sha,bytes.length,info.mime,info.width,info.height,now(),now());
          }catch(error){await fs.unlink(path.join(assetsDir,storage));throw error}
          audit(u,'暂存交付作品',p,filename);
          return send(res,old?200:201,{asset:assetJSON({id:assetId,name:old?.name||filename,size:bytes.length,...info,sha256:sha})});
        }finally{uploads--}
      }
      if(action==='submissions'&&method==='POST'){
        const b=await jsonBody(req);check(b.confirm===true,'请确认本次提交作品。');const requestKey=text(b.requestKey,'提交标识',100);const groupConfig=projectDeliveryConfig(p);
        check(Array.isArray(b.assets)&&b.assets.length>0&&b.assets.length<=deliveryCapacity(groupConfig).maxImages,'提交作品数量不正确。');
        const replacement=b.replacement?{submissionId:text(b.replacement.submissionId,'原交付记录',100),assetId:text(b.replacement.assetId,'原作品编号',100)}:null;
        const normalized=b.assets.map(a=>{if(replacement)return {id:text(a.id,'作品编号',100)};check(['theme','listing'].includes(a.category),'提交作品必须分为主题作品或展示作品。');const group=validateGroup(groupConfig,a.category,a.groupKey||'');return {id:text(a.id,'作品编号',100),category:a.category,...group?{groupKey:group}:{}}});
        const digest=createHash('sha256').update(JSON.stringify(replacement?{replacement,assets:normalized}:normalized)).digest('hex');const old=store.get('SELECT * FROM submissions WHERE project_id=? AND request_key=?',p.id,requestKey);
        if(old){check(old.user_id===u.id&&old.manifest_hash===digest,'同一次提交标识对应的作品不一致，请重新核对。',409);return send(res,200,{submission:submissionJSON(old),project:projectJSON(p,u)})}
        if(replacement){
          check(normalized.length===1&&canSupplementDelivery(p,u),'当前项目无法更新单张图片。',409);
          const original=replacementOriginal(p,replacement.submissionId,replacement.assetId);
          Object.assign(normalized[0],{category:original.category,groupKey:original.group_key});
          const candidate=store.get(`SELECT sha256 FROM assets WHERE id=? AND project_id=? AND user_id IN ${memberOwners}`,normalized[0].id,p.id,u.id,u.id);
          check(candidate&&candidate.sha256!==original.sha256,'新版图片与原图内容相同或未暂存。',409);
        }else work(u,p);
        deliveryReady(p);check(new Set(normalized.map(a=>a.id)).size===normalized.length,'同一张图片不能重复提交。');
        const files=normalized.map(a=>{const row=store.get(`SELECT * FROM assets WHERE id=? AND project_id=? AND user_id IN ${memberOwners} AND local_copy='PRESENT'`,a.id,p.id,u.id,u.id);check(row,'有图片尚未传入本平台，继续后只会补传缺少的原图。',409,'STAGING_MISSING');check(row.width>=p.min_width&&row.height>=p.min_height,`${row.name} 未达到项目尺寸要求。`);return {...row,category:a.category,group_key:a.groupKey||''}});
        validateDeliveryGroups(groupConfig,files,{allowPartial:!!replacement});if(!replacement)check(files.filter(a=>a.category==='theme').length>=p.required_theme&&files.filter(a=>a.category==='listing').length>=p.required_listing,'主题作品或展示作品数量未达到项目要求。');check(new Set(files.map(a=>a.sha256)).size===files.length,'交付中有内容完全相同的图片，请去重。');
        const sid=id(),version=store.get('SELECT COALESCE(MAX(version),0)+1 AS n FROM submissions WHERE project_id=?',p.id).n;
        store.atomic(()=>{
          if(replacement)check(canSupplementDelivery(projectBy(p.id),u),'项目交付状态已变化。',409);else work(u,projectBy(p.id));
          store.run('INSERT INTO submissions VALUES(?,?,?,?,?,?,?,?,?)',sid,p.id,u.id,p.run_id,version,requestKey,digest,p.source_id?'QUEUED':'RECEIVED',now());
          if(replacement)store.run('INSERT INTO delivery_replacements VALUES(?,?,?)',sid,replacement.submissionId,replacement.assetId);
          files.forEach((a,i)=>store.run('INSERT INTO submission_assets(submission_id,asset_id,category,position,remote_url,group_key) VALUES(?,?,?,?,?,?)',sid,a.id,a.category,i,null,a.group_key));
          store.run('UPDATE projects SET status=?,progress=99,updated_at=?,revision=revision+1 WHERE id=?',p.source_id?'SUBMITTING':'SUBMITTED',now(),p.id);
          if(p.source_id)store.run('INSERT INTO jobs(id,submission_id,status,error,created_at,updated_at,authorized_by,authorized_session_hash) VALUES(?,?,?,?,?,?,?,?)',id(),sid,'PENDING','',now(),now(),u.id,u.session_hash||null);
          else{notifyAdmins(p,'收到项目作品',`${u.name} 提交了第 ${version} 版作品。`);store.notify(u.id,p.id,'作品已提交到本平台',`第 ${version} 版已保存，等待项目反馈。`)}
          audit(u,replacement?'提交单张改图':'提交作品',p,`版本 ${version}，${files.length} 张`);
        });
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
      if(action==='archive'&&method==='POST'){
        requireAdmin(u);check(['OPEN','DRAFT','COMPLETED','FAILED'].includes(p.status),'进行中的项目不能直接归档。',409);
        store.atomic(()=>{store.run('INSERT INTO project_archives VALUES(?,?,?) ON CONFLICT(project_id) DO UPDATE SET previous_status=excluded.previous_status,archived_at=excluded.archived_at',p.id,p.status,now());store.run("UPDATE projects SET status='ARCHIVED',updated_at=?,revision=revision+1 WHERE id=?",now(),p.id);audit(u,'归档项目',p)});
        return send(res,200,{project:projectJSON(projectBy(p.id),u)});
      }
      if(action==='restore'&&method==='POST'){
        requireAdmin(u);const b=await jsonBody(req);check(b.confirm===true,'请确认恢复归档项目。');
        const current=projectBy(p.id),snapshot=store.get('SELECT previous_status FROM project_archives WHERE project_id=?',p.id);
        check(current.status==='ARCHIVED','项目已恢复或状态已变化，请刷新。',409);
        check(snapshot&&['OPEN','DRAFT','COMPLETED','FAILED'].includes(snapshot.previous_status),'旧归档没有保存原状态，不能自动猜测恢复；请联系负责人核对历史记录。',409);
        store.atomic(()=>{store.run('UPDATE projects SET status=?,updated_at=?,revision=revision+1 WHERE id=?',snapshot.previous_status,now(),p.id);store.run('DELETE FROM project_archives WHERE project_id=?',p.id);audit(u,'恢复归档项目',p,`恢复为${statusNames[snapshot.previous_status]}`)});
        return send(res,200,{project:projectJSON(projectBy(p.id),u)});
      }
      if(action==='release'&&method==='POST'){
        const b=await jsonBody(req);check(b.confirm===true,'请确认取消本次承接。');const current=projectBy(p.id);
        check(u.role==='admin'||canWork(u,current),'只能取消本人当前承接的项目，管理员可处理进行中的项目。',403);check(writableStates.includes(current.status),'当前状态不能取消承接；交付中或结果待核对的项目须先处理交付。',409);
        check(!store.get("SELECT j.id FROM jobs j JOIN submissions s ON s.id=j.submission_id WHERE s.project_id=? AND j.status IN ('RUNNING','PENDING','UNCERTAIN') LIMIT 1",p.id),'存在交付中或结果待核对的记录，不能取消承接。',409);
        check(!store.get("SELECT id FROM delivery_batches WHERE project_id=? AND status IN ('SENDING','UNCERTAIN') LIMIT 1",p.id),'编号批次交付结果尚未明确，不能取消承接。',409);
        store.atomic(()=>completeRelease(current,u));
        return send(res,200,{pending:false,project:projectJSON(projectBy(p.id),u)});
      }
      if(action==='retry'&&method==='POST'){
        const b=await jsonBody(req);
        if(b.resumeWindow===true)requireAdmin(u);else check(canOperateWork(u,p),'只有当前承接人或管理员可以继续交付。',403);
        check(b.confirm===true,'请先确认继续正式交付。');
        check(p.status==='NEEDS_ATTENTION'&&p.assignee_id&&leaseValid(p),'当前承接或交付状态已改变，请刷新后核对。',409);
        const job=store.get(`SELECT j.*,s.run_id AS submission_run,s.created_at AS submitted_at FROM jobs j
          JOIN submissions s ON s.id=j.submission_id WHERE s.project_id=? ORDER BY s.version DESC LIMIT 1`,p.id);
        check(job&&job.submission_run===p.run_id,'项目处理窗口已变化，请核对原交付记录。',409);
        deliveryReady(p);
        let windowVerified=false;
        if(b.resumeWindow===true){
          check(job.status==='UNCERTAIN'&&job.error.startsWith('来源处理窗口未能建立。')&&!store.get('SELECT 1 FROM submission_assets WHERE submission_id=? AND remote_url IS NOT NULL',job.submission_id),'当前记录不能按未上传的来源窗口恢复。',409);
          const source=sourceBy(p.source_id),config=configOf(safeJSON(source.config_json));
          check(isWindowContract(source,config),'当前来源不支持核对交付窗口。',409);
          const authorize=async()=>{
            const live=await auth(req),current=projectBy(p.id);
            check(live?.id===u.id&&live.role==='admin','管理员的工作台授权已变化。',403);
            check(current.status==='NEEDS_ATTENTION'&&current.run_id===p.run_id&&leaseValid(current),'项目状态已变化，请刷新。',409);
            check(sourceBy(source.id).enabled,'来源已停用。',409);
          };
          const to=Date.parse(job.updated_at),from=Math.max(Date.parse(job.submitted_at),to-5000);
          windowVerified=await recoverDeliveryWindow(p,source,{from,to},authorize);
          if(!windowVerified){
            const pending=await sourceTaskForDelivery(p,source,'PENDING',authorize);
            check(pending,'来源尚未证实原窗口，也未将任务释放至待处理。请先核对来源端任务。',409);
          }
        }else check(job.status==='FAILED','仅明确失败的发送可以重试；结果不明时须先核对来源。',409);
        store.atomic(()=>{
          check(store.get('SELECT status,updated_at FROM jobs WHERE id=?',job.id)?.updated_at===job.updated_at&&projectBy(p.id).status==='NEEDS_ATTENTION','交付状态已变化，请刷新。',409);
          if(windowVerified)store.run('INSERT OR IGNORE INTO source_delivery_windows VALUES(?,?,?)',p.id,p.run_id,now());
          store.run("UPDATE jobs SET status='PENDING',error='',updated_at=?,authorized_by=?,authorized_session_hash=? WHERE id=?",now(),u.id,u.session_hash||null,job.id);
          store.run("UPDATE projects SET status='SUBMITTING',updated_at=? WHERE id=?",now(),p.id);
          audit(u,windowVerified?'核对来源窗口并继续交付':'重试交付',p);
        });
        void drain();
        return send(res,200,{ok:true,submissionId:job.submission_id});
      }
      if(action==='resolve'&&method==='POST'){
        requireAdmin(u);const b=await jsonBody(req);check(b.confirm===true,'请先在合作方核对本次提交结果。');const evidence=text(b.evidence,'核对依据',2000);check(['received','not-received'].includes(b.result),'请选择已核对的结果。');
        const job=store.get('SELECT j.*,s.user_id,s.id AS submission_id FROM jobs j JOIN submissions s ON s.id=j.submission_id WHERE s.project_id=? ORDER BY j.created_at DESC LIMIT 1',p.id);
        check(job?.status==='UNCERTAIN','仅结果不明的交付需要登记核对。',409);
        store.atomic(()=>{store.run('UPDATE jobs SET status=?,error=?,updated_at=? WHERE id=?',b.result==='received'?'SENT':'FAILED',b.result==='received'?'':'管理员已核对合作方未收到本次成果；重试前请确认处理窗口仍有效。',now(),job.id);store.run('UPDATE submissions SET status=? WHERE id=?',b.result==='received'?'SENT':'QUEUED',job.submission_id);store.run('UPDATE projects SET status=?,updated_at=?,revision=revision+1 WHERE id=?',b.result==='received'?'SUBMITTED':'NEEDS_ATTENTION',now(),p.id);store.notify(job.user_id,p.id,'交付核对已登记',b.result==='received'?'管理员已核对合作方收到本次成果。':'管理员已核对合作方未收到本次成果，请跟进重试安排。');audit(u,'登记交付核对',p,`${b.result==='received'?'已收到':'未收到'}：${evidence}`)});return send(res,200,projectDetail(projectBy(p.id),u));
      }
      if(action==='terminate'&&method==='POST'){
        check(u.role==='admin'||canWork(u,p),'无权终止该项目。',403);check(['PROCESSING','CHANGES_REQUESTED','NEEDS_ATTENTION'].includes(p.status),'当前项目不能终止。',409);const b=await jsonBody(req);check(b.confirm===true,'请确认终止本次制作。');const reason=text(b.reason,'终止说明',1000);
        check(!store.get("SELECT id FROM jobs WHERE submission_id IN (SELECT id FROM submissions WHERE project_id=?) AND status IN ('RUNNING','PENDING','UNCERTAIN')",p.id),'存在正在发送或结果待核对的交付，请先处理交付记录。',409);
        store.atomic(()=>{store.run("UPDATE projects SET status='FAILED',updated_at=?,revision=revision+1 WHERE id=?",now(),p.id);store.run("UPDATE attempts SET status='FAILED',ended_at=? WHERE id=?",now(),p.run_id);if(p.assignee_id)store.notify(p.assignee_id,p.id,'本次制作已终止',reason);audit(u,'终止本次制作',p,reason)});return send(res,200,{project:projectJSON(projectBy(p.id),u)});
      }
      throw new Problem(404,'操作不存在。');
    }
    if(method==='GET'&&pathname.startsWith('/api/assets/')){
      const aid=pathname.slice('/api/assets/'.length),a=store.get('SELECT * FROM assets WHERE id=?',aid);check(a,'作品不存在。',404);const p=projectBy(a.project_id);const currentSubmission=canWork(u,p)&&store.get('SELECT 1 FROM submission_assets sa JOIN submissions s ON s.id=sa.submission_id WHERE sa.asset_id=? AND s.project_id=? AND s.run_id=? LIMIT 1',a.id,p.id,p.run_id);check(u.role==='admin'||canWork(u,p)&&(a.user_id===u.id||currentSubmission||store.get('SELECT 1 FROM merged_members WHERE legacy_id=? AND member_id=?',a.user_id,u.id)),'无权访问该作品。',403);
      const version=url.searchParams.get('submissionId');
      const exact=version?store.get(`SELECT sa.remote_url, j.status FROM submission_assets sa JOIN submissions s ON s.id=sa.submission_id
        LEFT JOIN jobs j ON j.submission_id=s.id WHERE sa.asset_id=? AND s.id=? AND s.project_id=? AND (? OR s.user_id=? OR s.run_id=?)`,aid,version,p.id,u.role==='admin'?1:0,u.id,p.run_id):null;
      check(!version||exact,'此交付版本没有这张图片。',404);
      if(a.local_copy!=='PRESENT'||exact?.status==='SENT'&&exact.remote_url){
        const receipt=version?(exact?.status==='SENT'?exact:null):store.get(`SELECT sa.remote_url FROM submission_assets sa JOIN submissions s ON s.id=sa.submission_id
          JOIN jobs j ON j.submission_id=s.id WHERE sa.asset_id=? AND j.status='SENT' AND sa.remote_url IS NOT NULL
          AND (? OR s.run_id=?) ORDER BY s.version DESC LIMIT 1`,aid,u.role==='admin'?1:0,p.run_id);
        let address;
        try{address=new URL(receipt?.remote_url)}catch{}
        check(address?.protocol==='https:'&&!address.username&&!address.password,'来源图片地址不可用，请在原作品目录查阅。',404);
        if(url.searchParams.get('preview')==='1'&&address.origin==='https://ai-guohe-new.oss-cn-hangzhou.aliyuncs.com'&&!address.search){
          address.searchParams.set('x-oss-process','image/resize,m_lfit,w_320,h_320/format,webp');
        }
        res.writeHead(302,{'Location':address.href,'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'});
        return res.end();
      }
      res.writeHead(200,{'Content-Type':a.mime,'Content-Length':a.size,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox"});return createReadStream(path.join(assetsDir,a.storage)).on('error',()=>res.destroy()).pipe(res);
    }
    if(method==='GET'&&['/api/resources','/api/preview'].includes(pathname)){
      const p=projectBy(url.searchParams.get('projectId'));const rel=relativePath(url.searchParams.get('path')||'');const {root,target}=await safeResourceTarget(u,p,rel);
      if(pathname==='/api/preview'){const info=await fs.stat(target),mime=imageTypes.get(path.extname(target).toLowerCase());check(info.isFile()&&mime&&info.size<=maxImageBytes,'图片不可预览。',415);res.writeHead(200,{'Content-Type':mime,'Content-Length':info.size,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox"});return createReadStream(target).on('error',()=>res.destroy()).pipe(res)}
      check((await fs.stat(target)).isDirectory(),'所选路径不是目录。');const entries=[];let scanned=0,truncated=false;
      async function walk(dir,prefix,depth){if(depth>12||scanned>=2500){truncated=true;return}for(const child of await fs.readdir(dir,{withFileTypes:true})){if(child.name.startsWith('.'))continue;if(scanned>=2500){truncated=true;return}scanned++;if(child.isSymbolicLink())continue;const abs=path.join(dir,child.name),r=path.posix.join(prefix,child.name);const stat=await fs.lstat(abs);if(stat.isSymbolicLink())continue;const real=await fs.realpath(abs);if(!contained(root,real))continue;if(child.isDirectory()){if(depth===0)entries.push({type:'directory',name:child.name,path:r});await walk(real,r,depth+1)}else if(child.isFile()&&imageTypes.has(path.extname(child.name).toLowerCase())&&stat.size<=maxImageBytes){entries.push({type:'image',name:child.name,path:r,size:stat.size,modifiedAt:stat.mtime.toISOString(),mimeType:imageTypes.get(path.extname(child.name).toLowerCase()),previewUrl:`/api/preview?projectId=${encodeURIComponent(p.id)}&path=${encodeURIComponent(r)}`})}}}
      await walk(target,rel,0);entries.sort((a,b)=>a.type===b.type?a.path.localeCompare(b.path,'zh-CN',{numeric:true}):a.type==='directory'?-1:1);return send(res,200,{path:rel,entries,scanned,truncated});
    }
    if(pathname==='/api/notifications'&&method==='GET')return send(res,200,{notifications:store.all("SELECT n.* FROM notifications n LEFT JOIN projects p ON p.id=n.project_id WHERE n.user_id=? AND NOT (n.title='合作方反馈已更新' AND p.source_id IS NOT NULL) ORDER BY n.created_at DESC LIMIT 200",u.id)});
    if(pathname==='/api/notifications/read'&&method==='POST'){store.run("UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL AND NOT (title='合作方反馈已更新' AND project_id IN (SELECT id FROM projects WHERE source_id IS NOT NULL))",now(),u.id);return send(res,200,{ok:true})}
    if(pathname==='/api/admin/users'){
      requireAdmin(u);if(method==='GET')return send(res,200,{users:store.all('SELECT u.*,i.subject AS workbenchUserId FROM users u LEFT JOIN member_identities i ON i.user_id=u.id WHERE NOT EXISTS(SELECT 1 FROM merged_members WHERE legacy_id=u.id) ORDER BY u.created_at').map(row=>publicUser({...row,identitySource:row.workbenchUserId?'workbench':'local'}))});
      if(method==='POST'){check(!ssoRequired,'正式入口的成员身份由美术工作台统一管理。',403,'SSO_REQUIRED');const b=await jsonBody(req),hash=await passwordHash(b.password),uid=id(),name=username(b.username);check(['admin','member'].includes(b.role),'角色不正确。');check(!store.get('SELECT id FROM users WHERE username=?',name),'登录名已存在。',409);store.run('INSERT INTO users VALUES(?,?,?,?,?,?,?)',uid,name,text(b.name,'显示名称',60),hash,b.role,1,now());audit(u,'创建成员',null,uid);return send(res,201,{user:publicUser(store.get('SELECT * FROM users WHERE id=?',uid))})}
    }
    match=pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
    if(match&&method==='PATCH'){requireAdmin(u);const b=await jsonBody(req),target=store.get('SELECT * FROM users WHERE id=? AND NOT EXISTS(SELECT 1 FROM merged_members WHERE legacy_id=users.id)',match[1]);check(target,'成员不存在。',404);check(typeof b.active==='boolean','账号状态不正确。');check(target.id!==u.id,'不能停用当前登录账号。');check(b.active||target.role!=='admin'||store.get("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND active=1").n>1,'至少保留一位有效管理员。');store.atomic(()=>{store.run('UPDATE users SET active=? WHERE id=?',b.active?1:0,target.id);if(!b.active)store.run('DELETE FROM sessions WHERE user_id=?',target.id);audit(u,b.active?'启用成员':'停用成员',null,target.id)});return send(res,200,{ok:true})}
    if(pathname==='/api/admin/readiness'&&method==='GET'){requireAdmin(u);return send(res,200,readiness())}
    if(pathname==='/api/admin/source-read-status'&&method==='GET'){
      requireAdmin(u);
      return send(res,200,{sources:store.all('SELECT * FROM sources WHERE enabled=1').map(source=>({id:source.id,lastSync:source.last_sync,pendingRead:pendingReadInfo(source),feedbackSync:feedbackAPI.summary(source.id),readSchedule:readScheduleJSON(source.id)}))});
    }
    if(pathname==='/api/admin/overview'&&method==='GET'){
      requireAdmin(u);
      const dueBy=new Date(Date.now()+86400000).toISOString();
      const attention=store.all(`SELECT p.id,p.title,p.status,p.lease_until AS leaseUntil,p.updated_at AS updatedAt,u.name AS assignee
        FROM projects p LEFT JOIN users u ON u.id=p.assignee_id
        WHERE p.status IN ('CHANGES_REQUESTED','NEEDS_ATTENTION')
          OR (p.status='PROCESSING' AND p.lease_until IS NOT NULL AND p.lease_until<=?)
        ORDER BY CASE WHEN p.status='NEEDS_ATTENTION' THEN 0 WHEN p.lease_until<=? THEN 1 ELSE 2 END,p.updated_at DESC LIMIT 30`,dueBy,dueBy);
      const sources=store.all('SELECT * FROM sources WHERE enabled=1').flatMap(source=>{
        const pending=pendingReadInfo(source),feedback=feedbackAPI.summary(source.id);
        const entry={id:source.id,name:source.name};
        return [
          ...(pending.failed||pending.nextPage?[{...entry,kind:'pending',status:pending.failed?'failed':'partial',checkedAt:pending.checkedAt,nextPage:pending.nextPage}]:[]),
          ...(['failed','partial'].includes(feedback?.state)?[{...entry,kind:'feedback',status:feedback.state,checkedAt:feedback.checkedAt}]:[]),
        ];
      });
      return send(res,200,{
        counts:store.all('SELECT status,COUNT(*) AS count FROM projects GROUP BY status'),
        members:store.all("SELECT u.id,u.name,u.role,COUNT(p.id) AS activeProjects FROM users u LEFT JOIN projects p ON p.assignee_id=u.id AND p.status IN ('PROCESSING','CHANGES_REQUESTED','SUBMITTING','NEEDS_ATTENTION') WHERE u.active=1 GROUP BY u.id"),
        jobs:store.all(`SELECT j.id,j.status,j.error,j.updated_at AS updatedAt,s.project_id,p.title FROM jobs j
          JOIN submissions s ON s.id=j.submission_id JOIN projects p ON p.id=s.project_id
          WHERE j.status!='SENT' AND p.status!='ARCHIVED' ORDER BY j.created_at DESC LIMIT 30`),attention,sources,
      });
    }
    if(pathname==='/api/admin/sources/import-server'&&method==='POST'){
      requireAdmin(u);const b=await jsonBody(req);check(b.confirm===true,'请确认只导入平台服务端预置的连接配置。');
      check(Object.keys(b).every(k=>k==='confirm'),'不接受客户端指定文件路径。');
      const parsed=await readServerSourceConfig(projectRoot);
      const existing=store.get('SELECT * FROM sources WHERE endpoint=?',parsed.endpoint);
      if(existing){check(vault.open(existing.secret)===parsed.credential,'此地址已有不同凭证的渠道，请在原渠道中明确更新，不能重复导入。',409);return send(res,200,{source:sourceJSON(existing),existing:true})}
      const sid=id();store.run('INSERT INTO sources VALUES(?,?,?,?,?,?,?,?,?)',sid,text(parsed.name,'渠道名称',120),parsed.endpoint,vault.seal(parsed.credential),0,JSON.stringify(configOf()),'[]',null,now());
      audit(u,'导入服务端待验证渠道',null,sid);return send(res,201,{source:sourceJSON(sourceBy(sid)),existing:false});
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
      if(action==='read-schedule'&&method==='PATCH'){
        const b=await jsonBody(req);check(b&&typeof b.enabled==='boolean','定时读取状态不正确。');
        if(b.enabled)check(source.enabled&&capabilities(source).tasks&&readScheduleMinutes.includes(b.minutes),'请先启用已验证来源，并选择有效的读取间隔。',409);
        store.atomic(()=>{
          if(b.enabled)store.run(`INSERT INTO source_read_schedules VALUES(?,?,?,?,NULL)
            ON CONFLICT(source_id) DO UPDATE SET minutes=excluded.minutes,generation=excluded.generation,next_run_at=excluded.next_run_at`,source.id,b.minutes,id(),nextRead(b.minutes));
          else store.run('DELETE FROM source_read_schedules WHERE source_id=?',source.id);
          audit(u,b.enabled?'设置来源定时读取':'关闭来源定时读取',null,b.enabled?`${source.name} · 每 ${b.minutes} 分钟`:source.name);
        });
        return send(res,200,{schedule:readScheduleJSON(source.id)});
      }
      if(!action&&method==='PATCH'){
        const b=await jsonBody(req);
        if(b.config||b.credential||b.endpoint||b.name){
          check(!store.get("SELECT id FROM delivery_batches WHERE source_id=? AND status!='SENT' LIMIT 1",source.id),'渠道仍有关联作品批次，请先核对处理后再修改配置。',409);
          check(!store.get("SELECT id FROM projects WHERE source_id=? AND status IN ('CLAIM_PENDING','RELEASE_PENDING','PROCESSING','CHANGES_REQUESTED','SUBMITTING','NEEDS_ATTENTION') LIMIT 1",source.id),'渠道仍有进行中或待核对项目，请先处理后再修改连接。',409);
          const config=b.config?configOf(b.config):safeJSON(source.config_json),endpoint=b.endpoint?validateEndpoint(text(b.endpoint,'连接地址',1000)).href:source.endpoint;
          let secret=source.secret;if(b.credential){const credential=text(b.credential,'连接凭证',2000);check(!/[\r\n]/.test(credential),'凭证格式不正确。');secret=vault.seal(credential)}
          store.atomic(()=>{store.run("UPDATE sources SET name=?,endpoint=?,secret=?,config_json=?,enabled=0,tools_json='[]',last_sync=NULL WHERE id=?",b.name?text(b.name,'渠道名称',120):source.name,endpoint,secret,JSON.stringify(config),source.id);store.run('DELETE FROM source_observations WHERE source_id=?',source.id);store.run('DELETE FROM source_read_schedules WHERE source_id=?',source.id);store.run('DELETE FROM source_pending_reads WHERE source_id=?',source.id)});mcp.clear(source.id);audit(u,'更新合作渠道，重新停用待验证',null,source.id);
        }else{check(typeof b.enabled==='boolean','渠道状态不正确。');if(b.enabled)check(capabilities(source).tasks,'先检查连接与工具权限，再启用渠道。',409);store.atomic(()=>{store.run('UPDATE sources SET enabled=? WHERE id=?',b.enabled?1:0,source.id);if(!b.enabled)store.run('DELETE FROM source_read_schedules WHERE source_id=?',source.id);audit(u,b.enabled?'启用合作渠道':'停用合作渠道',null,source.id)})}
        return send(res,200,{source:sourceJSON(sourceBy(source.id))});
      }
      if(action==='test'&&method==='POST'){
        const b=await jsonBody(req);check(b.confirm===true,'请确认允许向该渠道验证连接。');
        try{const tools=await mcp.tools(source),config=safeJSON(source.config_json);check([config.listTool,config.updateTool].every(name=>tools.some(t=>t.name===name)),'合作渠道未提供所需的查询或处理工具。',409);store.run('UPDATE sources SET tools_json=? WHERE id=?',JSON.stringify(tools),source.id);observe(source.id,'test','success',{toolCount:tools.length});audit(u,'验证渠道工具',null,source.id);return send(res,200,{source:sourceJSON(sourceBy(source.id))})}
        catch(e){observe(source.id,'test','failed',{message:'最近连接检查未通过，请核对来源授权、网络与工具契约。'});throw e}
      }
      if(action==='sync'&&method==='POST'){
        check(source.enabled,'请先验证并启用合作渠道。',409);const b=await jsonBody(req);check(b.confirm===true,'请确认从该渠道读取任务。');
        const key=sourceReadKey(source),authorize=async()=>{
          const live=await auth(req),latest=sourceBy(source.id);requireAdmin(live||{});
          check(latest.enabled&&sourceReadKey(latest)===key,'来源配置已变化，停止读取。',409,'SOURCE_READ_STOPPED');
        };
        const result=await withSourceRead(source.id,()=>readPendingSource(source,{actor:u,authorize}));
        return send(res,200,{...result,source:sourceJSON(sourceBy(source.id))});
      }
      throw new Problem(404,'渠道操作不存在。');
    }
    throw new Problem(404,'接口不存在。');
  }
  async function handler(req,res){
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    try{
      const url=new URL(req.url,'http://localhost');
      if(url.pathname.startsWith('/api/')){
        const write=!['GET','HEAD'].includes(req.method);
        if(write)check(!maintenanceActive(),'接单平台正在短暂维护，请稍后再操作。',503,'PLATFORM_MAINTENANCE');
        const projectWrite = write && url.pathname.match(/^\/api\/projects\/([^/]+)\//)?.[1];
        const sourceWrite = write && url.pathname.match(/^\/api\/admin\/sources\/([^/]+)/)?.[1];
        if(projectWrite)check(!projectWrites.has(projectWrite),'该项目正在保存另一项操作，请稍后重试。',409);
        if(sourceWrite)check(!sourceWrites.has(sourceWrite),'该渠道正在处理另一项操作，请稍后重试。',409);
        if(projectWrite)projectWrites.add(projectWrite);
        if(sourceWrite)sourceWrites.add(sourceWrite);
        if(write)activeWrites++;
        try{return await api(req,res,url)}finally{
          if(projectWrite)projectWrites.delete(projectWrite);
          if(sourceWrite)sourceWrites.delete(sourceWrite);
          if(write)activeWrites--;
        }
      }
      guards(req,getPort(),guardOrigins);
      const filename=Object.hasOwn(staticFiles,url.pathname)?staticFiles[url.pathname]:null;
      if(req.method==='GET'&&filename){
        const parents=parentOrigins.length?parentOrigins.join(' '):'http://127.0.0.1:4288 http://127.0.0.1:4289 http://localhost:4288 http://localhost:4289';
        res.writeHead(200,{'Content-Type':url.pathname.endsWith('.js')?'text/javascript; charset=utf-8':url.pathname.endsWith('.css')?'text/css; charset=utf-8':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self' ${parents}`});
        if(publishedFiles)return res.end(publishedFiles.get(filename));
        return createReadStream(path.join(projectRoot,filename)).on('error',()=>res.destroy()).pipe(res);
      }
      if(url.pathname==='/favicon.ico'){res.writeHead(204);return res.end()}
      return send(res,404,{error:'页面不存在。'});
    }catch(e){if(res.headersSent)return res.destroy();const msg=e instanceof Problem?e.message:e.code==='ENOENT'?'该目录或文件不存在。':e.code==='EACCES'||e.code==='EPERM'?'没有读取这个位置的权限。':'操作暂未完成，请稍后重试或联系管理员。';send(res,e.status||500,{error:msg,code:e.code||'SERVER_ERROR'})}
  }
  migrateLegacyExternalLifecycle();
  releaseConfirmedCopies();
  const timer=setInterval(()=>{if(!closed){expire();releaseConfirmedCopies();void drain();void runSourceSchedules().catch(()=>{})}},30000);timer.unref();
  return {handler,store,vault,mcp,drain,runSourceSchedules,close(){closed=true;clearInterval(timer);store.close()}};
}
