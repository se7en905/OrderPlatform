import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { X509Certificate } from 'node:crypto';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
export function localServicePlist(projectRoot,nodePath,extraCaCerts=''){
  if(!path.isAbsolute(projectRoot)||!path.isAbsolute(nodePath)||(extraCaCerts&&(!path.isAbsolute(extraCaCerts)||/[\r\n\0]/.test(extraCaCerts))))throw Error('后台服务路径必须为有效绝对路径。');
  const logDir=path.join(projectRoot,'.data/logs');
  const args=[nodePath,`--env-file-if-exists=${path.join(projectRoot,'.data/local.env')}`,path.join(projectRoot,'scripts/serve-local.mjs')];
  // Node 在启动时读取额外 CA；只靠 env-file 会晚于 TLS 初始化。
  // 仅复制公开 CA 文件路径，绝不把环境文件中的身份密钥或其他变量展开到 plist。
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>cn.orderplatform.local</string>
<key>ProgramArguments</key><array>${args.map(v=>`<string>${escape(v)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${escape(projectRoot)}</string>
${extraCaCerts?`<key>EnvironmentVariables</key><dict><key>NODE_EXTRA_CA_CERTS</key><string>${escape(extraCaCerts)}</string></dict>`:''}
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>60</integer>
<key>ExitTimeOut</key><integer>190</integer>
<key>ProcessType</key><string>Background</string>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${escape(path.join(logDir,'local.stdout.log'))}</string>
<key>StandardErrorPath</key><string>${escape(path.join(logDir,'local.stderr.log'))}</string>
</dict></plist>\n`;
}

export async function prepareLocalService(projectRoot=root,nodePath=process.execPath){
  const envFile=path.join(projectRoot,'.data/local.env');let env={};
  try{
    if((await fs.stat(envFile)).mode&0o077)throw Error('私有环境配置权限必须为 0600。');
    env=parseEnv(await fs.readFile(envFile,'utf8'));
  }catch(error){if(error.code!=='ENOENT')throw error}
  const extraCa=env.NODE_EXTRA_CA_CERTS||'';
  if(extraCa){
    if(!path.isAbsolute(extraCa)||/[\r\n\0]/.test(extraCa))throw Error('公开 CA 必须使用有效绝对路径。');
    const pem=await fs.readFile(extraCa,'utf8');
    const certs=pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)||[];
    if(pem.length>1048576||/PRIVATE KEY/.test(pem)||!certs.length||certs.some(cert=>!new X509Certificate(cert).ca))throw Error('额外信任文件必须只包含公开 CA 证书，不得含私钥。');
  }
  const logDir=path.join(projectRoot,'.data/logs'),out=path.join(projectRoot,'work/local-deployment/cn.orderplatform.local.plist');
  const plist=localServicePlist(projectRoot,nodePath,extraCa);
  await fs.mkdir(logDir,{recursive:true,mode:0o700});await fs.mkdir(path.dirname(out),{recursive:true,mode:0o700});
  await fs.writeFile(out,plist,{mode:0o600});await fs.chmod(out,0o600);return out;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{console.log(`已生成本项目后台服务描述，尚未安装：${await prepareLocalService()}`)}
  catch{console.error('后台服务描述未生成：请检查私有环境配置权限、绝对路径及公开 CA 文件；不会安装或重启服务。');process.exitCode=1}
}
