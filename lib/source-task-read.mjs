import { check, safeJSON } from './store.mjs';
import { at, configOf } from './mcp.mjs';

function snapshotValue(value,depth=0){
  check(depth<=64,'来源信息层级超过读取限制，本轮未保存，请核对来源内容。',502);
  if(value===null||typeof value==='number'||typeof value==='boolean')return value;
  if(typeof value==='string')return value.replace(/Bearer\s+[^\s"<>]+|\bmcp_[a-z0-9]{24,}/gi,'[凭证已隐藏]');
  if(Array.isArray(value))return value.map(item=>snapshotValue(item,depth+1));
  if(typeof value==='object'){
    const result=Object.create(null);
    for(const [key,item] of Object.entries(value)){
      if(/token|secret|password|authorization|cookie|credential|base64|api.?key|private.?key/i.test(key)){result[key]='[敏感字段已隐藏]';continue}
      result[key]=snapshotValue(item,depth+1);
    }
    return result;
  }
  return String(value);
}

export function sourceTaskSnapshot(item){
  const value=snapshotValue(item);
  check(Buffer.byteLength(JSON.stringify(value))<=4*1024*1024,'来源单条信息超过4MiB，本轮未保存；不会截断内容。',502);
  return value;
}

// 只读核对：只查询已核验列表工具，不调用更新/上传，不保存未知任务对象。
export async function readSourceTask({source,readPage,externalId,status,authorize}){
  const config=configOf(safeJSON(source.config_json));
  const schema=safeJSON(source.tools_json,[]).find(t=>t.name===config.listTool)?.inputSchema;
  check(schema?.properties?.status?.enum?.includes(status),'来源尚未核验该状态的查询能力，请管理员检查来源工具契约。',409);
  let matched=null,capped=false;
  for(let page=1;page<=config.maxPages;page++){
    await authorize();
    const result=await readPage(source,page,status);
    const items=at(result,config.itemsPath);check(Array.isArray(items),'来源列表格式不符合已配置契约，本次不更新记录。',502);
    for(const item of items){
      if(at(item,config.idPath)!==externalId)continue;
      check(!matched,'来源重复返回同一需求，本次不更新记录。',502);matched=item;
    }
    if(items.length<config.pageSize)break;
    if(page===config.maxPages)capped=true;
  }
  await authorize();
  return {matched,capped,config};
}

// 只读汇总来源当前能返回的所有任务反馈。不会调用更新、上传或删除工具。
export async function readSourceFeedback({source,readPage,authorize,start}){
  const config=configOf(safeJSON(source.config_json));
  const schema=safeJSON(source.tools_json,[]).find(t=>t.name===config.listTool)?.inputSchema;
  check(schema,'来源列表工具尚未核验，请管理员检查连接。',409);
  const statuses=schema.properties?.status?.enum||[null];
  check(Array.isArray(statuses)&&statuses.length>0&&statuses.length<=50&&statuses.every(s=>s===null||typeof s==='string'),'来源状态查询契约不正确。',409);
  const first=start?.statusIndex??0,firstPage=start?.page??1;
  check(Number.isInteger(first)&&first>=0&&first<statuses.length&&Number.isInteger(firstPage)&&firstPage>=1&&firstPage<=100000,'来源分页位置无效。');
  const tasks=[],seen=new Set();let pages=0,bytes=0,next=null;
  for(let statusIndex=first;statusIndex<statuses.length;statusIndex++){
    const status=statuses[statusIndex];
    for(let page=statusIndex===first?firstPage:1;;page++){
      if(pages>=config.maxPages||bytes>=16*1024*1024){next={statusIndex,page};break}
      await authorize();
      const result=await readPage(source,page,status);
      const items=at(result,config.itemsPath);check(Array.isArray(items),'来源列表格式不符合已配置契约，本次不更新反馈记录。',502);
      pages++;
      for(const item of items){
        const externalId=at(item,config.idPath);
        check(typeof externalId==='string'&&externalId.length>0&&externalId.length<=200,'来源反馈任务编号必须是原样字符串，请核对来源字段。',502);
        const duplicateKey=JSON.stringify([status,externalId]);check(!seen.has(duplicateKey),'来源分页重复返回同一任务，本轮未保存，请核对来源分页。',502);seen.add(duplicateKey);
        const details=sourceTaskSnapshot(item),raw=at(details,config.feedbackPath),ratings=at(details,config.ratingsPath)??[];
        const message=raw==null?'':typeof raw==='string'?raw:JSON.stringify(raw);
        check(message.length<=20000&&Array.isArray(ratings)&&JSON.stringify(ratings).length<=100000,'来源反馈格式或大小不符合约定。',502);
        bytes+=Buffer.byteLength(JSON.stringify(details));
        // 来源返回的每条任务都保留；没有反馈的任务也不能被静默过滤。
        tasks.push({externalId,title:String(at(details,config.titlePath)||'未命名来源任务'),status:String(at(details,'status')||status||''),message,ratings,details});
      }
      const total=typeof result.total==='number'||typeof result.total==='string'&&/^\d+$/.test(result.total)?Number(result.total):null;
      check(items.length||result.hasMore!==true,'来源返回空页却报告还有后续内容，请核对分页。',502);
      if(result.hasMore===true)continue;
      if(!items.length||items.length<config.pageSize&&!(Number.isSafeInteger(total)&&total>page*config.pageSize))break;
    }
    if(next)break;
  }
  await authorize();
  return {tasks,pages,capped:!!next,next,config};
}
