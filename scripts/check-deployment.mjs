import { runtimeConfig } from '../lib/sso.mjs';
import { pathToFileURL } from 'node:url';

// 离线检查环境及显式指定的私有身份文件；不读来源凭证、不连网络或打开数据库。
export function checkDeployment(env=process.env){
  const checks=[];
  const port=Number(env.PORT||4391);
  checks.push({label:'独立服务端口',ok:Number.isInteger(port)&&port>=1024&&port<=65535&&![4288,4289].includes(port)});
  checks.push({label:'正式身份模式',ok:env.ORDERPLATFORM_SSO_REQUIRED==='1'});
  const required=['PUBLIC_ORIGIN','PARENT_ORIGINS',...(env.ORDERPLATFORM_SSO_PROFILES_FILE?['SSO_PROFILES_FILE']:['SSO_ENTRY_ID','SSO_INTROSPECT_URL','SSO_SHARED_SECRET'])];
  const placeholders=value=>!value||/replace-|example\.(com|org|net)|your[-_]/i.test(value);
  for(const key of required)checks.push({label:`正式配置 ${key}`,ok:!placeholders(env[`ORDERPLATFORM_${key}`])});
  try{runtimeConfig(env);checks.push({label:'地址、身份与 Cookie 隔离约束',ok:true})}
  catch{checks.push({label:'地址、身份与 Cookie 隔离约束',ok:false})}
  return {ok:checks.every(c=>c.ok),checks};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const result=checkDeployment();
  console.log('接单平台部署配置检查（离线，不连接来源或工作台）');
  for(const item of result.checks)console.log(`${item.ok?'通过':'待处理'} · ${item.label}`);
  console.log('本检查不会证明公网可达或真实来源可用；仍需工作台身份、来源只读及两台成员电脑验收。');
  if(!result.ok)process.exitCode=1;
}
