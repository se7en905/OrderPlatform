import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { X509Certificate } from 'node:crypto';
import { parseEnv } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkDeployment } from './check-deployment.mjs';
import { localGatewayConfig } from '../lib/local-gateway.mjs';

// 仅离线读本项目私有部署文件；不连接来源、DNS或工作台，不打开数据库，不启停服务。
export function checkLanEntry(env,raw,{certificate='',keyMode=null,now=Date.now()}={}){
  const checks=[...checkDeployment(env).checks];let gateway,url;
  try{gateway=localGatewayConfig(raw);checks.push({label:'现有网关结构',ok:true})}catch{checks.push({label:'现有网关结构',ok:false})}
  try{url=new URL(env.ORDERPLATFORM_PUBLIC_ORIGIN)}catch{}
  const host=url?.hostname.toLowerCase()||'';
  const temporary=host==='localhost'||/(^|\.)(local|localhost|test|invalid|example)$/.test(host)||/(^|\.)example\.(com|net|org)$/.test(host);
  const ipMode=env.ORDERPLATFORM_SAME_HOST_PORTS==='1';
  checks.push({label:'成员固定入口为获准的双IP或独立正式域名',ok:ipMode?['192.168.21.42','192.168.25.246'].includes(host):!!host&&host.includes('.')&&!isIP(host)&&!temporary});
  checks.push({label:'规范入口端口与现有HTTPS监听一致',ok:!!url&&!!gateway&&Number(url.port||443)===gateway.port});
  const networks=['192.168.21.0/24','192.168.25.0/24'];
  checks.push({label:'只开放公司21/25两个网段',ok:!!gateway&&gateway.allowedNetworks.length===2&&networks.every(n=>gateway.allowedNetworks.includes(n))});
  checks.push({label:'保留双网卡现有地址，不换机器或另建实例',ok:!!gateway&&['192.168.21.42','192.168.25.246'].every(ip=>gateway.addresses.includes(ip))&&gateway.addresses.every(ip=>['127.0.0.1','192.168.21.42','192.168.25.246'].includes(ip))});
  checks.push({label:'保留HTTPS4391和回环后端4392',ok:gateway?.port===4391&&gateway?.backendPort===4392});
  let cert;try{if(!/PRIVATE KEY/.test(certificate))cert=new X509Certificate(certificate)}catch{}
  checks.push({label:'服务证书可读取且为叶证书',ok:!!cert&&!cert.ca});
  const origins=env.ORDERPLATFORM_PUBLIC_ORIGINS?env.ORDERPLATFORM_PUBLIC_ORIGINS.split(',').map(v=>v.trim()):[env.ORDERPLATFORM_PUBLIC_ORIGIN];
  const covers=value=>{try{const u=new URL(value);return !!cert&&(isIP(u.hostname)?!!cert.checkIP(u.hostname):!!cert.checkHost(u.hostname,{subject:'never'}))}catch{return false}};
  checks.push({label:'服务证书覆盖全部登记的入口地址',ok:origins.length>0&&origins.every(covers)});
  checks.push({label:'服务证书仍在有效期',ok:!!cert&&Date.parse(cert.validFrom)<=now&&Date.parse(cert.validTo)>now});
  checks.push({label:'服务私钥仅属主可访问',ok:Number.isInteger(keyMode)&&(keyMode&0o077)===0});
  return {ok:checks.every(c=>c.ok),checks,memberAccessVerified:false,manualChecks:[ipMode?'两个网段成员使用各自IP直接访问，不依赖DNS':'公司DNS已为两个网段配置并实机解析','成员设备验证完整证书链','工作台入口和身份目标同步','两网段成员浏览器内嵌账号、管理入口与退出撤权','正式开放前协调轮换曾回显的开发共享密钥',...(env.ORDERPLATFORM_COMPAT_PUBLIC_ORIGIN?['工作台同步双IP后移除迁移兼容主机名，不把兼容地址当最终入口']:[])]};
}

export async function inspectLanEntry(root,envPath=path.join(root,'.data/local.env'),gatewayPath=path.join(root,'.data/local-deployment.json')){
  for(const file of [envPath,gatewayPath])if((await fs.stat(file)).mode&0o077)throw Error('私有配置权限不正确。');
  const env=parseEnv(await fs.readFile(envPath,'utf8')),raw=JSON.parse(await fs.readFile(gatewayPath,'utf8'));
  let certificate='',keyMode=null;
  // 先校验结构，避免读取配置里未验证的任意证书路径；不读取私钥内容。
  try{const c=localGatewayConfig(raw);certificate=await fs.readFile(c.tlsCert,'utf8');keyMode=(await fs.stat(c.tlsKey)).mode}catch{}
  return checkLanEntry(env,raw,{certificate,keyMode});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
    const result=await inspectLanEntry(root);
    console.log('公司21/25网段固定入口检查（离线，不改变正在运行的服务）');
    for(const c of result.checks)console.log(`${c.ok?'通过':'待处理'} · ${c.label}`);
    for(const text of result.manualChecks)console.log(`待实机/受控确认 · ${text}`);
    console.log('配置通过也不代表成员设备已通过；不会因检查失败停掉现有开发身份链路。');
    if(!result.ok)process.exitCode=1;
  }catch{console.error('检查未完成：缺少可读的0600私有环境/网关配置；未输出配置值，未改变现有服务。');process.exitCode=1}
}
