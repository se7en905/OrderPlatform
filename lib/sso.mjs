import { createHmac } from 'node:crypto';
import { check, Problem } from './store.mjs';
import { token } from './security.mjs';

export function runtimeConfig(env = process.env) {
  const origin = (value, label) => {
    let url; try { url = new URL(value); } catch { throw new Error(`${label}不是有效地址。`); }
    check(url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash, `${label}必须是 HTTPS 来源地址，不含路径。`, 500);
    return url.origin;
  };
  const ssoRequired = env.ORDERPLATFORM_SSO_REQUIRED === '1';
  const publicOrigin = env.ORDERPLATFORM_PUBLIC_ORIGIN ? origin(env.ORDERPLATFORM_PUBLIC_ORIGIN, '平台公开地址') : '';
  const parentOrigins = env.ORDERPLATFORM_PARENT_ORIGINS ? env.ORDERPLATFORM_PARENT_ORIGINS.split(',').map(v => origin(v.trim(), '工作台来源')) : [];
  const config = { ssoRequired, publicOrigin, parentOrigins, secret: env.ORDERPLATFORM_SSO_SHARED_SECRET || '', issuer: env.ORDERPLATFORM_SSO_ISSUER || 'art-workbench', audience: env.ORDERPLATFORM_SSO_AUDIENCE || 'orderplatform', entryId: env.ORDERPLATFORM_SSO_ENTRY_ID || '', introspectUrl: env.ORDERPLATFORM_SSO_INTROSPECT_URL || '' };
  if (ssoRequired) {
    check(config.secret.length >= 32 && config.entryId && parentOrigins.length && publicOrigin, '正式模式需要完整的 HTTPS 地址、工作台来源、入口及身份密钥配置。', 500);
    check(!config.secret.startsWith('replace-')&&!config.entryId.startsWith('replace-'),'请替换示例密钥和入口标识后再启动正式模式。',500);
    check(parentOrigins.every(value=>new URL(value).hostname!==new URL(publicOrigin).hostname),'接单平台应使用独立主机名；仅换端口不能隔离工作台 Cookie。',500);
    let endpoint; try { endpoint = new URL(config.introspectUrl); } catch { throw new Error('缺少工作台身份核验地址。'); }
    check(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash, '工作台身份核验必须使用固定 HTTPS 地址。', 500);
  }
  check(!publicOrigin || ssoRequired, '公开部署必须开启工作台身份校验，不能暴露开发账号入口。', 500);
  return config;
}

// 只请求受信运维配置的固定地址，不接收浏览器或来源任务指定的核验 URL。
export async function introspectIdentity(config, binding, transport = fetch) {
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = token();
  const body = JSON.stringify({ issuer: config.issuer, audience: config.audience, entryId: binding.entry_id, userId: binding.subject, sessionId: binding.host_session });
  const signature = createHmac('sha256', config.secret).update(`${timestamp}\n${nonce}\n${body}`).digest('base64url');
  let response;
  try {
    response = await transport(config.introspectUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { 'Content-Type': 'application/json', 'X-OrderPlatform-Timestamp': timestamp, 'X-OrderPlatform-Nonce': nonce, 'X-OrderPlatform-Signature': signature }, body });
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
  check(payload.entryId === config.entryId && typeof payload.sessionId === 'string' && /^[A-Za-z0-9_-]{16,160}$/.test(payload.sessionId), '工作台入口或会话绑定不正确。', 401, 'SSO_INVALID');
  return { entry_id: payload.entryId, subject: payload.userId, host_session: payload.sessionId };
}
