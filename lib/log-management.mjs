import { createHash, randomBytes } from 'node:crypto';
import { check } from './store.mjs';

const MAX_ROWS=5000, TTL=120000;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keys=(value,allowed)=>check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>allowed.includes(k)),'记录管理参数不正确。');
const positive=value=>Number.isSafeInteger(value)&&value>0;
const logSQL=`SELECT 'activity' AS type,e.id,NULL AS sourceId,'' AS observationKind,e.created_at AS createdAt,e.action,e.display_name AS account,e.account_name AS accountName,e.subject,e.identity_source AS identity,e.kind,e.project_title AS projectTitle,coalesce(e.actor_id,'system') AS actorId,e.issuer,(e.kind<>'view' OR e.audit_id IS NOT NULL OR e.latest_view=1) AS isCurrent,coalesce(a.detail,'') AS detail FROM activity_events e LEFT JOIN audit a ON a.id=e.audit_id
 UNION ALL SELECT 'audit',a.id,NULL,'',a.created_at,a.action,coalesce(u.name,'系统'),coalesce(i.account_name,u.username,''),coalesce(i.subject,u.username,''),CASE WHEN i.subject IS NOT NULL THEN 'workbench' WHEN u.id IS NOT NULL THEN 'local' ELSE 'system' END,CASE WHEN a.action IN ('登录','工作台身份进入') THEN 'access' ELSE 'operation' END,coalesce(p.title,''),coalesce(a.actor_id,'system'),coalesce(i.issuer,''),1,a.detail FROM audit a LEFT JOIN users u ON u.id=a.actor_id LEFT JOIN member_identities i ON i.user_id=u.id LEFT JOIN projects p ON p.id=a.project_id WHERE NOT EXISTS(SELECT 1 FROM activity_events e WHERE e.audit_id=a.id)`;
const observationSQL=`SELECT 'observation' AS type,NULL AS id,o.source_id AS sourceId,o.kind AS observationKind,o.checked_at AS createdAt,CASE WHEN o.kind='sync' THEN '读取摘要' ELSE '检查摘要' END AS action,s.name AS account,'' AS accountName,'' AS subject,'system' AS identity,'operation' AS kind,'' AS projectTitle,'system' AS actorId,'' AS issuer,o.outcome FROM source_observations o JOIN sources s ON s.id=o.source_id`;

function filters(raw={}) {
  keys(raw,['scope','q','actorId','identity','kind','from','to']);
  const f={scope:raw.scope??'logs',q:raw.q??'',actorId:raw.actorId===undefined?'all':raw.actorId,identity:raw.identity??'all',kind:raw.kind??'all',from:raw.from??'',to:raw.to??''};
  check(typeof f.actorId==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(f.actorId),'操作账号标识不正确。');
  check(['logs','observations'].includes(f.scope)&&['all','workbench','local','system'].includes(f.identity)&&['all','access','view','operation'].includes(f.kind),'记录筛选条件不正确。');
  check(typeof f.q==='string'&&f.q.length<=100,'记录关键词过长。');
  for(const time of [f.from,f.to])check(typeof time==='string'&&(!time||time.length<=30&&Number.isFinite(Date.parse(time))&&new Date(time).toISOString()===time),'记录时间格式不正确。');
  check(!f.from||!f.to||f.from<=f.to,'开始时间不能晚于结束时间。');
  check(f.scope!=='observations'||f.actorId==='all'&&f.identity==='all'&&f.kind==='all','来源摘要不支持账号类型筛选。');return f;
}
function query(f,includeHistory=false) {
  const clauses=[],args=[];
  if(f.scope==='logs'&&!includeHistory)clauses.push('isCurrent=1');
  if(f.actorId!=='all'){clauses.push('actorId=?');args.push(f.actorId)}
  if(f.q){clauses.push('(instr(account,?)>0 OR instr(accountName,?)>0 OR instr(subject,?)>0 OR instr(action,?)>0 OR instr(projectTitle,?)>0)');args.push(f.q,f.q,f.q,f.q,f.q)}
  if(f.identity!=='all'){clauses.push('identity=?');args.push(f.identity)}
  if(f.kind!=='all'){clauses.push('kind=?');args.push(f.kind)}
  if(f.from){clauses.push('createdAt>=?');args.push(f.from)}
  if(f.to){clauses.push('createdAt<=?');args.push(f.to)}
  return {sql:`SELECT * FROM (${f.scope==='logs'?logSQL:observationSQL}) ${clauses.length?'WHERE '+clauses.join(' AND '):''}`,args};
}
function reference(row) {return row.type==='observation'?{type:row.type,sourceId:row.sourceId,kind:row.observationKind}:{type:row.type,id:row.id}}
function refKey(ref) {return JSON.stringify(ref)}
function validateRef(ref,scope) {
  keys(ref,ref?.type==='observation'?['type','sourceId','kind']:['type','id']);
  if(scope==='observations'){
    check(ref.type==='observation'&&typeof ref.sourceId==='string'&&ref.sourceId.length>0&&ref.sourceId.length<=100&&['test','sync'].includes(ref.kind),'来源摘要标识不正确。');
    return {type:ref.type,sourceId:ref.sourceId,kind:ref.kind};
  }
  check(['activity','audit'].includes(ref.type)&&positive(ref.id),'日志标识不正确。');return {type:ref.type,id:ref.id};
}

// 只允许以下三张表；请求不能指定表名、SQL 或任何业务表。
export function createLogManagementAPI({store,requireAdmin,jsonBody,send,auth,clock=()=>Date.now()}) {
  const plans=new Map();
  function prune(){for(const [key,p] of plans)if(p.expires<=clock())plans.delete(key)}
  function rawRow(ref){
    if(ref.type==='activity')return store.get('SELECT * FROM activity_events WHERE id=?',ref.id);
    if(ref.type==='audit')return store.get('SELECT * FROM audit WHERE id=?',ref.id);
    return store.get('SELECT * FROM source_observations WHERE source_id=? AND kind=?',ref.sourceId,ref.kind);
  }
  function snapshot(rows){
    const refs=new Map(),add=ref=>refs.set(refKey(ref),ref);
    for(const row of rows){
      const ref=reference(row);add(ref);
      const auditId=ref.type==='activity'?rawRow(ref)?.audit_id:ref.type==='audit'?ref.id:null;
      if(auditId){
        add({type:'audit',id:auditId});
        for(const r of store.all('SELECT id FROM activity_events WHERE audit_id=?',auditId))add({type:'activity',id:r.id});
      }
    }
    check(refs.size<=MAX_ROWS,'本次关联记录超过 5000 条，请缩小时间或筛选范围。',413);
    return [...refs.values()].map(ref=>{const row=rawRow(ref);check(row,'记录已变化，请重新预览。',409);return {ref,hash:digest(row)}});
  }
  return async(req,res,url,u)=>{
    if(!url.pathname.startsWith('/api/admin/records'))return false;
    requireAdmin(u);prune();
    if(req.method==='GET'&&url.pathname==='/api/admin/records/accounts'){
      const accounts=store.all(`SELECT u.id,u.name,coalesce(i.account_name,u.username,'') AS accountName,coalesce(i.subject,u.username,'') AS subject,coalesce(i.issuer,'') AS issuer,CASE WHEN i.subject IS NOT NULL THEN 'workbench' ELSE 'local' END AS identity FROM users u LEFT JOIN member_identities i ON i.user_id=u.id WHERE EXISTS(SELECT 1 FROM activity_events e WHERE e.actor_id=u.id) OR EXISTS(SELECT 1 FROM audit a WHERE a.actor_id=u.id) ORDER BY u.name,u.id`);
      if(store.get('SELECT 1 FROM activity_events WHERE actor_id IS NULL LIMIT 1')||store.get('SELECT 1 FROM audit WHERE actor_id IS NULL LIMIT 1'))accounts.push({id:'system',name:'系统',accountName:'',subject:'',issuer:'',identity:'system'});
      send(res,200,{accounts});return true;
    }
    if(req.method==='GET'&&url.pathname==='/api/admin/records'){
      const params=Object.fromEntries(url.searchParams),page=Number(params.page??1);delete params.page;
      check(positive(page)&&page<=1000,'分页位置不正确。');const f=filters(params),q=query(f);
      const rows=store.all(`${q.sql} ORDER BY createdAt DESC,type,id DESC,sourceId,observationKind LIMIT 51 OFFSET ?`,...q.args,(page-1)*50);
      const raw=query(f,true),hiddenViews=f.scope==='logs'?store.get(`SELECT count(*) AS n FROM (${raw.sql}) WHERE isCurrent=0`,...raw.args).n:0;
      send(res,200,{records:rows.slice(0,50).map(({isCurrent,...r})=>({...r,ref:reference(r)})),hiddenViews,hasMore:rows.length>50,page});return true;
    }
    if(req.method==='POST'&&url.pathname==='/api/admin/records/preview'){
      const b=await jsonBody(req);keys(b,['filter','selection']);const f=filters(b.filter),q=query(f,true);let rows;
      if(b.selection!==undefined){
        check(Array.isArray(b.selection)&&b.selection.length>0&&b.selection.length<=100,'请选择 1 至 100 条记录。');
        const refs=b.selection.map(r=>validateRef(r,f.scope));check(new Set(refs.map(refKey)).size===refs.length,'不能重复选择记录。');
        rows=refs.map(ref=>{
          const clause=ref.type==='observation'?'type=? AND sourceId=? AND observationKind=?':'type=? AND id=?';
          const args=ref.type==='observation'?[ref.type,ref.sourceId,ref.kind]:[ref.type,ref.id];
          const row=store.get(`SELECT * FROM (${q.sql}) WHERE ${clause}`,...q.args,...args);
          check(row,'所选记录已变化或不在当前筛选范围内，请刷新后重新选择。',409);return row;
        });
      }else{
        rows=store.all(`${q.sql} LIMIT ?`,...q.args,MAX_ROWS+1);
        check(rows.length<=MAX_ROWS,'本次记录超过 5000 条，请缩小时间或筛选范围。',413);
      }
      check(rows.length,'当前范围没有可删除的记录。',409);
      const snapshots=snapshot(rows),counts={activity:0,audit:0,observations:0};
      for(const r of snapshots)counts[r.ref.type==='observation'?'observations':r.ref.type]++;
      const live=await auth(req);check(live&&live.session_hash===u.session_hash,'登录状态已变化，请重新预览。',401);requireAdmin(live);
      // 每个会话仅保留一个待确认快照；不写入数据库或日志明细。
      for(const [key,p] of plans)if(p.session===u.session_hash)plans.delete(key);
      check(plans.size<40,'待确认操作过多，请稍后重试。',429);
      const confirmationToken=randomBytes(32).toString('base64url'),expires=clock()+TTL,total=snapshots.length;
      plans.set(digest(confirmationToken),{session:u.session_hash,user:u.id,expires,snapshots,counts});
      const actor=f.actorId==='all'?null:store.get('SELECT u.name,coalesce(i.account_name,u.username) AS accountName FROM users u LEFT JOIN member_identities i ON i.user_id=u.id WHERE u.id=?',f.actorId);
      const actorLabel=f.actorId==='all'?'全部账号':f.actorId==='system'?'系统':actor?`${actor.name}（${actor.accountName}）`:'所选账号';
      send(res,200,{confirmationToken,expiresAt:new Date(expires).toISOString(),counts,total,selected:rows.length,hiddenViews:rows.filter(r=>r.isCurrent===0).length,filter:f,actorLabel,mode:b.selection?'selected':'filter',samples:rows.slice(0,5).map(({createdAt,action,account,projectTitle})=>({createdAt,action,account,projectTitle})),legacyUnlinked:rows.filter(r=>r.type==='audit').length});return true;
    }
    if(req.method==='POST'&&url.pathname==='/api/admin/records/delete'){
      const b=await jsonBody(req);keys(b,['confirmationToken','confirm']);
      check(typeof b.confirmationToken==='string'&&/^[\w-]{43}$/.test(b.confirmationToken),'删除确认无效，请重新预览。');
      const key=digest(b.confirmationToken),plan=plans.get(key);
      check(plan&&plan.expires>clock(),'删除确认已失效，请重新预览。',409);
      check(plan.session===u.session_hash&&plan.user===u.id,'删除确认不属于当前会话。',403);
      check(b.confirm===true,'请在删除预览中确认删除。');
      // 在真正删除前重新核验工作台权限；从这里到事务结束没有异步间隙。
      const live=await auth(req);check(live&&live.session_hash===plan.session,'登录状态已失效。',401);requireAdmin(live);
      check(plans.get(key)===plan&&plan.expires>clock(),'删除确认已失效，请重新预览。',409);plans.delete(key);
      store.atomic(()=>{
        for(const row of plan.snapshots)check(digest(rawRow(row.ref)||null)===row.hash,'记录在预览后发生变化，未删除任何记录，请重新预览。',409);
        const expectedActivities=new Set(plan.snapshots.filter(r=>r.ref.type==='activity').map(r=>r.ref.id));
        for(const {ref} of plan.snapshots.filter(r=>r.ref.type==='audit'))check(store.all('SELECT id FROM activity_events WHERE audit_id=?',ref.id).every(r=>expectedActivities.has(r.id)),'关联日志在预览后发生变化，未删除任何记录，请重新预览。',409);
        // 先删除访问副本，再删除其原始操作日志；不触及业务表或历史备份。
        for(const type of ['activity','audit','observation'])for(const {ref} of plan.snapshots.filter(r=>r.ref.type===type)){
          if(type==='activity')store.run('DELETE FROM activity_events WHERE id=?',ref.id);
          else if(type==='audit')store.run('DELETE FROM audit WHERE id=?',ref.id);
          else store.run('DELETE FROM source_observations WHERE source_id=? AND kind=?',ref.sourceId,ref.kind);
        }
        store.audit(live,'清理平台记录',null,`访问及操作记录 ${plan.counts.activity} 条；原始操作日志 ${plan.counts.audit} 条；来源摘要 ${plan.counts.observations} 条。`);
      });
      send(res,200,{ok:true,deleted:plan.counts,total:plan.snapshots.length});return true;
    }
    send(res,404,{error:'记录管理接口不存在。'});return true;
  };
}
