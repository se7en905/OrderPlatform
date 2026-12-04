import https from 'node:https';
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { check, Problem, safeJSON } from './store.mjs';
import { deliveryGroups } from './delivery-groups.mjs';

function publicIP(ip) {
  if (isIP(ip)===4) {
    const [a,b]=ip.split('.').map(Number);
    return !(a===0||a===10||a===127||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127||a>=224||a===198&&(b===18||b===19));
  }
  // IPv6 只允许全球单播地址，拒绝映射 IPv4、回环、本地地址与转换前缀。
  return isIP(ip)===6&&/^[23][0-9a-f]{3}:/i.test(ip)&&!/^2001:(?:0:|db8:|10:|20:)/i.test(ip)&&!ip.includes('.');
}
export function validateEndpoint(value) {
  let u;try{u=new URL(value)}catch{throw new Problem(400,'连接地址格式不正确。')}
  check(u.protocol==='https:'&&!u.username&&!u.password&&!u.hash&&!u.search&&(!u.port||u.port==='443'),'仅接受不含账号、查询参数和片段的标准 HTTPS 地址。');
  check(!isIP(u.hostname)&&!u.hostname.endsWith('.local')&&u.hostname.includes('.'),'连接地址应使用已批准的公网域名。');
  return u;
}
export function streamedFileJSON(message,file){
  const args={...message.params.arguments};delete args.contentBase64;
  const body=JSON.stringify({...message,params:{...message.params,arguments:{...args,contentBase64:''}}});
  const prefix=body.slice(0,-4),suffix=body.slice(-4);
  async function* chunks(){
    yield prefix;
    let tail=Buffer.alloc(0);
    for await(const bytes of file.open()){
      const data=tail.length?Buffer.concat([tail,bytes]):bytes,length=data.length-data.length%3;
      if(length)yield data.subarray(0,length).toString('base64');
      tail=data.subarray(length);
    }
    if(tail.length)yield tail.toString('base64');
    yield suffix;
  }
  return {length:Buffer.byteLength(body)+Math.ceil(file.size/3)*4,chunks};
}
async function request(source, secret, message, session, file) {
  const url=validateEndpoint(source.endpoint);
  const addresses=await dns.lookup(url.hostname,{all:true,verbatim:true});
  check(addresses.length>0&&addresses.every(a=>publicIP(a.address)),'连接目标不在允许的公网范围内。',403);
  const address=addresses.find(a=>a.family===4)||addresses[0];
  const body=file?null:JSON.stringify(message);
  const archive=file?streamedFileJSON(message,file):null;
  if(!archive)check(Buffer.byteLength(body)<=72*1024*1024,'本次请求超过允许的大小。',413);
  return new Promise((resolve,reject)=>{
    const req=https.request(url,{method:'POST',headers:{'Content-Type':'application/json',...(archive?{'Content-Length':archive.length}:{}),Accept:'application/json, text/event-stream',Authorization:`Bearer ${secret}`,...(session?{'MCP-Protocol-Version':session.version,...(session.id?{'Mcp-Session-Id':session.id}:{})}:{})},lookup:(_host,options,callback)=>options.all?callback(null,[address]):callback(null,address.address,address.family)},res=>{
      if(res.statusCode>=300&&res.statusCode<400){res.resume();reject(new Problem(502,'合作渠道返回重定向，已停止连接。'));return}
      if(res.statusCode<200||res.statusCode>=300){res.resume();reject(new Problem(res.statusCode===413?413:502,res.statusCode===413?'来源拒收此大小的文件，请联系来源负责人确认大文件接收方式。':`合作渠道请求未通过（HTTP ${res.statusCode}），请核对权限或联系对方。`,res.statusCode>=500?'REMOTE_UNCERTAIN':'REMOTE_REJECTED'));if(archive&&!req.writableFinished)req.destroy();return}
      const streaming=(res.headers['content-type']||'').includes('text/event-stream');
      const decoder=new StringDecoder('utf8');let content='',length=0,done=false;
      function finish(result){
        if(done)return;
        if(archive&&!req.writableFinished){
          fail();req.destroy();return;
        }
        done=true;resolve({result,session:res.headers['mcp-session-id']});if(streaming)res.destroy();
      }
      function fail(){if(done)return;done=true;reject(new Problem(502,'合作渠道返回的内容不完整，结果需要核对。','REMOTE_UNCERTAIN'));res.destroy()}
      function consumeEvents(){let boundary;while((boundary=/\r?\n\r?\n/.exec(content))){const event=content.slice(0,boundary.index);content=content.slice(boundary.index+boundary[0].length);const data=event.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');if(!data)continue;const parsed=JSON.parse(data);if(parsed.id===message.id){finish(parsed);return}}}
      res.on('data',b=>{if(done)return;length+=b.length;if(length>4*1024*1024){req.destroy(new Problem(502,'合作渠道响应过大，结果需要核对。','REMOTE_UNCERTAIN'));return}content+=decoder.write(b);if(streaming)try{consumeEvents()}catch{fail()}});
      res.on('error',fail);res.on('aborted',fail);res.on('end',()=>{if(done)return;content+=decoder.end();try{if(streaming){consumeEvents();if(!done)fail()}else finish(content?JSON.parse(content):null)}catch{fail()}});
    });
    req.setTimeout(45000,()=>req.destroy(new Problem(504,'合作渠道响应超时，结果需要核对。','REMOTE_UNCERTAIN')));
    const fail=e=>reject(e instanceof Problem?e:new Problem(502,'合作渠道网络连接中断，结果需要核对。','REMOTE_UNCERTAIN'));
    req.on('error',fail);
    if(archive)void pipeline(Readable.from(archive.chunks()),req).catch(fail);else req.end(body);
  });
}
export class MCP {
  constructor(vault,transport=request){this.vault=vault;this.transport=transport;this.sessions=new Map();this.initializing=new Map();this.nextId=1;}
  async rpc(source,method,params,initialize=false,file){
    if(!initialize&&(this.initializing.has(source.id)||!this.sessions.has(source.id))){
      if(!this.initializing.has(source.id))this.initializing.set(source.id,this.initialize(source).finally(()=>this.initializing.delete(source.id)));
      await this.initializing.get(source.id);
    }
    const requestId=this.nextId++;
    const response=await this.transport(source,this.vault.open(source.secret),{jsonrpc:'2.0',id:requestId,method,params},this.sessions.get(source.id),file);
    check(response.result&&response.result.jsonrpc==='2.0'&&response.result.id===requestId,'合作渠道返回的响应标识不匹配，请核对请求结果。',502,'REMOTE_UNCERTAIN');
    if(response.result.error){
      const error=new Problem(502,'合作渠道未能确认操作，请核对对方工具契约。','REMOTE_REJECTED');
      error.rpcStage=method==='initialize'?'来源连接握手':method==='tools/call'?'来源工具调用':'来源协议请求';
      const code=response.result.error.code;
      if(Number.isSafeInteger(code)&&code>=-2147483648&&code<=2147483647)error.rpcCode=code;
      throw error;
    }
    return response;
  }
  async initialize(source){
    const config=JSON.parse(source.config_json);
    const response=await this.rpc(source,'initialize',{protocolVersion:config.protocolVersion||'2025-11-25',capabilities:{},clientInfo:{name:'OrderPlatform',version:'0.3.0'}},true);
    const version=response.result.result?.protocolVersion;
    check(['2025-11-25','2025-06-18','2025-03-26','2024-11-05'].includes(version),'合作渠道协议版本暂不支持。',502);
    this.sessions.set(source.id,{id:response.session||'',version});
    await this.transport(source,this.vault.open(source.secret),{jsonrpc:'2.0',method:'notifications/initialized'},this.sessions.get(source.id));
  }
  async tools(source){
    const tools=[];let cursor;const seen=new Set();
    for(let page=0;page<20;page++){
      const response=await this.rpc(source,'tools/list',cursor?{cursor}:{});const result=response.result.result;
      check(Array.isArray(result?.tools),'合作渠道没有返回工具列表。',502);
      for(const tool of result.tools){if(typeof tool.name==='string')tools.push({name:tool.name,inputSchema:tool.inputSchema||{}})}
      cursor=result.nextCursor;if(!cursor)return tools;
      check(!seen.has(cursor),'合作渠道工具分页重复，已停止。',502);seen.add(cursor);
    }
    throw new Problem(502,'合作渠道工具分页超过限制。');
  }
  async call(source,name,args,file){
    const tools=JSON.parse(source.tools_json);const tool=tools.find(t=>t.name===name);check(tool,'该工具尚未通过连接检查。',409);
    const required=tool.inputSchema?.required||[];check(required.every(k=>Object.hasOwn(args,k)),'请求字段不符合合作渠道工具要求，请先核对字段映射。',409);
    const response=await this.rpc(source,'tools/call',{name,arguments:args},false,file);const result=response.result.result;
    check(result&&!result.isError,'合作渠道拒绝了本次操作，请核对权限和字段。',502,'REMOTE_REJECTED');
    if(result.structuredContent)return result.structuredContent;
    for(const content of result.content||[]){if(content.type==='text'){try{return JSON.parse(content.text)}catch{}}}
    throw new Problem(502,'合作渠道未返回可核对的结构化结果。','REMOTE_UNCERTAIN');
  }
  readTaskPage(source,page,status){
    const config=configOf(safeJSON(source.config_json));
    const args={...config.listArgs,...status==null?{}:{status},[config.pageParam]:page,[config.pageSizeParam]:config.pageSize};
    return this.call(source,config.listTool,args);
  }
  clear(sourceId){this.sessions.delete(sourceId)}
}
export function at(object,path){return String(path||'').split('.').filter(Boolean).reduce((v,k)=>v?.[k],object)}
export function confirmed(value,status,expected={}){
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const layers=[value,...value.data&&typeof value.data==='object'&&!Array.isArray(value.data)?[value.data]:[]];
  if(layers.some(v=>v.success===false||(v.status!==undefined&&v.status!==null&&v.status!==''&&v.status!==status)))return false;
  for(const key of ['taskId','runId'])if(expected[key]&&layers.some(v=>v[key]!==undefined&&v[key]!==expected[key]))return false;
  return layers.some(v=>v.success===true||v.status===status);
}
export function capabilities(source){const tools=JSON.parse(source.tools_json||'[]'),c=JSON.parse(source.config_json);const has=name=>!!name&&tools.some(t=>t.name===name);return {tasks:has(c.listTool)&&has(c.updateTool),upload:has(c.uploadTool)}}
export function configOf(value={}){
  check(value&&typeof value==='object'&&!Array.isArray(value),'渠道字段映射格式不正确。');
  check(value.deliveryContract===undefined||['flat','mahjong-v1'].includes(value.deliveryContract),'未知的交付分类契约。');
  check(value.autoPublish===undefined||typeof value.autoPublish==='boolean','需求展示设置不正确。');
  check(value.archiveUpload===undefined||typeof value.archiveUpload==='boolean','整包接收设置不正确。');
  const config={protocolVersion:'2025-11-25',listTool:'image_set_task_list',updateTool:'image_set_task_update',uploadTool:'file_upload',itemsPath:'tasks',idPath:'id',titlePath:'title',descriptionPath:'description',feedbackPath:'feedback',ratingsPath:'imageRatings',pageParam:'page',pageSizeParam:'pageSize',pageSize:50,maxPages:20,maxUploadMiB:10,leasePath:'expiresAt',listArgs:{},requiredThemePath:'',requiredListingPath:'',minWidthPath:'',minHeightPath:'',requirementFields:[],...value};
  for(const key of ['listTool','updateTool','uploadTool','itemsPath','idPath','titlePath','descriptionPath','feedbackPath','ratingsPath','pageParam','pageSizeParam'])check(typeof config[key]==='string'&&config[key].length<=200,'渠道字段映射中存在无效字段。');
  const deliveryTools=[config.updateTool,config.uploadTool].filter(Boolean);
  check(config.listTool&&!['image_set_task_update','file_upload',...deliveryTools].includes(config.listTool),'查询工具须与交付更新、文件上传工具分开。',409,'SOURCE_TOOL_OVERLAP');
  check(Number.isInteger(config.pageSize)&&config.pageSize>0&&config.pageSize<=100&&Number.isInteger(config.maxPages)&&config.maxPages>0&&config.maxPages<=50,'渠道分页范围不正确。');
  check([10,50].includes(config.maxUploadMiB),'渠道上传上限应为 10 或 50 MiB。');
  for(const key of ['leasePath','requiredThemePath','requiredListingPath','minWidthPath','minHeightPath'])check(typeof config[key]==='string'&&config[key].length<=200,'渠道字段映射中存在无效路径。');
  check(config.listArgs&&typeof config.listArgs==='object'&&!Array.isArray(config.listArgs)&&JSON.stringify(config.listArgs).length<=4000,'渠道查询参数格式不正确。');
  check(Array.isArray(config.requirementFields)&&config.requirementFields.length<=16,'需求明细最多映射 16 项。');
  const labels=new Set();
  config.requirementFields=config.requirementFields.map(field=>{
    check(field&&typeof field==='object'&&!Array.isArray(field)&&Object.keys(field).every(k=>['label','path'].includes(k)),'需求明细仅支持 label 与 path。');
    check(typeof field.label==='string'&&field.label.trim().length>0&&field.label.length<=60&&!/[\u0000-\u001f]/.test(field.label),'需求明细名称不正确。');
    check(typeof field.path==='string'&&field.path.length<=200&&/^[\w-]+(?:\.[\w-]+)*$/.test(field.path)&&!field.path.split('.').some(p=>['__proto__','prototype','constructor'].includes(p)),'需求明细路径不正确，请显式指定普通字段。');
    check(!labels.has(field.label.trim()),'需求明细名称不能重复。');labels.add(field.label.trim());return {label:field.label.trim(),path:field.path};
  });
  if(config.mediaFields!==undefined){
    check(Array.isArray(config.mediaFields)&&config.mediaFields.length<=16,'来源图片字段最多16组。');
    config.mediaFields=config.mediaFields.map(field=>{check(field&&typeof field.label==='string'&&field.label.length>0&&field.label.length<=60&&typeof field.path==='string'&&field.path.length<=200&&/^[\w-]+(?:\.[\w-]+)*$/.test(field.path)&&!field.path.split('.').some(p=>['__proto__','prototype','constructor'].includes(p)),'来源图片字段映射不正确。');return {label:field.label,path:field.path}});
  }
  return config;
}

// 只保存管理员明确选中的业务字段，不把未知任务对象整体发给成员。
export function taskRequirements(item,config){
  const fields=[];
  for(const field of config.requirementFields){
    const value=at(item,field.path);if(value==null)continue;
    const values=Array.isArray(value)?value:[value];
    check(values.length<=50&&values.every(v=>['string','number','boolean'].includes(typeof v)&&String(v).length<=2000),'需求明细须为短文本、数字、布尔值或其列表，请核对字段路径。',502);
    fields.push({label:field.label,value:values.map(String).join('、')});
  }
  check(JSON.stringify(fields).length<=16000,'来源需求明细超过大小限制。',502);
  const groups=deliveryGroups(config);
  if(groups.length)fields.push({label:'交付分类要求',value:groups.map(g=>`${g.label}${g.required?'（必需）':'（可选）'}`).join('、')});
  const media=[];
  for(const field of config.mediaFields||[]){
    const images=at(item,field.path);if(images==null)continue;
    check(Array.isArray(images)&&images.length<=60,'来源图片字段须为最多60张图片的地址列表。',502);
    for(const value of images){let url;try{url=new URL(value)}catch{throw new Problem(502,'来源图片地址无效。')}
      check(typeof value==='string'&&value.length<=4096&&url.protocol==='https:'&&!url.username&&!url.password&&!isIP(url.hostname)&&url.hostname.includes('.')&&!url.hostname.endsWith('.local')&&(!url.port||url.port==='443'),'来源图片仅允许标准HTTPS公网域名地址。',502);media.push({label:field.label,url:url.href});}
  }
  check(media.length<=120,'来源图片数量超过限制。',502);
  return {fields,...config.mediaFields?{media}:{},known:{theme:!!config.requiredThemePath||!!groups.length,listing:!!config.requiredListingPath||!!groups.length,width:!!config.minWidthPath,height:!!config.minHeightPath}};
}

// 只接受结构化 HTTP 配置数据，不解释文本指令，也不安装 stdio 命令。
export function parseMcpConfig(raw){
  check(typeof raw==='string'&&raw.length<=16000,'配置内容过长或格式不正确。');
  let value;try{value=JSON.parse(raw)}catch{throw new Problem(400,'请只粘贴有效 JSON，不包含说明、Markdown 或执行命令。')}
  check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===1&&value.mcpServers&&typeof value.mcpServers==='object'&&!Array.isArray(value.mcpServers),'仅接受包含 mcpServers 的连接 JSON。');
  const entries=Object.entries(value.mcpServers);check(entries.length===1,'每次仅导入一个合作渠道，便于分别审核权限。');
  const [name,config]=entries[0];check(config&&config.type==='http'&&Object.keys(config).every(k=>['type','url','headers'].includes(k)),'仅接受 HTTP 连接，不接受本机服务、脚本或其他执行设置。');
  const endpoint=validateEndpoint(config.url).href,headers=config.headers;
  check(headers&&typeof headers==='object'&&!Array.isArray(headers)&&Object.keys(headers).length===1&&typeof headers.Authorization==='string','连接配置仅支持 Authorization 凭证。');
  const match=/^Bearer ([^\s]+)$/.exec(headers.Authorization);check(match&&match[1].length<=2000,'请提供有效的 Bearer 连接凭证。');
  return {name,endpoint,credential:match[1]};
}
