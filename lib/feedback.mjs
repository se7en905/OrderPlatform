import { createHash } from 'node:crypto';
import { check, id, now, safeJSON } from './store.mjs';
import { at } from './mcp.mjs';
import { readSourceTask, readSourceFeedback, sourceTaskSnapshot } from './source-task-read.mjs';

function feedbackKey(sourceId,externalId,message,ratingsJSON){
  return createHash('sha256').update(sourceId+'\0'+externalId+'\0'+message+'\0'+ratingsJSON).digest('hex');
}
export function sourceReadKey(source){
  return createHash('sha256').update(JSON.stringify([source.config_json,source.tools_json,source.endpoint,source.secret])).digest('hex');
}

// 统一保存来源反馈：未绑定项目也保留，后续项目同步后自动补上关联。
export function saveSourceFeedbackRecord({store,source,payload}){
  const project=store.get('SELECT id,title,status FROM projects WHERE source_id=? AND external_id=?',source.id,payload.externalId);
  const timestamp=now(),ratingsJSON=JSON.stringify(sourceTaskSnapshot(payload.ratings)),detailsJSON=JSON.stringify(sourceTaskSnapshot(payload.details||{}));
  const snapshotKey=createHash('sha256').update(JSON.stringify([source.id,payload.externalId,payload.title,payload.status,payload.message,ratingsJSON,detailsJSON])).digest('hex');
  const existing=store.get('SELECT * FROM source_feedback WHERE external_key=?',snapshotKey);
  if(existing)store.run(`UPDATE source_feedback SET project_id=?,last_seen_at=? WHERE id=?`,project?.id||null,timestamp,existing.id);
  else store.run(`INSERT INTO source_feedback(id,source_id,external_id,task_title,task_status,project_id,message,ratings_json,details_json,external_key,first_seen_at,last_seen_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,id(),source.id,payload.externalId,payload.title,payload.status,project?.id||null,payload.message,ratingsJSON,detailsJSON,snapshotKey,timestamp,timestamp);
  // 保留旧项目详情接口使用的记录；来源反馈总览以 source_feedback 为准。
  const historyKey=feedbackKey(source.id,payload.externalId,payload.message,ratingsJSON);
  if(project&&(payload.message||payload.ratings.length)&&!store.get('SELECT id FROM feedback WHERE external_key=?',historyKey))store.run('INSERT INTO feedback VALUES(?,?,?,?,?,?,?,?,?)',id(),project.id,null,null,'external',payload.message,ratingsJSON,historyKey,timestamp);
  return {added:!existing,linked:!!project};
}

export function createFeedbackAPI({store,readPage,send,jsonBody,auth,sourceBy,projectBy,audit,canSupplementDelivery,withSourceRead}){
  const reading=new Set();
  store.run("UPDATE source_feedback_sync SET state='partial' WHERE state='reading'");
  const syncState=(sourceId,state)=>store.run(`INSERT INTO source_feedback_sync(source_id,state,checked_at,completed_at) VALUES(?,?,?,?)
    ON CONFLICT(source_id) DO UPDATE SET state=excluded.state,checked_at=excluded.checked_at,completed_at=COALESCE(excluded.completed_at,source_feedback_sync.completed_at)`,sourceId,state,now(),state==='complete'?now():null);
  const summary=sourceId=>store.get('SELECT state,checked_at AS checkedAt,completed_at AS completedAt FROM source_feedback_sync WHERE source_id=?',sourceId)||null;
  async function readBatch(source,{actor,authorize,start}){
    const configKey=sourceReadKey(source);
    if(start)check(start.configKey===configKey,'来源配置已变化，请重新读取。',409);
    syncState(source.id,'reading');
    try{
      const result=await readSourceFeedback({source,readPage,authorize,start});
      let added=0,linked=0;
      store.atomic(()=>{
        for(const payload of result.tasks){const saved=saveSourceFeedback(source,payload);if(saved.added)added++;if(saved.linked)linked++;}
        syncState(source.id,result.next?'partial':'complete');
        store.run(`INSERT INTO source_observations(source_id,kind,outcome,detail_json,checked_at) VALUES(?,'feedback',?,?,?)
          ON CONFLICT(source_id,kind) DO UPDATE SET outcome=excluded.outcome,detail_json=excluded.detail_json,checked_at=excluded.checked_at`,source.id,result.next?'partial':'success',JSON.stringify({read:result.tasks.length,added,linked,pages:result.pages,capped:!!result.next}),now());
        // 手动或自动已读完时，都不再从定时任务旧位置继续。
        if(!result.next)store.run('UPDATE source_read_schedules SET feedback_cursor_json=NULL WHERE source_id=?',source.id);
        audit(actor,actor?'读取全部来源反馈':'定时读取全部来源信息',null,`${source.name} 读取 ${result.tasks.length} 条，新增 ${added} 条，已关联 ${linked} 条`);
      });
      return {read:result.tasks.length,added,linked,pages:result.pages,next:result.next?{...result.next,configKey}:null};
    }catch(error){
      if(!['SOURCE_READ_STOPPED','PLATFORM_CLOSED'].includes(error.code)){
        syncState(source.id,'failed');
        store.run(`INSERT INTO source_observations(source_id,kind,outcome,detail_json,checked_at) VALUES(?,'feedback','failed',?,?)
          ON CONFLICT(source_id,kind) DO UPDATE SET outcome=excluded.outcome,detail_json=excluded.detail_json,checked_at=excluded.checked_at`,source.id,JSON.stringify({message:'最近读取未完成，已保存的来源信息保留。'}),now());
      }
      else if(error.code==='SOURCE_READ_STOPPED')syncState(source.id,'partial');
      throw error;
    }
  }
  const scope=u=>u.role==='admin'?{sql:'',args:[]}: {
    sql:` AND (p.id IS NULL
      OR (p.status='OPEN' AND p.assignee_id IS NULL AND NOT EXISTS (SELECT 1 FROM attempts WHERE project_id=p.id))
      OR (p.assignee_id=? AND EXISTS (SELECT 1 FROM attempts a WHERE a.id=p.run_id
        AND (sf.first_seen_at>=a.started_at OR NOT EXISTS (SELECT 1 FROM attempts previous WHERE previous.project_id=p.id AND previous.id<>a.id)))))`,
    args:[u.id]
  };
  function ratingJSON(r,p,u){
    if(!r||typeof r!=='object'||Array.isArray(r))return {imageCode:null,rating:'',note:''};
    const url=typeof r.url==='string'?r.url:typeof r.imageUrl==='string'?r.imageUrl:'';
    const matches=url&&p?store.all(`SELECT i.code FROM batch_images i JOIN delivery_batches b ON b.id=i.batch_id WHERE b.project_id=? AND i.remote_url=?${u.role==='admin'?'':' AND b.user_id=?'}`,p,url,...u.role==='admin'?[]:[u.id]):[];
    let delivery=null;
    if(url&&p){
      // 只使用原样匹配的来源回执。普通成员只能关联当前制作窗口。
      const records=store.all(`SELECT s.id AS submissionId,s.version,s.run_id,a.id AS assetId,a.name,sa.group_key AS groupKey,
        NOT EXISTS (SELECT 1 FROM delivery_replacements r JOIN jobs next ON next.submission_id=r.submission_id
          WHERE r.original_submission_id=s.id AND r.original_asset_id=a.id AND next.status='SENT') AS current
        FROM submission_assets sa JOIN submissions s ON s.id=sa.submission_id JOIN assets a ON a.id=sa.asset_id
        JOIN jobs j ON j.submission_id=s.id JOIN projects p ON p.id=s.project_id
        WHERE s.project_id=? AND sa.remote_url=? AND j.status='SENT'${u.role==='admin'?'':' AND s.run_id=p.run_id'} LIMIT 2`,p,url);
      if(records.length===1){const {run_id,current,...record}=records[0],project=projectBy(p);delivery={...record,canReplace:!!(current&&run_id===project.run_id&&canSupplementDelivery(project,u))};}
    }
    const words=v=>typeof v==='string'?v:'';
    return {delivery,imageCode:matches.length===1?matches[0].code:null,rating:words(r.rating||r.decision).toLowerCase(),note:words(r.note||r.comment),category:words(r.category),group:words(r.group),imageUrl:url};
  }
  function saveSourceFeedback(source,payload){
    return saveSourceFeedbackRecord({store,source,payload});
  }
  function feedbackJSON(f,u,cards=false){
    const entry={id:f.id,projectId:f.project_id,projectTitle:f.title||'无来源任务',taskTitle:f.task_title,projectStatus:f.status||'',sourceId:f.source_id,sourceName:f.source_name||'来源反馈',externalTaskId:f.external_id,externalStatus:f.task_status,unbound:!f.project_id,message:f.message,firstSeenAt:f.first_seen_at,receivedAt:f.last_seen_at};
    const ratings=safeJSON(f.ratings_json,[]);
    if(!cards)return {...entry,details:safeJSON(f.details_json,{}),ratings:ratings.map(r=>ratingJSON(r,f.project_id,u))};
    const clean=ratings.map(r=>ratingJSON(r,null,u)),issues=clean.filter(r=>['dislike','rejected'].includes(r.rating));
    return {...entry,message:entry.message.slice(0,600),summary:{count:ratings.length,issues:issues.length,note:(issues.find(r=>r.note)?.note||clean.find(r=>r.note)?.note||'').slice(0,600),cover:[...issues,...clean].find(r=>/^https:\/\//i.test(r.imageUrl))?.imageUrl||''}};
  }
  function sourceFeedbackRows(u,{projectId,before,task,query,sourceId,attention,history,cards,recordId}){
    const fields=`sf.id,sf.source_id,sf.external_id,sf.task_title,sf.task_status,p.id project_id,sf.message,sf.ratings_json,${cards?'':'sf.details_json,'}sf.first_seen_at,sf.last_seen_at,p.title,p.status,s.name source_name`;
    const access=scope(u),args=[...access.args,...projectId?[projectId]:[],...task?[task]:[],...sourceId?[sourceId]:[],...query?[query,query,query,query]:[]];
    const latest=history?'':` AND NOT EXISTS (SELECT 1 FROM source_feedback newer WHERE newer.source_id=sf.source_id AND newer.external_id=sf.external_id AND (newer.last_seen_at>sf.last_seen_at OR (newer.last_seen_at=sf.last_seen_at AND newer.rowid>sf.rowid)))`;
    const search=query?` AND (instr(lower(sf.task_title),lower(?)) OR instr(lower(sf.external_id),lower(?)) OR instr(lower(coalesce(s.name,'')),lower(?)) OR instr(lower(coalesce(p.title,'')),lower(?)))`:'';
    const issues=attention?` AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(sf.ratings_json) THEN sf.ratings_json ELSE '[]' END) rating
      WHERE CASE WHEN rating.type='object' THEN lower(coalesce(nullif(json_extract(rating.value,'$.rating'),''),json_extract(rating.value,'$.decision'))) END IN ('dislike','rejected'))`:'';
    const base=`FROM source_feedback sf LEFT JOIN projects p ON p.source_id=sf.source_id AND p.external_id=sf.external_id LEFT JOIN sources s ON s.id=sf.source_id WHERE 1=1${access.sql}${projectId?' AND p.id=?':''}${task?' AND sf.external_id=?':''}${sourceId?' AND sf.source_id=?':''}${search}${issues}`;
    if(recordId)return store.get(`SELECT ${fields} ${base}${latest} AND sf.id=?`,...args,recordId);
    // 最近读取时间只用于选当前快照；列表按这份内容首次记录的时间排序，重复拉取不置顶旧内容。
    const sort='sf.first_seen_at';
    let cursor='';
    if(before){const anchor=store.get(`SELECT ${sort} AS sort_time,sf.id ${base} AND sf.id=?`,...args,before);check(anchor,'反馈分页已变化，请刷新列表。',409);cursor=` AND (${sort}<? OR (${sort}=? AND sf.id<?))`;args.push(anchor.sort_time,anchor.sort_time,anchor.id)}
    const rows=store.all(`SELECT ${fields} ${base}${latest}${cursor} ORDER BY ${sort} DESC,sf.id DESC LIMIT 51`,...args);
    return {rows,hasMore:rows.length>50};
  }
  async function handle(req,res,url,u){
    if(url.pathname==='/api/feedback'&&req.method==='GET'){
      const projectId=url.searchParams.get('projectId')||'',before=url.searchParams.get('before')||'',task=url.searchParams.get('task')||'',query=(url.searchParams.get('q')||'').trim(),sourceId=url.searchParams.get('sourceId')||'',attention=url.searchParams.get('attention')==='1',history=url.searchParams.get('history')==='1';check(projectId.length<=100&&before.length<=100&&task.length<=200&&query.length<=200&&sourceId.length<=100,'反馈筛选参数过长。');
      const cards=url.searchParams.get('view')==='cards';
      const {rows,hasMore}=sourceFeedbackRows(u,{projectId,before,task,query,sourceId,attention,history,cards});
      const projects=store.all(`SELECT p.id,p.title,p.status FROM projects p WHERE p.source_id IS NOT NULL${u.role==='admin'?'':' AND p.assignee_id=?'} ORDER BY p.updated_at DESC`,...u.role==='admin'?[]:[u.id]);
      const access=scope(u),sources=store.all(`SELECT DISTINCT s.id,s.name FROM source_feedback sf LEFT JOIN projects p ON p.source_id=sf.source_id AND p.external_id=sf.external_id JOIN sources s ON s.id=sf.source_id WHERE 1=1${access.sql} ORDER BY s.name`,...access.args);
      const sync=u.role==='admin'?store.all(`SELECT s.name,COALESCE(f.state,'unread') AS state,f.checked_at AS checkedAt,f.completed_at AS completedAt FROM sources s LEFT JOIN source_feedback_sync f ON f.source_id=s.id WHERE s.enabled=1 ORDER BY s.name`):[];
      return send(res,200,{projects,sources,sync,hasMore,nextBefore:hasMore?rows[49].id:null,feedback:rows.slice(0,50).map(f=>feedbackJSON(f,u,cards))}),true;
    }
    const snapshot=url.pathname.match(/^\/api\/feedback\/snapshots\/([a-z0-9-]{1,100})$/i);
    if(snapshot&&req.method==='GET'){
      const record=sourceFeedbackRows(u,{history:true,recordId:snapshot[1]});
      check(record,'没有可查阅的来源快照。',404);
      return send(res,200,{entry:feedbackJSON(record,u)}),true;
    }
    if(url.pathname==='/api/feedback/sync'&&req.method==='POST'){
      check(u.role==='admin','读取全部来源反馈仅向管理员开放。',403);const b=await jsonBody(req);check(b.confirm===true,'请确认读取全部来源反馈。');const key='all';check(!reading.has(key),'来源反馈正在读取，请稍候。',409);reading.add(key);
      let read=0,added=0,linked=0,pages=0,capped=false;const continuations={};
      try{
        check(b.continuations===undefined||b.continuations&&typeof b.continuations==='object'&&!Array.isArray(b.continuations),'读取位置无效。');
        check(b.sourceId===undefined||typeof b.sourceId==='string'&&b.sourceId.length>0&&b.sourceId.length<=100,'来源选择无效。');
        const sources=store.all('SELECT * FROM sources WHERE enabled=1').filter(s=>(!b.sourceId||s.id===b.sourceId)&&(!b.continuations||Object.hasOwn(b.continuations,s.id)));
        check(sources.length,'没有已启用且可读取的来源。',409);
        if(b.continuations)check(Object.keys(b.continuations).length===sources.length,'来源启用状态已变化，请重新读取。',409);
        for(const source of sources){
          const configKey=sourceReadKey(source),start=b.continuations?.[source.id];
          const authorize=async()=>{const live=await auth(req),latest=sourceBy(source.id);check(live?.role==='admin','管理员授权已变化，停止读取。',403);check(latest.enabled&&sourceReadKey(latest)===configKey,'来源配置已变化，停止读取。',409,'SOURCE_READ_STOPPED')};
          const result=await withSourceRead(source.id,()=>readBatch(source,{actor:u,authorize,start}));
          pages+=result.pages;read+=result.read;added+=result.added;linked+=result.linked;
          if(result.next){capped=true;continuations[source.id]=result.next;}
        }
        return send(res,200,{read,added,linked,pages,capped,continuations:Object.keys(continuations).length?continuations:null}),true;
      }finally{reading.delete(key)}
    }
    const match=url.pathname.match(/^\/api\/feedback\/([^/]+)\/sync$/);if(!match||req.method!=='POST')return false;
    const p=projectBy(match[1]);check(p.source_id&&(u.role==='admin'||p.assignee_id===u.id),'无权读取该项目反馈。',403);
    const b=await jsonBody(req);check(b.confirm===true,'请确认读取此项目的需求方反馈。');check(!reading.has(p.id),'此项目反馈正在读取，请稍候。',409);reading.add(p.id);
    try{return await withSourceRead(p.source_id,async()=>{
      const source=sourceBy(p.source_id);check(source.enabled,'来源已停用，暂不能读取最新反馈。',409);
      const authorize=async()=>{const live=await auth(req),current=projectBy(p.id),latest=sourceBy(source.id);check(live&&(live.role==='admin'||current.assignee_id===live.id),'项目授权已变化，停止读取。',403);check(current.run_id===p.run_id&&current.assignee_id===p.assignee_id,'项目承接归属已变化，停止读取。',409);check(latest.enabled&&latest.config_json===source.config_json&&latest.endpoint===source.endpoint,'来源配置已变化，停止读取。',409)};
      const {matched,capped,config}=await readSourceTask({source,readPage,externalId:p.external_id,status:'SUCCEEDED',authorize});
      check(matched,capped?'已达读取页数上限，尚未找到该需求，未覆盖已有反馈。':'来源成功列表尚未返回该需求，未覆盖已有反馈。',409);
      const raw=at(matched,config.feedbackPath),ratings=at(matched,config.ratingsPath)||[],message=raw==null?'':typeof raw==='string'?raw:JSON.stringify(raw),ratingsJSON=JSON.stringify(ratings);
      check(message.length<=20000&&Array.isArray(ratings)&&ratingsJSON.length<=100000,'来源反馈格式或大小不符合约定。',502);
      let added=false;store.atomic(()=>{const saved=saveSourceFeedback(source,{externalId:p.external_id,title:String(at(matched,config.titlePath)||p.title),status:String(at(matched,'status')||'SUCCEEDED'),message,ratings,details:sourceTaskSnapshot(matched)});added=saved.added;audit(u,'读取需求方反馈',p.id,added?'新增来源信息':'来源信息无变化')});
      return send(res,200,{added,empty:!message&&!ratings.length,capped}),true;
    });}finally{reading.delete(p.id)}
  }
  return {handle,readBatch,summary};
}
