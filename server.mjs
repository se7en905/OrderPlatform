import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlatform } from './lib/platform.mjs';
import { runtimeConfig } from './lib/sso.mjs';
const projectRoot=path.dirname(fileURLToPath(import.meta.url));
const port=Number(process.env.PORT||4391);
if(!Number.isInteger(port)||port<1024||port>65535||[4288,4289].includes(port))throw new Error('接单平台请选择 1024 至 65535 的独立端口；4288、4289 固定归美术工作台使用。');
const host='127.0.0.1';
const runtime=runtimeConfig();
let app;
const server=createServer((req,res)=>{if(app)return app.handler(req,res);res.writeHead(503,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end('{"error":"接单服务正在启动。"}')});
server.requestTimeout=120000;server.headersTimeout=20000;
try{
  // 先取得监听端口，避免误启动时触碰另一实例正在处理的数据库。
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,host,()=>{server.removeListener('error',reject);resolve()})});
  app=await createPlatform({projectRoot,dataDir:process.env.ORDERPLATFORM_DATA_DIR||path.join(projectRoot,'.data'),resourceRoot:process.env.ORDERPLATFORM_RESOURCE_ROOT||path.join(projectRoot,'work/resource-root'),getPort:()=>port,runtime});
  console.log(runtime.ssoRequired?`OrderPlatform：${runtime.publicOrigin} · 仅接受工作台身份；后端回环端口 ${port}`:`OrderPlatform：http://${host}:${port} · 本机开发模式，正式成员使用前需完成 HTTPS 与工作台身份接入`);
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>server.close(()=>{app.close();process.exit(0)}));
}catch(error){console.error(error.code==='EADDRINUSE'?`端口 ${port} 已占用，请为接单平台另选端口，不要停止美术工作台。`:'接单平台启动失败，请检查本机权限和配置。');server.close();app?.close();process.exitCode=1}
