import path from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { releasePath, verifyRelease } from '../lib/release.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pointer = path.join(root, '.data/formal-release.json');

async function currentRelease() {
  let info;
  try { info = await lstat(pointer); }
  catch (error) { if (error.code === 'ENOENT') return { directory: root, manifest: null }; throw error; }
  if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077) throw new Error('发布指针权限不正确。');
  const { id } = JSON.parse(await readFile(pointer, 'utf8'));
  const directory = releasePath(root, id);
  return { directory, manifest: await verifyRelease(directory, id) };
}

try {
  const { directory, manifest } = await currentRelease();
  const { serveLocal } = await import(pathToFileURL(path.join(directory, 'scripts/local-service-runtime.mjs')));
  await serveLocal(root, directory, manifest);
} catch {
  console.error('本机部署未启动：发布副本或发布指针校验失败。');
  process.exitCode = 1;
}
