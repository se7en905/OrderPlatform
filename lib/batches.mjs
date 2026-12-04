import { createHash } from 'node:crypto';
import { check, safeJSON } from './store.mjs';
import { configOf, capabilities } from './mcp.mjs';
import { deliveryGroups } from './delivery-groups.mjs';

// 旧编号批次只保留历史查询，所有发送统一走项目交付。
export function createBatchAPI({store,send,projectBy}) {
  const config=source=>configOf(safeJSON(source.config_json));
  const filesFor=batch=>store.all('SELECT * FROM batch_images WHERE batch_id=? ORDER BY position',batch.id);
  const selectable=file=>['PENDING','FAILED','UPLOADED'].includes(file.status);
  function groupedFilename(batch,file,{codeFirst=false}={}){
    const extension={ 'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif','image/avif':'avif' }[file.mime];
    const stem=file.name.replace(/\.[^.]+$/,'');
    const directories=file.relative_path.includes('/')?file.relative_path.split('/').slice(0,-1):[batch.title,file.group_key||file.category];
    const clean=value=>value.replace(/[^\p{L}\p{N}._ -]/gu,'_').replace(/^\.+|\.+$/g,'')||'_';
    const prefix=[...codeFirst?[file.code]:[],...directories,stem].map(clean).join('__');
    const suffix=codeFirst?`.${extension}`:`__${file.code}.${extension}`;
    if(Buffer.byteLength(prefix+suffix)<=200)return prefix+suffix;
    const hash=createHash('sha256').update(file.relative_path||prefix).digest('hex').slice(0,10);
    const limit=200-Buffer.byteLength(`__${hash}${suffix}`);
    let short='',length=0;
    for(const char of prefix){length+=Buffer.byteLength(char);if(length>limit)break;short+=char}
    return `${short}__${hash}${suffix}`;
  }
  function standaloneMatch(batch,file){
    return store.get(`SELECT i.*,b.title AS batch_title FROM batch_images i JOIN delivery_batches b ON b.id=i.batch_id
        WHERE b.id<>? AND b.user_id=? AND b.source_id=? AND b.delivery_mode='standalone' AND i.sha256=?
        AND i.status IN ('UPLOADING','UNCERTAIN','DELIVERED')
        ORDER BY (i.status='DELIVERED') DESC,b.created_at DESC LIMIT 1`,batch.id,batch.user_id,batch.source_id,file.sha256);
  }
  function feedbackFor(batch,files){
    if(!batch.project_id)return [];
    const project=projectBy(batch.project_id);if(project.assignee_id!==batch.user_id||project.run_id!==batch.run_id)return [];
    return store.all('SELECT message,ratings_json,created_at FROM feedback WHERE project_id=? ORDER BY created_at DESC LIMIT 100',batch.project_id).map(f=>({...f,ratings_json:undefined,ratings:safeJSON(f.ratings_json,[]).map(r=>{const url=r.url||r.imageUrl;const found=typeof url==='string'?files.find(file=>file.remote_url===url):null;return {...r,imageCode:found?.code||null}})}));
  }
  function view(batch){
    const files=filesFor(batch);
    return {id:batch.id,title:batch.title,sourceId:batch.source_id,status:batch.status,projectId:batch.project_id,deliveryMode:batch.delivery_mode,createdAt:batch.created_at,files:files.map(file=>{
      const match=!batch.project_id&&selectable(file)?standaloneMatch(batch,file):null;
      const previouslyUploaded=match?.status==='DELIVERED';
      return {id:file.id,code:file.code,name:file.name,size:file.size,mime:file.mime,sha256:file.sha256,category:file.category,groupKey:file.group_key,
        relativePath:file.relative_path,standaloneName:groupedFilename(batch,file),status:file.status,
        remoteUrl:['UPLOADED','DELIVERED'].includes(file.status)?file.remote_url:null,
        standaloneMatch:match?{code:match.code,status:match.status,relativePath:match.relative_path||match.name,
          standaloneName:groupedFilename({title:match.batch_title},match),remoteUrl:previouslyUploaded?match.remote_url:null}:null};
    }),feedback:feedbackFor(batch,files)};
  }
  return async function handle(req,res,url,u){
    const pathname=url.pathname,method=req.method;
    if(pathname==='/api/workspace/sources'&&method==='GET'){return send(res,200,{sources:store.all('SELECT * FROM sources WHERE enabled=1').filter(s=>capabilities(s).upload).map(s=>({id:s.id,name:s.name,maxUploadMiB:config(s).maxUploadMiB,groups:deliveryGroups(config(s))}))}),true}
    if(pathname==='/api/batches'&&method==='GET'){return send(res,200,{batches:store.all('SELECT b.id,b.title,b.status,b.source_id AS sourceId,b.project_id AS projectId,b.delivery_mode AS deliveryMode,b.created_at AS createdAt,(SELECT count(*) FROM batch_images i WHERE i.batch_id=b.id) AS fileCount FROM delivery_batches b WHERE b.user_id=? ORDER BY b.created_at DESC LIMIT 100',u.id)}),true}
    const match=pathname.match(/^\/api\/batches\/([^/]+)$/);
    if(method!=='GET'||!match)return false;
    const batch=store.get('SELECT * FROM delivery_batches WHERE id=?',match[1]);
    check(batch&&(batch.user_id===u.id||u.role==='admin'),'无权访问该作品批次。',403);
    send(res,200,{batch:view(batch)});return true;
  };
}
