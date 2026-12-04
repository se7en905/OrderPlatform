import path from 'node:path';
import {promises as fs,constants} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {check,Problem,id,now,safeJSON} from './store.mjs';

const types={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.avif':'image/avif'};
const MAX_BYTES=50*1024*1024,MAX_ENTRIES=10000,MAX_IMAGES=2500,PAGE_SIZE=24;
const contained=(root,target)=>{const rel=path.relative(root,target);return !rel||rel!=='..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel)};
function relative(value){
  check(typeof value==='string'&&value.length<=1000&&!/[\x00-\x1f]/.test(value),'共享目录路径格式不正确。');
  const s=value.replaceAll('\\','/').replace(/^\.\//,'').replace(/\/$/,'');
  check(!s.startsWith('/')&&!/^[a-z]:/i.test(s)&&s.split('/').every(p=>!p||p!=='.'&&!p.startsWith('.')),'只允许已登记共享目录内的非隐藏子路径。');return s;
}
function networkPath(s){
  const v=s.replaceAll('\\','/').replace(/\/$/,'');
  if(!v.startsWith('smb://'))return v;
  let u;try{u=new URL(v)}catch{throw new Problem(400,'共享路径格式不正确。')}
  check(!u.username&&!u.password&&!u.search&&!u.hash,'共享路径不能包含凭证或附加参数。');
  return `//${u.host}${decodeURIComponent(u.pathname)}`;
}
function readProblem(error,u,directory=false){
  if(error instanceof Problem)return error;
  const admin=u.role==='admin',keep='原预览保持不变。';
  if(['EACCES','EPERM'].includes(error.code))return new Problem(403,admin
    ?`接单服务没有共享目录或图片的读取权限。请在部署电脑核对共享盘登录状态、目录只读权限及服务账号授权；不要在平台填写共享盘密码。${keep}`
    :`共享资源暂不可访问，请联系管理员核对部署电脑的共享盘登录及读取权限。${keep}`,'SHARED_ACCESS_DENIED');
  if(['ENOENT','ENOTDIR'].includes(error.code))return new Problem(409,directory
    ?admin?`共享目录不存在或尚未挂载。请先在部署接单平台的电脑上通过系统登录共享盘，再核对目录名称；成员电脑的登录状态不会传给平台。${keep}`:`共享目录暂不可用，请联系管理员核对部署电脑的共享盘挂载及目录。${keep}`
    :`共享文件或作品目录已变化，请重新读取目录后核对。${keep}`,'SHARED_PATH_UNAVAILABLE');
  if(['ENOTCONN','ETIMEDOUT','EHOSTDOWN','EHOSTUNREACH','ENETDOWN','ENETUNREACH','ECONNRESET','ESTALE','EIO'].includes(error.code))return new Problem(503,admin
    ?`共享盘连接中断或暂未响应。请在部署电脑通过系统重新连接共享盘后重试；平台不接收或保存共享盘密码。${keep}`
    :`共享盘连接暂不可用，请稍后重试或联系管理员。${keep}`,'SHARED_CONNECTION_UNAVAILABLE');
  return new Problem(500,`共享资源读取失败，请联系管理员检查接单服务。${keep}`,'SHARED_READ_FAILED');
}
export async function createSharedResourcesAPI({store,dataDir,resourceRoot,send,jsonBody,requireAdmin,audit}){
  let roots=[{id:'default',label:'授权资源目录',path:path.resolve(resourceRoot),aliases:[]}];
  try{
    const file=await fs.readFile(path.join(dataDir,'shared-resources.json'),'utf8');check(file.length<=32768,'共享根目录配置过大。');
    const config=JSON.parse(file);check(Array.isArray(config.roots)&&config.roots.length<=12,'共享根目录配置不正确。');
    for(const r of config.roots){check(r&&/^[a-z][a-z0-9-]{0,39}$/.test(r.id)&&r.id!=='default'&&typeof r.label==='string'&&r.label.length>0&&r.label.length<=80&&typeof r.path==='string'&&path.isAbsolute(r.path)&&path.resolve(r.path)!==path.parse(r.path).root,'共享根目录配置不正确。');check(!r.aliases||Array.isArray(r.aliases)&&r.aliases.length<=8&&r.aliases.every(s=>typeof s==='string'&&s.length<=500),'共享路径别名配置不正确。');roots.push({...r,path:path.resolve(r.path),aliases:(r.aliases||[]).map(networkPath)})}
    check(new Set(roots.map(r=>r.id)).size===roots.length,'共享根目录标识重复。');
  }catch(e){if(e.code!=='ENOENT')throw new Problem(500,'共享根目录配置不可用，请部署负责人核对私有配置。')}
  let scans=0,streams=0;const reading=new Set();
  let folderListing;
  const current=()=>store.get('SELECT * FROM workspace_shared_directory WHERE id=1');
  function view(u){const c=current(),r=roots.find(r=>r.id===c?.root_id);return {configured:!!r,label:r?.label||'',relativePath:c?.relative_path||'',revision:c?.revision||'',canManage:u.role==='admin',...(u.role==='admin'?{path:r?`${r.id}:${c.relative_path}`:'',roots:roots.map(({id,label})=>({id,label}))}:{})}}
  async function rootFor(c,u){
    check(c,'尚未设置固定共享目录，请管理员先设置。',409);const r=roots.find(r=>r.id===c.root_id);check(r,'共享根目录尚未登记，请联系部署负责人。',409);
    try{const allowed=await fs.realpath(r.path),root=await fs.realpath(path.resolve(allowed,relative(c.relative_path)));
      check(contained(allowed,root)&&(await fs.stat(root)).isDirectory(),'共享目录不可用或超出授权范围。',403);return root;
    }catch(e){throw readProblem(e,u,true)}
  }
  async function targetFor(root,rel){const target=await fs.realpath(path.resolve(root,relative(rel)));check(contained(root,target),'不能读取共享目录以外的资源。',403);return target}
  function parseInput(value){
    check(typeof value==='string'&&value.trim().length>0&&value.length<=1000,'请填写已登记的共享路径。');const s=networkPath(value.trim());
    const explicit=roots.find(r=>s.startsWith(r.id+':'));if(explicit)return {root_id:explicit.id,relative_path:relative(s.slice(explicit.id.length+1))};
    const prefixes=roots.flatMap(r=>[r.path.replaceAll('\\','/'),...r.aliases].map(prefix=>({r,prefix}))).sort((a,b)=>b.prefix.length-a.prefix.length);
    for(const {r,prefix} of prefixes){
      const network=prefix.startsWith('//')||/^[a-z]:/i.test(prefix),a=network?s.toLowerCase():s,b=network?prefix.toLowerCase():prefix;
      if(a===b||a.startsWith(b+'/'))return {root_id:r.id,relative_path:relative(s.slice(prefix.length).replace(/^\//,''))};
    }
    check(!s.startsWith('/')&&!/^[a-z]:/i.test(s)&&!s.includes('://'),'该路径尚未登记为共享资源根目录。请部署负责人先登记并挂载；不会尝试读取其它磁盘。',403);
    return {root_id:'default',relative_path:relative(s==='.'?'':s)};
  }
  const image=(c,rel,stat)=>({path:rel,file:{name:path.posix.basename(rel),size:stat.size,type:types[path.extname(rel).toLowerCase()],lastModified:stat.mtimeMs},previewUrl:`/api/workspace/shared/image?revision=${encodeURIComponent(c.revision)}&file=${encodeURIComponent(rel)}&version=${encodeURIComponent(`${stat.size}:${stat.mtimeMs}`)}`});
  async function entriesAt(dir,budget){
    check(Date.now()<budget.until,'目录响应较慢，请稍后重试或选择更小的目录。',503);const result=[];const handle=await fs.opendir(dir);
    for await(const e of handle){check(++budget.count<=MAX_ENTRIES,'目录内容过多，请将固定路径缩小到具体作品目录。',413);if(!e.name.startsWith('.')&&!e.isSymbolicLink())result.push(e)}
    check(Date.now()<budget.until,'目录响应较慢，请稍后重试或选择更小的目录。',503);return result.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'));
  }
  async function collect(root,work,c,budget,coverOnly=false){
    check(work&&relative(work)===work&&!work.includes('/'),'请选择一个一级作品文件夹。');
    const output=[],queue=[{rel:work,depth:0}];
    while(queue.length){const item=queue.shift(),dir=await targetFor(root,item.rel);check((await fs.lstat(dir)).isDirectory(),'作品文件夹不存在。',404);
      const entries=await entriesAt(dir,budget);entries.sort((a,b)=>Number(path.parse(b.name).name===work)-Number(path.parse(a.name).name===work));
      const files=[];
      const readImage=async rel=>{const target=await targetFor(root,rel),stat=await fs.lstat(target);return stat.isFile()&&stat.size>0&&stat.size<=MAX_BYTES?image(c,rel,stat):null};
      for(const e of entries){const rel=`${item.rel}/${e.name}`;if(e.isDirectory()){check(item.depth<16,'作品目录层级过深，请整理后再读取。',413);queue.push({rel,depth:item.depth+1})}
        else if(e.isFile()&&types[path.extname(e.name).toLowerCase()]){if(coverOnly){const found=await readImage(rel);if(found)return [found]}else files.push(rel)}}
      // 只并发读取至多4个文件的元数据，保留逐项真实路径与越界检查，不读取原图。
      // 等待整批结束再返回错误，防止失败重试时遗留扫描继续挤占并发名额。
      for(let i=0;i<files.length;i+=4){check(Date.now()<budget.until,'目录响应较慢，请稍后重试或选择更小的目录。',503);
        const results=await Promise.allSettled(files.slice(i,i+4).map(readImage));
        for(const result of results){if(result.status==='rejected')throw result.reason;if(!result.value)continue;check(output.length<MAX_IMAGES,'单个作品超过2500张图片，请拆分文件夹。',413);output.push(result.value)}}
    }return output;
  }
  function archiveRecord(row){
    return {id:row.id,work:row.work,status:row.status,size:row.size,sourceName:row.source_name||'',
      receipt:row.remote_url,createdAt:row.created_at,sentAt:row.sent_at,failureNote:row.failure_note||''};
  }
  function ownRecord(recordId,userId){
    const row=store.get(`SELECT d.*,s.name AS source_name FROM folder_deliveries d LEFT JOIN sources s ON s.id=d.source_id
      WHERE d.id=? AND d.user_id=?`,recordId,userId);
    check(row,'交付记录不存在。',404);
    return row;
  }
  async function packageAPI(req,res,url,u){
    const base='/api/workspace/shared/packages',pathname=url.pathname;
    if(req.method==='GET'&&pathname===base){
      const packages=store.all(`SELECT d.*,s.name AS source_name FROM folder_deliveries d LEFT JOIN sources s ON s.id=d.source_id
        WHERE d.user_id=? ORDER BY d.created_at DESC LIMIT 100`,u.id).map(archiveRecord);
      send(res,200,{packages});return true;
    }
    if(req.method==='GET'&&pathname.startsWith(base+'/')){
      const row=ownRecord(pathname.slice(base.length+1),u.id);
      send(res,200,{package:archiveRecord(row),entries:safeJSON(row.manifest_json,[])});return true;
    }
    if(pathname===base||pathname.startsWith(base+'/')||pathname==='/api/workspace/shared/package-preview'){
      send(res,410,{error:'旧版 ZIP 交付入口已停用，请从交付区打开对应来源任务。'});return true;
    }
    return false;
  }
  return async function sharedAPI(req,res,url,u){
    if(!url.pathname.startsWith('/api/workspace/shared/'))return false;
    try{
      if((url.pathname==='/api/workspace/shared/package-preview'||url.pathname.startsWith('/api/workspace/shared/packages'))&&await packageAPI(req,res,url,u))return true;
      if(url.pathname==='/api/workspace/shared/config'){
        if(req.method==='GET'){send(res,200,view(u));return true}
        if(req.method==='PUT'){requireAdmin(u);const b=await jsonBody(req);check(b&&Object.keys(b).length===1&&typeof b.path==='string','只接受固定共享路径。');const c=parseInput(b.path),root=await rootFor(c,u);const handle=await fs.opendir(root);await handle.close();
          store.atomic(()=>{store.run('INSERT INTO workspace_shared_directory VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET root_id=excluded.root_id,relative_path=excluded.relative_path,revision=excluded.revision,updated_at=excluded.updated_at',c.root_id,c.relative_path,id(),now());audit(u,'设置作品共享目录',null,'更新只读资源位置，不复制图片。')});send(res,200,view(u));return true}
      }
      const c=current();check(c&&url.searchParams.get('revision')===c.revision,'共享目录已变化，请重新读取作品列表。',409);
      if(req.method==='GET'&&url.pathname==='/api/workspace/shared/package-works'){
        const page=Number(url.searchParams.get('page')||1);
        check(Number.isSafeInteger(page)&&page>0&&page<=300,'作品页码不正确。');
        if(!folderListing){
          const promise=(async()=>{
            const root=await rootFor(c,{role:'member'});
            const entries=await entriesAt(root,{count:0,until:Date.now()+8000});
            return entries.filter(entry=>entry.isDirectory()).map(entry=>entry.name);
          })();
          folderListing={revision:c.revision,promise};
        }
        const listing=folderListing;
        check(listing.revision===c.revision,'上次目录读取尚未结束，请稍后重新读取。',429);
        let names;
        try{names=await listing.promise}finally{if(folderListing===listing)folderListing=null}
        check(current()?.revision===c.revision,'共享目录已变化，请重新读取作品列表。',409);
        const works=names.slice((page-1)*PAGE_SIZE,page*PAGE_SIZE).map(name=>({name}));
        send(res,200,{works,page,total:names.length,hasMore:names.length>page*PAGE_SIZE});return true;
      }
      if(req.method==='GET'&&url.pathname==='/api/workspace/shared/image'){
        check(streams<8,'图片正在读取，请稍后重试。',429);streams++;let handle;
        try{const root=await rootFor(c,u),rel=relative(url.searchParams.get('file'));check(rel.includes('/')&&types[path.extname(rel).toLowerCase()],'资源不是支持预览的图片。',415);
          const target=await targetFor(root,rel);handle=await fs.open(target,constants.O_RDONLY|(constants.O_NOFOLLOW||0));const stat=await handle.stat(),again=await fs.lstat(await targetFor(root,rel));
          check(stat.isFile()&&stat.ino===again.ino&&stat.dev===again.dev&&stat.size>0&&stat.size<=MAX_BYTES,'图片已变化或不可读取。',409);check(url.searchParams.get('version')===`${stat.size}:${stat.mtimeMs}`,'图片已变化，请重新读取目录，避免使用旧版本。',409);
          check(current()?.revision===c.revision,'共享目录已变化，请重新读取。',409);
          res.writeHead(200,{'Content-Type':types[path.extname(rel).toLowerCase()],'Content-Length':stat.size,'Cache-Control':'no-store, max-age=0','X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin','Content-Security-Policy':"default-src 'none'; sandbox"});
          await pipeline(handle.createReadStream({autoClose:false,start:0,end:stat.size-1}),res);return true;
        }finally{await handle?.close();streams--}
      }
      if(req.method==='GET'&&['/api/workspace/shared/works','/api/workspace/shared/images'].includes(url.pathname)){
        check(scans<2&&!reading.has(u.id),'共享目录正在读取，请等待本次完成。',429);scans++;reading.add(u.id);
        try{const root=await rootFor(c,u),budget={count:0,until:Date.now()+8000};let result;
          if(url.pathname.endsWith('/works')){const page=Number(url.searchParams.get('page')||1);check(Number.isSafeInteger(page)&&page>0&&page<=300,'作品页码不正确。');const all=(await entriesAt(root,budget)).filter(e=>e.isDirectory()),dirs=all.slice((page-1)*PAGE_SIZE,page*PAGE_SIZE),works=[];
            for(const e of dirs){const cover=(await collect(root,e.name,c,budget,true))[0]||null;works.push({name:e.name,cover})}result={works,page,hasMore:all.length>page*PAGE_SIZE,total:all.length};
          }else{const work=relative(url.searchParams.get('work')),images=await collect(root,work,c,budget);result={work,images}}
          check(current()?.revision===c.revision,'共享目录已变化，请重新读取。',409);send(res,200,{...result,revision:c.revision});return true;
        }finally{scans--;reading.delete(u.id)}
      }
      send(res,404,{error:'共享资源接口不存在。'});return true;
    }catch(e){if(res.headersSent){res.destroy();return true}throw readProblem(e,u)}
  };
}
