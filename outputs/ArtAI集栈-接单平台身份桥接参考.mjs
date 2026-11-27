// 仅协议参考：由美术工作台项目接入现有身份/权限/会话存储后使用。
// 不安装服务、不读取用户文件、不请求外部 MCP。
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
const valid=(ok,message)=>{if(!ok)throw Object.assign(new Error(message),{status:401})};
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export function createOrderPlatformIdentityProtocol({secret,issuer,audience,entryId}){
 valid(typeof secret==='string'&&secret.length>=32,'服务身份密钥配置不完整。');
 const sign=value=>createHmac('sha256',secret).update(value).digest('base64url');
 return {
   // claims 必须由已通过工作台身份/栏目/入口鉴权的服务端代码构造，不能取自浏览器 body。
   issueTicket({userId,username,displayName,sessionId}){
     valid(typeof userId==='string'&&/^[\w.:-]{1,160}$/u.test(userId),'用户标识无效。');
     valid(typeof sessionId==='string'&&/^[A-Za-z0-9_-]{16,160}$/.test(sessionId),'会话记录标识无效。');
     const iat=Math.floor(Date.now()/1000);
     const payload={iss:issuer,aud:audience,entryId,userId,username,displayName,sessionId,iat,exp:iat+60,jti:randomUUID()};
     const encoded=Buffer.from(JSON.stringify(payload)).toString('base64url');return `${encoded}.${sign(encoded)}`;
   },
   // consumeNonce 必须原子持久化：首次写入返回 true，重复返回 false，不能只用内存 Set。
   async verifyIntrospectionRequest(headers,rawBody,consumeNonce){
     valid(typeof rawBody==='string'&&Buffer.byteLength(rawBody)<=16384,'身份核验请求过大。');
     const timestamp=headers['x-orderplatform-timestamp'],nonce=headers['x-orderplatform-nonce'],signature=headers['x-orderplatform-signature'];
     valid(typeof timestamp==='string'&&/^\d{10,12}$/.test(timestamp)&&Math.abs(Date.now()/1000-Number(timestamp))<=30,'身份核验请求时间无效。');
     valid(typeof nonce==='string'&&/^[A-Za-z0-9_-]{16,160}$/.test(nonce),'身份核验随机值无效。');
     valid(equal(signature,sign(`${timestamp}\n${nonce}\n${rawBody}`)),'服务身份签名无效。');
     let body;try{body=JSON.parse(rawBody)}catch{valid(false,'身份核验请求无效。')}
     valid(body&&body.issuer===issuer&&body.audience===audience&&body.entryId===entryId,'身份核验用途不符。');
     valid(typeof body.userId==='string'&&typeof body.sessionId==='string','身份核验缺少会话绑定。');
     valid(typeof consumeNonce==='function'&&await consumeNonce(nonce,new Date(Date.now()+60000).toISOString()),'身份核验请求已被使用。');
     // 调用方接下来必须重新校验 body.sessionId 对应的原会话、账号、栏目及入口授权。
     // 这里的验签结果本身不表示账号仍有权限。
     return body;
   }
 };
}
