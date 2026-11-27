import https from 'node:https';
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { check, Problem } from './store.mjs';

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
async function request(source, secret, message, session) {
  const url=validateEndpoint(source.endpoint);
  const addresses=await dns.lookup(url.hostname,{all:true,verbatim:true});
  check(addresses.length>0&&addresses.every(a=>publicIP(a.address)),'连接目标不在允许的公网范围内。',403);
  const address=addresses.find(a=>a.family===4)||addresses[0];
  const body=JSON.stringify(message);
  check(Buffer.byteLength(body)<=72*1024*1024,'本次请求超过允许的大小。',413);
  return new Promise((resolve,reject)=>{
    const req=https.request(url,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:`Bearer ${secret}`,...(session?{'MCP-Protocol-Version':session.version,...(session.id?{'Mcp-Session-Id':session.id}:{})}:{})},lookup:(_host,options,callback)=>options.all?callback(null,[address]):callback(null,address.address,address.family)},res=>{
      if(res.statusCode>=300&&res.statusCode<400){res.resume();reject(new Problem(502,'合作渠道返回重定向，已停止连接。'));return}
      if(res.statusCode<200||res.statusCode>=300){res.resume();reject(new Problem(502,`合作渠道请求未通过（HTTP ${res.statusCode}），请核对权限或联系对方。`,res.statusCode>=500?'REMOTE_UNCERTAIN':'REMOTE_REJECTED'));return}
      const streaming=(res.headers['content-type']||'').includes('text/event-stream');
      const decoder=new StringDecoder('utf8');let content='',length=0,done=false;
      function finish(result){if(done)return;done=true;resolve({result,session:res.headers['mcp-session-id']});if(streaming)res.destroy()}
      function fail(){if(done)return;done=true;reject(new Problem(502,'合作渠道返回的内容不完整，结果需要核对。','REMOTE_UNCERTAIN'));res.destroy()}
      function consumeEvents(){let boundary;while((boundary=/\r?\n\r?\n/.exec(content))){const event=content.slice(0,boundary.index);content=content.slice(boundary.index+boundary[0].length);const data=event.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');if(!data)continue;const parsed=JSON.parse(data);if(parsed.id===message.id){finish(parsed);return}}}
      res.on('data',b=>{if(done)return;length+=b.length;if(length>4*1024*1024){req.destroy(new Problem(502,'合作渠道响应过大，结果需要核对。','REMOTE_UNCERTAIN'));return}content+=decoder.write(b);if(streaming)try{consumeEvents()}catch{fail()}});
      res.on('error',fail);res.on('aborted',fail);res.on('end',()=>{if(done)return;content+=decoder.end();try{if(streaming){consumeEvents();if(!done)fail()}else finish(content?JSON.parse(content):null)}catch{fail()}});
    });
    req.setTimeout(45000,()=>req.destroy(new Problem(504,'合作渠道响应超时，结果需要核对。','REMOTE_UNCERTAIN')));
    req.on('error',e=>reject(e instanceof Problem?e:new Problem(502,'合作渠道网络连接中断，结果需要核对。','REMOTE_UNCERTAIN')));req.end(body);
  });
}
export class MCP {
  constructor(vault,transport=request){this.vault=vault;this.transport=transport;this.sessions=new Map();this.initializing=new Map();this.nextId=1;}
  async rpc(source,method,params,initialize=false){
    if(!initialize&&(this.initializing.has(source.id)||!this.sessions.has(source.id))){
      if(!this.initializing.has(source.id))this.initializing.set(source.id,this.initialize(source).finally(()=>this.initializing.delete(source.id)));
      await this.initializing.get(source.id);
    }
    const requestId=this.nextId++;
    const response=await this.transport(source,this.vault.open(source.secret),{jsonrpc:'2.0',id:requestId,method,params},this.sessions.get(source.id));
    check(response.result&&response.result.jsonrpc==='2.0'&&response.result.id===requestId,'合作渠道返回的响应标识不匹配，请核对请求结果。',502,'REMOTE_UNCERTAIN');
    check(!response.result.error,'合作渠道未能确认操作，请核对对方工具契约。',502,'REMOTE_REJECTED');return response;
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
  async call(source,name,args){
    const tools=JSON.parse(source.tools_json);const tool=tools.find(t=>t.name===name);check(tool,'该工具尚未通过连接检查。',409);
    const required=tool.inputSchema?.required||[];check(required.every(k=>Object.hasOwn(args,k)),'请求字段不符合合作渠道工具要求，请先核对字段映射。',409);
    const response=await this.rpc(source,'tools/call',{name,arguments:args});const result=response.result.result;
    check(result&&!result.isError,'合作渠道拒绝了本次操作，请核对权限和字段。',502,'REMOTE_REJECTED');
    if(result.structuredContent)return result.structuredContent;
    for(const content of result.content||[]){if(content.type==='text'){try{return JSON.parse(content.text)}catch{}}}
    throw new Problem(502,'合作渠道未返回可核对的结构化结果。','REMOTE_UNCERTAIN');
  }
  clear(sourceId){this.sessions.delete(sourceId)}
}
export function at(object,path){return String(path||'').split('.').filter(Boolean).reduce((v,k)=>v?.[k],object)}
export function confirmed(value,status){const v=value?.data&&typeof value.data==='object'?value.data:value;return !!v&&v.success!==false&&(!v.status||v.status===status)&&(v.success===true||v.status===status)}
export function capabilities(source){const tools=JSON.parse(source.tools_json||'[]'),c=JSON.parse(source.config_json);const has=name=>!!name&&tools.some(t=>t.name===name);return {tasks:has(c.listTool)&&has(c.updateTool),upload:has(c.uploadTool)}}
export function configOf(value={}){
  check(value&&typeof value==='object'&&!Array.isArray(value),'渠道字段映射格式不正确。');
  const config={protocolVersion:'2025-11-25',listTool:'image_set_task_list',updateTool:'image_set_task_update',uploadTool:'file_upload',itemsPath:'tasks',idPath:'id',titlePath:'title',descriptionPath:'description',feedbackPath:'feedback',ratingsPath:'imageRatings',pageParam:'page',pageSizeParam:'pageSize',pageSize:50,maxPages:20,maxUploadMiB:10,leasePath:'expiresAt',listArgs:{},requiredThemePath:'',requiredListingPath:'',minWidthPath:'',minHeightPath:'',requirementFields:[],...value};
  for(const key of ['listTool','updateTool','uploadTool','itemsPath','idPath','titlePath','descriptionPath','feedbackPath','ratingsPath','pageParam','pageSizeParam'])check(typeof config[key]==='string'&&config[key].length<=200,'渠道字段映射中存在无效字段。');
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
  return {fields,known:{theme:!!config.requiredThemePath,listing:!!config.requiredListingPath,width:!!config.minWidthPath,height:!!config.minHeightPath}};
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
