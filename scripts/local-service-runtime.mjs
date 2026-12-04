import http from 'node:http';
import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { createPlatform } from '../lib/platform.mjs';
import { runtimeConfig } from '../lib/sso.mjs';
import { localGatewayConfig, createLocalGateway } from '../lib/local-gateway.mjs';

export async function serveLocal(root, codeRoot, release) {
const configPath=process.env.ORDERPLATFORM_LOCAL_CONFIG||path.join(root,'.data/local-deployment.json');
let app,backend,gatewayTimer,opening,closing=false;
const gateways=new Map();
async function listen(server,port,host){await new Promise((resolve,reject)=>{const failed=error=>{server.removeListener('listening',ready);reject(error)};const ready=()=>{server.removeListener('error',failed);resolve()};server.once('error',failed);server.once('listening',ready);server.listen(port,host)})}
async function close(){closing=true;clearTimeout(gatewayTimer);await opening;for(const server of gateways.values())await new Promise(r=>server.close(r));if(backend)await new Promise(r=>backend.close(r));app?.close()}

async function openAvailableGateways(config,runtime){
  const present=new Set(Object.values(networkInterfaces()).flat().filter(Boolean).map(i=>i.address));
  for(const ip of config.addresses){
    if(closing||!present.has(ip)||gateways.has(ip))continue;
    const gateway=createLocalGateway(config,runtime);
    try{await listen(gateway,config.port,ip);gateways.set(ip,gateway)}
    catch(error){if(error.code!=='EADDRNOTAVAIL')throw error}
  }
}

function watchMissingGateways(config,runtime){
  if(closing||gateways.size===config.addresses.length)return;
  gatewayTimer=setTimeout(()=>{
    opening=openAvailableGateways(config,runtime).catch(()=>{
      console.error('新增网卡入口暂不可监听；已运行的入口继续服务。');
    }).finally(()=>{opening=null;watchMissingGateways(config,runtime)});
  },5000);
  gatewayTimer.unref();
}
try{
  if((await stat(configPath)).mode&0o077)throw Error('部署配置权限应为 0600。');
  const config=localGatewayConfig(JSON.parse(await readFile(configPath,'utf8'))),runtime=runtimeConfig();
  // 打开数据库前取得可用网卡和回环端口。未接入的网卡只在登记地址重新出现时补齐。
  backend=http.createServer((req,res)=>{if(app)return app.handler(req,res);res.writeHead(503,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end('{"error":"接单服务正在启动。"}')});backend.requestTimeout=180000;backend.headersTimeout=20000;await listen(backend,config.backendPort,'127.0.0.1');
  await openAvailableGateways(config,runtime);
  if(!gateways.size)throw Object.assign(new Error('登记的监听地址不在本机网卡上。'),{code:'EADDRNOTAVAIL'});
  const dataDir=process.env.ORDERPLATFORM_DATA_DIR||path.join(root,'.data');
  app=await createPlatform({projectRoot:root,staticRoot:codeRoot,dataDir,resourceRoot:process.env.ORDERPLATFORM_RESOURCE_ROOT||path.join(root,'work/resource-root'),getPort:()=>config.backendPort,runtime,freezeStatic:true,release,maintenanceFile:release?path.join(root,'.data/.formal-reload.lock'):null});
  console.log(`接单平台本机 HTTPS 服务已启动：${[...gateways.keys()].map(ip=>`https://${ip}:${config.port}`).join('、')}；${runtime.ssoRequired?'仅接受工作台身份':'网段入口仅显示待接入页，开发后台不对内网开放'}。`);
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>void close().then(()=>process.exit(0)));
  watchMissingGateways(config,runtime);
}catch(error){console.error(`本机部署未启动：${error.code==='EADDRINUSE'?'端口已占用，请另选端口，不要停止其他项目。':error.code==='EADDRNOTAVAIL'?'指定网卡地址不可用。':error.code==='ENOENT'?'缺少私有部署配置或证书。':error.message?.includes('0600')?error.message:'请检查私有配置、网卡、身份及证书；不会降级公开开发模式。'}`);await close();process.exitCode=1}
}
