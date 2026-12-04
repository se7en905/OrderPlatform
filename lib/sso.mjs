import { createHmac } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { check, Problem } from './store.mjs';
import { token, verifySsoTicket } from './security.mjs';

function privateProfiles(file) {
  try{
    check(typeof file==='string'&&path.isAbsolute(file),'私有身份配置必须使用绝对路径。',500);
    const stat=lstatSync(file);check(stat.isFile()&&!stat.isSymbolicLink()&&!(stat.mode&0o077)&&stat.size<=65536,'私有身份配置必须是受限权限的普通文件。',500);
    const value=JSON.parse(readFileSync(file,'utf8'));
    check(value&&value.version===1&&Array.isArray(value.profiles)&&value.profiles.length>=1&&value.profiles.length<=4,'私有身份配置结构不正确。',500);
    return value.profiles;
  }catch{throw new Problem(500,'私有身份配置未正确加载，请检查文件路径、权限和配置结构。','SSO_NOT_CONFIGURED')}
}

export function runtimeConfig(env = process.env) {
  const origin = (value, label) => {
    let url; try { url = new URL(value); } catch { throw new Error(`${label}不是有效地址。`); }
    check(url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash, `${label}必须是 HTTPS 来源地址，不含路径。`, 500);
    return url.origin;
  };
  const ssoRequired = env.ORDERPLATFORM_SSO_REQUIRED === '1';
  const publicOrigin = env.ORDERPLATFORM_PUBLIC_ORIGIN ? origin(env.ORDERPLATFORM_PUBLIC_ORIGIN, '平台公开地址') : '';
  const publicOrigins = env.ORDERPLATFORM_PUBLIC_ORIGINS ? env.ORDERPLATFORM_PUBLIC_ORIGINS.split(',').map(v => origin(v.trim(), '平台入口')) : publicOrigin ? [publicOrigin] : [];
  const sameHostPorts = env.ORDERPLATFORM_SAME_HOST_PORTS === '1';
  const compatibilityOrigin=env.ORDERPLATFORM_COMPAT_PUBLIC_ORIGIN?origin(env.ORDERPLATFORM_COMPAT_PUBLIC_ORIGIN,'迁移兼容入口'):'';
  const parentOrigins = env.ORDERPLATFORM_PARENT_ORIGINS ? env.ORDERPLATFORM_PARENT_ORIGINS.split(',').map(v => origin(v.trim(), '工作台来源')) : [];
  const config = { ssoRequired, publicOrigin, publicOrigins, sameHostPorts, compatibilityOrigin, parentOrigins, secret: env.ORDERPLATFORM_SSO_SHARED_SECRET || '', issuer: env.ORDERPLATFORM_SSO_ISSUER || 'art-workbench', audience: env.ORDERPLATFORM_SSO_AUDIENCE || 'orderplatform', entryId: env.ORDERPLATFORM_SSO_ENTRY_ID || '', introspectUrl: env.ORDERPLATFORM_SSO_INTROSPECT_URL || '' };
  if(env.ORDERPLATFORM_SSO_PROFILES_FILE){
    check(ssoRequired,'多环境身份配置只能用于正式身份模式。',500);
    config.profiles=privateProfiles(env.ORDERPLATFORM_SSO_PROFILES_FILE).map(p=>{
      check(p&&typeof p==='object'&&!Array.isArray(p)&&Object.keys(p).every(k=>['id','issuer','audience','entryId','secret','parentOrigins','introspectUrl','preferredIntrospectUrl'].includes(k)),'身份环境字段不正确。',500);
      for(const key of ['id','issuer','audience','entryId'])check(typeof p[key]==='string'&&/^[\w.:-]{1,160}$/.test(p[key]),'身份环境标识不正确。',500);
      check(typeof p.secret==='string'&&p.secret.length>=32&&p.secret.length<=4096&&!/replace-|[\r\n\0]/.test(p.secret),'身份环境密钥尚未正确配置。',500);
      check(Array.isArray(p.parentOrigins)&&p.parentOrigins.length>0&&p.parentOrigins.length<=4,'身份环境缺少工作台来源。',500);
      const parents=p.parentOrigins.map(v=>origin(v,'身份环境来源'));
      let endpoint;try{endpoint=new URL(p.introspectUrl)}catch{throw new Problem(500,'身份环境缺少固定核验地址。')}
      check(endpoint.protocol==='https:'&&!endpoint.username&&!endpoint.password&&!endpoint.search&&!endpoint.hash&&parents.includes(endpoint.origin),'身份环境核验地址必须位于本环境固定HTTPS工作台来源。',500);
      check(new Set(parents).size===parents.length,'身份环境来源重复。',500);
      let preferred;
      if(p.preferredIntrospectUrl!==undefined){
        try{preferred=new URL(p.preferredIntrospectUrl)}catch{throw new Problem(500,'无线身份核验地址无效。')}
        check(sameHostPorts&&preferred.protocol==='https:'&&!preferred.username&&!preferred.password&&!preferred.search&&!preferred.hash&&parents.includes(preferred.origin)&&preferred.hostname==='192.168.25.246'&&endpoint.hostname==='192.168.21.42'&&preferred.port===endpoint.port&&preferred.pathname===endpoint.pathname,'无线核验须与同一工作台环境、有线地址及接口路径配对。',500);
      }
      return {...p,parentOrigins:parents,introspectUrl:endpoint.href,...(preferred?{preferredIntrospectUrl:preferred.href}:{})};
    });
    const profiles=config.profiles,first=profiles[0],allParents=profiles.flatMap(p=>p.parentOrigins);
    for(const key of ['id','issuer','audience','secret'])check(new Set(profiles.map(p=>p[key])).size===profiles.length,'不同身份环境的标识、用途和密钥必须独立。',500);
    check(profiles.every(p=>p.entryId===first.entryId),'当前双环境接入必须使用同一已确认集栈入口。',500);
    check(new Set(allParents).size===allParents.length&&allParents.length===parentOrigins.length&&allParents.every(v=>parentOrigins.includes(v)),'身份环境与工作台来源列表不一致或发生重叠。',500);
    // 已有单环境变量仍代表开发主环境，防止增加文件时静默换掉旧身份归属。
    for(const [key,suffix] of [['secret','SHARED_SECRET'],['issuer','ISSUER'],['audience','AUDIENCE'],['entryId','ENTRY_ID'],['introspectUrl','INTROSPECT_URL']])if(env[`ORDERPLATFORM_SSO_${suffix}`])check(config[key]===first[key],'主身份环境与现有配置不一致，请先核对配置，不能静默切换。',500);
    Object.assign(config,{secret:first.secret,issuer:first.issuer,audience:first.audience,entryId:first.entryId,introspectUrl:first.introspectUrl});
    if(sameHostPorts&&profiles.length>1){
      const expected={ 'art-workbench-development':{audience:'orderplatform-development',port:'4293'},'art-workbench-stable':{audience:'orderplatform-stable',port:'4292'} };
      check(profiles.length===2&&profiles.every(p=>expected[p.issuer]&&p.audience===expected[p.issuer].audience&&p.parentOrigins.every(v=>new URL(v).port===expected[p.issuer].port)),'公司双环境身份配置必须明确区分开发4293与稳定4292。',500);
    }
  }
  check(!compatibilityOrigin||(ssoRequired&&sameHostPorts&&compatibilityOrigin==='https://macbook-pro.local:4391'),'迁移兼容仅允许保留原开发入口，不允许任意域名别名。',500);
  if (ssoRequired) {
    check(config.secret.length >= 32 && config.entryId && parentOrigins.length && publicOrigin, '正式模式需要完整的 HTTPS 地址、工作台来源、入口及身份密钥配置。', 500);
    check(!config.secret.startsWith('replace-')&&!config.entryId.startsWith('replace-'),'请替换示例密钥和入口标识后再启动正式模式。',500);
    check(publicOrigins.includes(publicOrigin)&&new Set(publicOrigins).size===publicOrigins.length,'平台入口必须唯一且包含主入口。',500);
    if(sameHostPorts){
      const ips=['192.168.21.42','192.168.25.246'];
      check(publicOrigins.length<=2&&publicOrigins.every(value=>{const u=new URL(value);return ips.includes(u.hostname)&&u.port==='4391'}),'同IP分端口模式仅允许已确认的公司21/25地址和4391端口。',500);
      check(parentOrigins.every(value=>{const u=new URL(value);return ips.includes(u.hostname)&&['4292','4293'].includes(u.port)}),'同IP分端口模式须使用精确工作台HTTPS来源。',500);
    }else check(publicOrigins.length<=1&&parentOrigins.every(value=>new URL(value).hostname!==new URL(publicOrigin).hostname),'接单平台应使用独立主机名；同IP分端口须显式启用受控内网模式。',500);
    let endpoint; try { endpoint = new URL(config.introspectUrl); } catch { throw new Error('缺少工作台身份核验地址。'); }
    check(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash, '工作台身份核验必须使用固定 HTTPS 地址。', 500);
  }
  check((!publicOrigin&&!publicOrigins.length&&!sameHostPorts)||ssoRequired, '公开部署必须开启工作台身份校验，不能暴露开发账号入口。', 500);
  return config;
}

export function acceptedOrigins(config){
  const values=config.publicOrigins?.length?config.publicOrigins:config.publicOrigin?[config.publicOrigin]:[];
  return config.compatibilityOrigin?[...values,config.compatibilityOrigin]:values;
}

export const identityProfiles=config=>config.profiles?.length?config.profiles:[config];
export function profileForBinding(config,binding){
  const profiles=identityProfiles(config),profile=profiles.find(p=>p.issuer===(binding.issuer|| (profiles.length===1?profiles[0].issuer:'')));
  check(profile&&(!binding.entry_id||binding.entry_id===profile.entryId),'原工作台身份环境已失效，请从正确入口重新进入。',401,'SSO_REVOKED');return profile;
}
export function verifyConfiguredTicket(raw,config,parentOrigin){
  let matched;
  for(const profile of identityProfiles(config)){
    try{matched={payload:verifySsoTicket(raw,profile.secret,{issuer:profile.issuer,audience:profile.audience}),profile};break}
    catch(error){if(!(error instanceof Problem)||!['SSO_INVALID','SSO_EXPIRED'].includes(error.code))throw error}
  }
  check(matched,'工作台身份票据校验失败或已经过期。',401,'SSO_INVALID');
  if(parentOrigin!==undefined)check(typeof parentOrigin==='string'&&matched.profile.parentOrigins.includes(parentOrigin),'工作台来源与身份环境不匹配。',401,'SSO_INVALID');
  else check(matched.profile===identityProfiles(config)[0],'稳定身份须由对应工作台入口发起，请刷新后重新进入。',401,'SSO_INVALID');
  return matched.payload;
}

function requestIdentity(config,binding,transport,url,timeout){
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = token();
  const body = JSON.stringify({ issuer: config.issuer, audience: config.audience, entryId: binding.entry_id, userId: binding.subject, sessionId: binding.host_session });
  const signature = createHmac('sha256', config.secret).update(`${timestamp}\n${nonce}\n${body}`).digest('base64url');
  return transport(url, { method:'POST', redirect:'error', signal:AbortSignal.timeout(timeout), headers:{'Content-Type':'application/json','X-OrderPlatform-Timestamp':timestamp,'X-OrderPlatform-Nonce':nonce,'X-OrderPlatform-Signature':signature}, body });
}

const unreachable=new Set(['ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','EHOSTDOWN','ENETDOWN','EADDRNOTAVAIL','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT']);

// 只有首选路径不可达才切换地址。双方各自验签，明确拒绝、证书错误或无效响应不切换。
export async function introspectIdentity(config, binding, transport = fetch) {
  config=profileForBinding(config,binding);
  try {
    let response;
    if(config.preferredIntrospectUrl){
      try{response=await requestIdentity(config,binding,transport,config.preferredIntrospectUrl,1500)}
      catch(error){
        if(error.name!=='TimeoutError'&&!unreachable.has(error.cause?.code??error.code))throw error;
        response=await requestIdentity(config,binding,transport,config.introspectUrl,3500);
      }
    }else response=await requestIdentity(config,binding,transport,config.introspectUrl,5000);
    if (!response.ok) throw new Error();
    let size = 0; const chunks = [];
    for await (const chunk of response.body) { size += chunk.length; if (size > 16384) throw new Error(); chunks.push(chunk); }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    check(value.active === true && value.userId === binding.subject && value.entryId === binding.entry_id, '工作台登录或入口授权已失效，请重新进入。', 401, 'SSO_REVOKED');
    check(Array.isArray(value.permissions) && value.permissions.includes('orderplatform.work'), '当前工作台账号无接单权限。', 403, 'SSO_REVOKED');
    return { role: value.permissions.includes('orderplatform.manage') ? 'admin' : 'member', name: typeof value.displayName === 'string' ? value.displayName.trim().slice(0, 60) : '', accountName: typeof value.username === 'string'&&!/[\u0000-\u001f]/.test(value.username)?value.username.trim().slice(0,80):'' };
  } catch (error) {
    if (error instanceof Problem) throw error;
    throw new Problem(503, '暂时无法核验工作台身份，请稍后重试；当前操作尚未授权。', 'SSO_UNAVAILABLE');
  }
}

export function requireTicketBinding(payload, config) {
  config=profileForBinding(config,{issuer:payload.iss});
  check(payload.entryId === config.entryId && typeof payload.sessionId === 'string' && /^[A-Za-z0-9_-]{16,160}$/.test(payload.sessionId), '工作台入口或会话绑定不正确。', 401, 'SSO_INVALID');
  return { issuer:config.issuer,entry_id: payload.entryId, subject: payload.userId, host_session: payload.sessionId };
}
