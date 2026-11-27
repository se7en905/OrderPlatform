import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, stat } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { createPlatform } from '../lib/platform.mjs';
import { runtimeConfig } from '../lib/sso.mjs';
import { localGatewayConfig, createLocalGateway } from '../lib/local-gateway.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const configPath=process.env.ORDERPLATFORM_LOCAL_CONFIG||path.join(root,'.data/local-deployment.json');
let app,backend;const gateways=[];
async function listen(server,port,host){await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,()=>{server.removeListener('error',reject);resolve()})})}
async function close(){for(const server of gateways)await new Promise(r=>server.close(r));if(backend)await new Promise(r=>backend.close(r));app?.close()}
try{
  if((await stat(configPath)).mode&0o077)throw Error('部署配置权限应为 0600。');
  const config=localGatewayConfig(JSON.parse(await readFile(configPath,'utf8'))),runtime=runtimeConfig();
  const present=new Set(Object.values(networkInterfaces()).flat().filter(Boolean).map(i=>i.address));
  if(!config.addresses.every(ip=>present.has(ip)))throw Error('登记的监听地址不在本机网卡上。');
  // 在打开业务数据库前确认端口，冲突时直接退出，不停止其他进程。
  for(const [ip,port] of [['127.0.0.1',config.backendPort],...config.addresses.map(ip=>[ip,config.port])]){const probe=net.createServer();await listen(probe,port,ip);await new Promise(r=>probe.close(r))}
  for(const ip of config.addresses)gateways.push(createLocalGateway(config,runtime));
  backend=http.createServer((req,res)=>{if(app)return app.handler(req,res);res.writeHead(503,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end('{"error":"接单服务正在启动。"}')});backend.requestTimeout=180000;backend.headersTimeout=20000;await listen(backend,config.backendPort,'127.0.0.1');
  for(const [i,server] of gateways.entries())await listen(server,config.port,config.addresses[i]);
  app=await createPlatform({projectRoot:root,dataDir:process.env.ORDERPLATFORM_DATA_DIR||path.join(root,'.data'),resourceRoot:process.env.ORDERPLATFORM_RESOURCE_ROOT||path.join(root,'work/resource-root'),getPort:()=>config.backendPort,runtime});
  console.log(`接单平台本机 HTTPS 服务已启动：${config.addresses.map(ip=>`https://${ip}:${config.port}`).join('、')}；${runtime.ssoRequired?'仅接受工作台身份':'网段入口仅显示待接入页，开发后台不对内网开放'}。`);
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>void close().then(()=>process.exit(0)));
}catch(error){console.error(`本机部署未启动：${error.code==='EADDRINUSE'?'端口已占用，请另选端口，不要停止其他项目。':error.code==='EADDRNOTAVAIL'?'指定网卡地址不可用。':error.code==='ENOENT'?'缺少私有部署配置或证书。':error.message?.includes('0600')?error.message:'请检查私有配置、网卡、身份及证书；不会降级公开开发模式。'}`);await close();process.exitCode=1}
