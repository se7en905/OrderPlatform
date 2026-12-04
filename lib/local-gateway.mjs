import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { check } from './store.mjs';
import { acceptedOrigins } from './sso.mjs';

const parts=ip=>typeof ip==='string'&&/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)?ip.split('.').map(Number):[];
const ipv4=ip=>parts(ip).length===4&&parts(ip).every(n=>n>=0&&n<=255);
const privateIP=ip=>{const p=parts(ip);return ipv4(ip)&&(p[0]===10||p[0]===192&&p[1]===168||p[0]===172&&p[1]>=16&&p[1]<=31)};
const validPort=value=>Number.isInteger(value)&&value>=1024&&value<=65535&&![4288,4289].includes(value);
export function localGatewayConfig(raw){
  check(raw&&typeof raw==='object'&&!Array.isArray(raw),'本机部署配置格式不正确。');
  const c={...raw};
  check(validPort(c.port)&&validPort(c.backendPort)&&c.port!==c.backendPort,'HTTPS 入口和回环后端须使用不同的独立端口，不能占用 4288/4289。');
  check(Array.isArray(c.addresses)&&c.addresses.length>0&&c.addresses.length<=8&&new Set(c.addresses).size===c.addresses.length&&c.addresses.every(ip=>ip==='127.0.0.1'||privateIP(ip)),'只允许明确登记的本机 IPv4 内网或回环地址。');
  check(Array.isArray(c.allowedNetworks)&&c.allowedNetworks.length>0&&c.allowedNetworks.length<=8&&c.allowedNetworks.every(n=>typeof n==='string'&&n.endsWith('.0/24')&&privateIP(n.slice(0,-3))),'成员访问网段应为明确的私有 IPv4 /24，不允许通配网络。');
  check(c.addresses.every(ip=>ip==='127.0.0.1'||c.allowedNetworks.some(n=>ip.split('.').slice(0,3).join('.')===n.split('.').slice(0,3).join('.'))),'监听地址必须属于已登记的成员网段。');
  for(const key of ['tlsKey','tlsCert'])check(typeof c[key]==='string'&&c[key].startsWith('/')&&!c[key].includes('\0'),'证书必须使用部署服务器内的绝对路径。');
  return c;
}
export function clientAllowed(ip,networks){
  const address=String(ip||'').replace(/^::ffff:/,'');
  return address==='127.0.0.1'||ipv4(address)&&networks.some(n=>address.split('.').slice(0,3).join('.')===n.split('.').slice(0,3).join('.'));
}
const waitingPage='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>等待工作台接入 · OrderPlatform</title><style>body{margin:0;background:#f5f7f2;color:#193c31;font:16px/1.8 system-ui,sans-serif;display:grid;min-height:100vh;place-items:center}main{max-width:560px;margin:24px;padding:36px;background:white;border:1px solid #dce4d8;border-radius:14px}small{color:#56665f}h1{font-size:26px}p{overflow-wrap:anywhere}</style><main><small>OrderPlatform · 接单工作台</small><h1>等待工作台接入</h1><p>本机服务已启动，当前尚未开放业务操作。</p><p>工作台身份接入完成后，请从美术工作台的 ArtAI 集栈进入，无需另建账号。</p><small>此页面不提供独立登录，也不会读取本机文件或发送作品。</small></main></html>';
function reply(req,res,status,value,type='application/json; charset=utf-8'){
  res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Connection':'close','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"});
  res.end(req.method==='HEAD'?'':typeof value==='string'?value:JSON.stringify(value));
}
function cleanHeaders(headers){
  const copy={...headers};
  for(const key of [...String(copy.connection||'').split(',').map(k=>k.trim().toLowerCase()),'connection','keep-alive','proxy-authorization','proxy-authenticate','te','trailer','upgrade','x-forwarded-for','x-forwarded-host','x-forwarded-proto'])delete copy[key];
  return copy;
}
// 同主机Cookie没有端口边界：入口仅向接单业务转发它自己的会话，不转发工作台Cookie。
export function platformCookieHeader(value){
  const own=String(value||'').split(';').map(v=>v.trim()).filter(v=>/^__Host-orderplatform_session=[A-Za-z0-9_-]+$/.test(v));
  return own.length===1?own[0]:'';
}
export function platformSetCookies(value){
  return (Array.isArray(value)?value:value?[value]:[]).filter(v=>typeof v==='string'&&/^__Host-orderplatform_session=(?:[A-Za-z0-9_-]*);/.test(v)&&/;\s*Secure(?:;|$)/i.test(v)&&/;\s*HttpOnly(?:;|$)/i.test(v)&&/;\s*Path=\/(?:;|$)/i.test(v)&&!/;\s*Domain=/i.test(v));
}
// 只有正式身份配置生效才代理业务；缺配置时不能把开发登录页暴露到内网。
export function localGatewayHandler(config,runtime){
  const authorities=new Set(config.addresses.map(ip=>`${ip}:${config.port}`));
  if(runtime.publicOrigin)authorities.add(new URL(runtime.publicOrigin).host);
  const origins=acceptedOrigins(runtime);
  for(const origin of origins)authorities.add(new URL(origin).host);
  return (req,res)=>{
    if(!clientAllowed(req.socket.remoteAddress,config.allowedNetworks))return reply(req,res,403,{error:'当前网络未获准访问此入口。'});
    const authority=String(req.headers.host||'').toLowerCase();
    if(!authorities.has(authority))return reply(req,res,421,{error:'入口地址未登记。'});
    if(!req.url?.startsWith('/')||req.url.startsWith('//'))return reply(req,res,400,{error:'请求路径不正确。'});
    let url;try{url=new URL(req.url,`https://${authority}`)}catch{return reply(req,res,400,{error:'请求路径不正确。'})}
    if(url.pathname==='/healthz'&&['GET','HEAD'].includes(req.method))return reply(req,res,200,{service:'OrderPlatform',stage:runtime.ssoRequired?'identity-configured':'awaiting-identity',memberAccessVerified:false});
    if(!runtime.ssoRequired){
      if(['GET','HEAD'].includes(req.method)&&url.pathname==='/')return reply(req,res,200,waitingPage,'text/html; charset=utf-8');
      return reply(req,res,503,{error:'工作台身份接入尚未完成，当前入口不开放业务操作。',code:'IDENTITY_NOT_CONFIGURED'});
    }
    const canonical=new URL(runtime.publicOrigin);
    if(!origins.some(value=>new URL(value).host.toLowerCase()===authority)){
      if(['GET','HEAD'].includes(req.method)&&!url.pathname.startsWith('/api/')){res.writeHead(307,{'Location':canonical.origin+url.pathname+url.search,'Cache-Control':'no-store'});return res.end()}
      return reply(req,res,421,{error:'请使用已登记的工作台入口。'});
    }
    const headers=cleanHeaders(req.headers);headers.host=authority;headers['x-forwarded-proto']='https';headers.connection='close';
    const ownCookie=platformCookieHeader(headers.cookie);delete headers.cookie;delete headers.authorization;
    if(ownCookie)headers.cookie=ownCookie;
    const upstream=http.request({hostname:'127.0.0.1',port:config.backendPort,path:req.url,method:req.method,headers,agent:false},response=>{
      const outgoing=cleanHeaders(response.headers),cookies=platformSetCookies(outgoing['set-cookie']);delete outgoing['set-cookie'];if(cookies.length)outgoing['set-cookie']=cookies;
      res.writeHead(response.statusCode,outgoing);response.on('error',()=>res.destroy());response.pipe(res);
    });
    upstream.setTimeout(180000,()=>upstream.destroy());
    upstream.on('error',()=>{if(!res.headersSent)reply(req,res,502,{error:'接单服务暂时不可用，请稍后重试。'});else res.destroy()});
    req.on('aborted',()=>upstream.destroy());res.on('close',()=>{if(!res.writableFinished)upstream.destroy()});req.pipe(upstream);
  };
}
export function createLocalGateway(config,runtime){
  const server=https.createServer({key:readFileSync(config.tlsKey),cert:readFileSync(config.tlsCert),minVersion:'TLSv1.2'},localGatewayHandler(config,runtime));
  server.requestTimeout=180000;server.headersTimeout=20000;server.keepAliveTimeout=5000;return server;
}
