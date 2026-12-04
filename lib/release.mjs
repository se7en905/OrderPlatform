import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const frontendFiles = ['activity.js', 'app.css', 'app.js', 'index.html', 'log-management.js', 'package-delivery.js', 'shared-workspace.js', 'workspace.js'];
const libraries = ['batches', 'delivery-groups', 'feedback', 'images', 'local-gateway', 'log-management', 'mcp', 'platform', 'release', 'security', 'shared-resources', 'source-config', 'source-task-read', 'sso', 'store', 'zip'];
const scripts = ['backup', 'check-deployment', 'check-lan-entry', 'local-service-runtime', 'package', 'prepare-local-service', 'preview', 'reload-formal', 'serve-local'];
const tests = ['browser-activity', 'browser-auto-classification', 'browser-delivery-groups', 'browser-identity', 'browser-image-viewer', 'browser-preview-dimensions', 'browser-project-delivered-view', 'browser-project-lifecycle', 'browser-record-confirm', 'browser-resources', 'browser-shared-gallery', 'browser-shared-workspace', 'browser-workspace-views', 'browser-workspace', 'lan-entry', 'local-gateway', 'local-service', 'log-management', 'mcp-archive-transport', 'mcp-confirmation', 'platform', 'release', 'reload-formal', 'same-host-ports', 'shared-resources', 'source-config', 'sso-profiles', 'sso'];
const demo = ['主题图/山野青-主题延展', '主题图/海盐蓝-主题封面', '备用图/杏桃色-备用方案', '展示图/雾金-展示成品'];
const docs = ['ArtAI集栈-接单平台身份接入改动说明.md', 'ArtAI集栈-接单平台身份桥接参考.mjs', 'OrderPlatform-本机双网部署与仓库交接.md', 'OrderPlatform-真实来源接入落地回执.md', 'OrderPlatform-简化工作空间与独立作品交付回执.md'];
export const releaseFiles = [
  ...frontendFiles, ...libraries.map(name => `lib/${name}.mjs`), ...scripts.map(name => `scripts/${name}.mjs`),
  ...tests.map(name => `tests/${name}.test.mjs`), ...demo.map(name => `work/resource-root/demo/${name}.png`),
  ...docs.map(name => `outputs/${name}`), '.gitignore', 'AGENTS.md', 'README.md', 'package.json', 'server.mjs', '平台指南.html', '重载正式入口.command',
].sort();

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const releasePattern = /^\d+\.\d+\.\d+-[a-f0-9]{24}$/;

// 只读取显式允许的普通文件，并拒绝各层符号链接。
async function readReleaseFile(root, name) {
  const parts = name.split('/');
  let file = root;
  for (const [index, part] of parts.entries()) {
    file = path.join(file, part);
    const info = await lstat(file);
    if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) {
      throw new Error(`发布文件类型不正确：${name}`);
    }
  }
  return readFile(file);
}

export async function buildRelease(root, names=releaseFiles) {
  const contents = new Map();
  for (const name of names) contents.set(name, await readReleaseFile(root, name));
  const { version } = JSON.parse(contents.get('package.json'));
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('发布版本格式不正确。');
  const files = [...contents].map(([name, bytes]) => [name, sha256(bytes)]);
  const frontendDigest = sha256(JSON.stringify(files.filter(([name]) => frontendFiles.includes(name))));
  const id = `${version}-${sha256(JSON.stringify(files)).slice(0, 24)}`;
  return { contents, manifest: { id, version, frontendDigest, files } };
}

export async function verifyRelease(directory, id) {
  if (!releasePattern.test(id) || !(await lstat(directory)).isDirectory()) throw new Error('发布目录无效。');
  const expected = JSON.parse(await readReleaseFile(directory, 'release-manifest.json'));
  const names=expected.files?.map(entry=>entry[0]);
  if(!names?.length||names.length>500||new Set(names).size!==names.length||!names.every(name=>typeof name==='string'&&name.split('/').every(part=>part&&!part.startsWith('.')&&!/[\\\r\n\0]/.test(part))||name==='.gitignore')||!['package.json','scripts/local-service-runtime.mjs',...frontendFiles].every(name=>names.includes(name)))throw new Error('发布清单无效。');
  const { manifest } = await buildRelease(directory,names);
  if (manifest.id !== id || JSON.stringify(expected) !== JSON.stringify(manifest)) throw new Error('发布清单校验失败。');
  return manifest;
}

export async function stageRelease(root, parent) {
  const { contents, manifest } = await buildRelease(root);
  const directory = path.join(parent, manifest.id);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  try {
    await verifyRelease(directory, manifest.id);
    return { directory, manifest };
  } catch (error) {
    if (error.code !== 'ENOENT' || await lstat(directory).then(() => true, () => false)) throw error;
  }
  const temporary = await mkdtemp(path.join(parent, '.staging-'));
  for (const [name, bytes] of contents) {
    const target = path.join(temporary, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: 'wx', mode: name.endsWith('.command') ? 0o500 : 0o400 });
  }
  await writeFile(path.join(temporary, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o400 });
  try { await rename(temporary, directory); }
  catch (error) { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
  await verifyRelease(directory, manifest.id);
  return { directory, manifest };
}

export function releasePath(root, id) {
  if (!releasePattern.test(id)) throw new Error('发布编号无效。');
  return path.join(root, 'work/releases', id);
}
