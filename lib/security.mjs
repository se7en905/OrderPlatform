import { scrypt, randomBytes, timingSafeEqual, createHash, createHmac, createCipheriv, createDecipheriv } from 'node:crypto';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { check, Problem } from './store.mjs';
const derive = promisify(scrypt);
export const hashToken = value => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
export async function passwordHash(value) {
  check(typeof value === 'string' && value.length >= 12 && value.length <= 128, '密码需为 12 至 128 个字符。');
  const salt = randomBytes(16).toString('hex');
  const result = await derive(value, salt, 64, { N: 16384, r: 8, p: 1 });
  return `${salt}:${result.toString('hex')}`;
}
export async function verifyPassword(value, stored) {
  if (typeof value !== 'string' || value.length > 128) return false;
  const [salt, expected] = stored.split(':');
  const actual = await derive(value, salt, 64, { N: 16384, r: 8, p: 1 });
  return actual.length === Buffer.from(expected, 'hex').length && timingSafeEqual(actual, Buffer.from(expected, 'hex'));
}
export class Vault {
  constructor(dir) {
    const file = path.join(dir, 'secrets.key');
    try { this.key = readFileSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; this.key = randomBytes(32); writeFileSync(file, this.key, { flag: 'wx', mode: 0o600 }); }
    check(this.key.length === 32, '服务端密钥文件不完整，请从备份恢复。', 500);
  }
  seal(text) { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv); const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64'); }
  open(value) { const b = Buffer.from(value, 'base64'), decipher = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12)); decipher.setAuthTag(b.subarray(12, 28)); return Buffer.concat([decipher.update(b.subarray(28)), decipher.final()]).toString('utf8'); }
}
export function guards(req, port, publicOrigin = '') {
  const authority = req.headers.host;
  const origins=Array.isArray(publicOrigin)?publicOrigin:publicOrigin?[publicOrigin]:[];
  const expected = origins.find(value=>authority===new URL(value).host) || `http://${authority}`;
  check(origins.length ? origins.includes(expected) : [`127.0.0.1:${port}`, `localhost:${port}`].includes(authority), '请求地址不受信任。', 403);
  check(!req.headers.origin || req.headers.origin === expected, '不允许跨站请求。', 403);
  const documentNavigation = req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && ['document', 'iframe'].includes(req.headers['sec-fetch-dest']) && !req.url.startsWith('/api/');
  check(documentNavigation || !req.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(req.headers['sec-fetch-site']), '不允许跨站请求。', 403);
  if (!['GET', 'HEAD'].includes(req.method)) {
    check(req.headers['x-orderplatform'] === '1', '请从工作台页面发起操作。', 403);
    check(req.headers.origin === expected, '请从工作台页面发起操作。', 403);
  }
}
export function limited(limits, key, max, ms) {
  const t = Date.now(); let item = limits.get(key);
  if (!item || item.until <= t) { item = { count: 0, until: t + ms }; limits.set(key, item); }
  item.count++; if (limits.size > 5000) for (const [k, v] of limits) if (v.until < t) limits.delete(k);
  if (item.count > max) throw new Problem(429, '操作过于频繁，请稍后再试。', 'RATE_LIMIT');
}
export function equal(a, b) { if (typeof a !== 'string' || typeof b !== 'string') return false; const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }

// 工作台与接单平台之间使用短时一次性票据换取本平台会话。
// 票据格式：base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload))。
export function verifySsoTicket(raw, secret, { issuer, audience, nowMs = Date.now() } = {}) {
  check(typeof raw === 'string' && raw.length >= 40 && raw.length <= 12000, '工作台身份票据格式不正确。', 401, 'SSO_INVALID');
  check(typeof secret === 'string' && secret.length >= 32, '接单平台尚未配置工作台身份密钥。', 503, 'SSO_NOT_CONFIGURED');
  const parts = raw.split('.');
  check(parts.length === 2 && parts.every(part => /^[A-Za-z0-9_-]+$/.test(part)), '工作台身份票据格式不正确。', 401, 'SSO_INVALID');
  const [encodedPayload, encodedSignature] = parts;
  const expected = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  check(equal(expected, encodedSignature), '工作台身份票据校验失败。', 401, 'SSO_INVALID');
  let payload;
  try { payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')); } catch { throw new Problem(401, '工作台身份票据内容无效。', 'SSO_INVALID'); }
  check(payload && typeof payload === 'object' && !Array.isArray(payload), '工作台身份票据内容无效。', 401, 'SSO_INVALID');
  check(payload.iss === issuer && payload.aud === audience, '工作台身份票据用途不匹配。', 401, 'SSO_INVALID');
  check(typeof payload.userId === 'string' && /^[\w.:-]{1,160}$/u.test(payload.userId), '工作台身份标识无效。', 401, 'SSO_INVALID');
  check(typeof payload.jti === 'string' && /^[A-Za-z0-9_-]{16,160}$/.test(payload.jti), '工作台票据编号无效。', 401, 'SSO_INVALID');
  check(Number.isInteger(payload.iat) && Number.isInteger(payload.exp), '工作台身份票据时间无效。', 401, 'SSO_INVALID');
  check(payload.exp > payload.iat && payload.exp - payload.iat <= 60, '工作台身份票据有效期过长。', 401, 'SSO_INVALID');
  check(payload.iat * 1000 - 5000 <= nowMs && payload.exp * 1000 > nowMs, '工作台身份票据已过期或尚未生效。', 401, 'SSO_EXPIRED');
  return payload;
}
