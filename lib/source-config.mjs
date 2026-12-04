import path from 'node:path';
import { promises as fs, constants } from 'node:fs';
import { check, Problem } from './store.mjs';
import { parseMcpConfig } from './mcp.mjs';

// 只提取一段结构化连接数据；周围说明、命令和自然语言一律不执行。
export function parseSourceDocument(raw) {
  check(typeof raw === 'string' && Buffer.byteLength(raw) <= 65536, '服务端配置文件过大或格式不正确。');
  let depth = 0, start = -1, quoted = false, escaped = false;
  const candidates = [];
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (depth && quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (depth && char === '"') { quoted = true; continue; }
    if (char === '{') { if (!depth) start = i; depth++; }
    else if (depth && char === '}' && --depth === 0) {
      let value;
      try { value = JSON.parse(raw.slice(start, i + 1)); } catch { continue; }
      if (value && Object.hasOwn(value, 'mcpServers')) candidates.push(value);
    }
  }
  check(candidates.length === 1, '文件中必须只有一份有效的 HTTP 连接 JSON。');
  const value = candidates[0];
  for (const config of Object.values(value.mcpServers || {})) {
    if (config && typeof config.url === 'string' && config.url.startsWith('[')) {
      const link = /^\[(https:\/\/[^\s\[\]]+)\]\((https:\/\/[^\s()]+)\)$/.exec(config.url);
      check(link && link[1] === link[2], '连接地址的显示文字与实际链接不一致，请核对配置。');
      config.url = link[2];
    }
  }
  return parseMcpConfig(JSON.stringify(value));
}

export async function readServerSourceConfig(projectRoot) {
  const directory = path.join(projectRoot, 'mcp 配置');
  try {
    const root = await fs.lstat(directory);
    check(root.isDirectory() && !root.isSymbolicLink(), '服务端配置目录不允许使用符号链接。');
    const names = (await fs.readdir(directory)).filter(name => /\.(json|md)$/i.test(name));
    check(names.length === 1, '服务端配置目录需保留且仅保留一个 JSON 或 Markdown 配置文件。');
    const file = await fs.open(path.join(directory, names[0]), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      check(stat.isFile() && stat.size <= 65536, '服务端配置必须是小于64 KiB的普通文件。');
      return parseSourceDocument(await file.readFile('utf8'));
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof Problem) throw error;
    throw new Problem(409, '没有可读取的服务端配置，请由部署负责人放置配置文件；无需在成员电脑配置。');
  }
}
