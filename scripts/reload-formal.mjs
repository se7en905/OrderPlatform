import { execFile } from 'node:child_process';
import { lstat, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { get as httpsGet } from 'node:https';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import { checkDeployment } from './check-deployment.mjs';
import { localGatewayConfig } from '../lib/local-gateway.mjs';
import { releasePath, stageRelease, verifyRelease } from '../lib/release.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const privateDir = path.join(root, '.data');
const service = `gui/${process.getuid()}/cn.orderplatform.local`;
const launchctl = '/bin/launchctl';

async function state() {
  const { stdout } = await run(launchctl, ['print', service], { timeout: 5000 });
  const lines = stdout.split('\n').map(line => line.trim());
  if (!lines.includes(`working directory = ${root}`) ||
      !lines.includes(path.join(root, 'scripts/serve-local.mjs')) ||
      !lines.includes(`--env-file-if-exists=${path.join(privateDir, 'local.env')}`)) {
    throw new Error('已登记的后台服务与本项目路径不匹配。');
  }
  return { running: lines.includes('state = running'), pid: lines.find(line => /^pid = \d+$/.test(line))?.slice(6) };
}

export function checkDatabase(dir) {
  const db = new DatabaseSync(path.join(dir, 'platform.sqlite'), { readOnly: true });
  try {
    const active = db.prepare(`SELECT
      EXISTS(SELECT 1 FROM jobs WHERE status IN ('PENDING','RUNNING')) OR
      EXISTS(SELECT 1 FROM projects WHERE status IN ('SUBMITTING','CLAIM_PENDING','RELEASE_PENDING')) OR
      EXISTS(SELECT 1 FROM delivery_batches WHERE status='SENDING') OR
      EXISTS(SELECT 1 FROM batch_images WHERE status='UPLOADING') OR
      EXISTS(SELECT 1 FROM folder_deliveries WHERE status='SENDING') OR
      EXISTS(SELECT 1 FROM source_feedback_sync WHERE state='reading') AS busy`).get();
    if (active.busy) throw new Error('检测到正在进行的承接、交付或来源读取。请等操作结束后再试。');
    if (db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').iterate().next().value) {
      throw new Error('数据库完整性检查未通过。');
    }
  } finally {
    db.close();
  }
}

async function deployment() {
  const envFile = path.join(privateDir, 'local.env');
  const stat = await lstat(envFile);
  if (!stat.isFile() || stat.mode & 0o077) throw new Error('正式环境配置应为仅属主可读写的普通文件。');
  const env = parseEnv(await readFile(envFile, 'utf8'));
  if (!checkDeployment(env).ok) throw new Error('正式部署配置检查未通过。');
  const configFile = env.ORDERPLATFORM_LOCAL_CONFIG || path.join(privateDir, 'local-deployment.json');
  const gateway = localGatewayConfig(JSON.parse(await readFile(path.resolve(root, configFile), 'utf8')));
  const present = new Set(Object.values(networkInterfaces()).flat().map(item => item.address));
  const origins = env.ORDERPLATFORM_PUBLIC_ORIGINS?.split(',').map(value => new URL(value.trim())) || [new URL(env.ORDERPLATFORM_PUBLIC_ORIGIN)];
  const available = origins.filter(origin => present.has(origin.hostname) && gateway.addresses.includes(origin.hostname) && Number(origin.port) === gateway.port);
  if (!available.length || !path.isAbsolute(env.NODE_EXTRA_CA_CERTS || '')) throw new Error('未找到可核验的已登记网卡或部署 CA。');
  return {
    ca: await readFile(env.NODE_EXTRA_CA_CERTS), available, offlineCount: origins.length - available.length,
    dir: path.resolve(root, env.ORDERPLATFORM_DATA_DIR || privateDir),
  };
}

function verifyOrigin(origin, ca) {
  return new Promise((resolve, reject) => {
    const url = new URL('/api/health', origin);
    const req = httpsGet(url, { ca, rejectUnauthorized: true, timeout: 2500, agent: false, headers: { 'X-OrderPlatform': '1' } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; if (text.length > 4096) req.destroy(new Error('健康检查响应过长')); });
      res.on('error', reject);
      res.on('end', () => {
        try {
          const value = JSON.parse(text);
          if (res.statusCode !== 200 || !value.ok || value.mode !== 'workbench') throw new Error('正式入口检查未通过');
          resolve(value);
        } catch (error) { reject(error); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('健康检查超时')));
    req.on('error', reject);
  });
}

async function installPointer(file, value){
  const temporary=path.join(path.dirname(file),`.formal-release-${randomUUID()}.tmp`);
  await writeFile(temporary,value,{mode:0o600,flag:'wx'});
  try{await rename(temporary,file);}finally{await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
}

async function waitForDrain(available,ca,allowLegacy){
  for(let attempt=0;attempt<20;attempt++){
    const states=await Promise.all(available.map(origin=>verifyOrigin(origin,ca)));
    if(states.some(value=>value.maintenance!==true)){
      if(allowLegacy&&states.every(value=>!Object.hasOwn(value,'maintenance')))return;
      throw new Error('当前进程未确认维护门禁。首次切换请先协调无操作时段，再在终端使用 --initialize。');
    }
    if(states.every(value=>!value.draining))return;
    await wait(1000);
  }
  throw new Error('仍有操作在收尾，本次未重载。');
}

async function main() {
  const options = process.argv.slice(2);
  const readOnly = options.length === 1 && options[0] === '--check';
  const initialize = options.length === 1 && options[0] === '--initialize';
  const rollbackId = options.length === 2 && options[0] === '--release' ? options[1] : null;
  if (options.length && !readOnly && !initialize && !rollbackId) throw new Error('参数不正确。');
  const { dir, ca, available, offlineCount } = await deployment();
  const before = await state();
  checkDatabase(dir);
  if (readOnly) {
    console.log(`配置与数据库检查通过。当前服务${before.running ? '正在运行' : '未运行'}。已连接 ${available.length} 个正式网段。`);
    return;
  }
  if (!process.stdin.isTTY) throw new Error('请在部署 Mac 的 Finder 中双击「重载正式入口.command」。');

  const lockPath = path.join(privateDir, '.formal-reload.lock');
  const pointerPath = path.join(privateDir, 'formal-release.json');
  const manifest=rollbackId
    ? await verifyRelease(releasePath(root,rollbackId),rollbackId)
    : (await stageRelease(root,path.join(root,'work/releases'))).manifest;
  let lock;
  try {
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('已有发布流程在执行，或上次异常退出。请核对本机服务状态。');
      throw error;
    }
    await waitForDrain(available,ca,initialize);
    checkDatabase(dir);
    console.log(`正在备份正式数据库及暂存作品，准备启动 ${manifest.id}…`);
    const env = { ...process.env, ORDERPLATFORM_DATA_DIR: dir, ORDERPLATFORM_BACKUP_DIR: path.join(root, 'work/backups') };
    let backup;
    try { backup = await run(process.execPath, [path.join(root, 'scripts/backup.mjs')], { cwd: root, env, timeout: 180000 }); }
    catch { throw new Error('备份失败，已停止重载。请检查本机磁盘空间和暂存副本。'); }
    console.log(backup.stdout.trim());
    const current = await state();
    if (current.pid !== before.pid) throw new Error('服务进程在确认期间发生变化，请重新检查后执行。');
    await waitForDrain(available,ca,initialize);
    checkDatabase(dir);
    let previousPointer;
    try{previousPointer=await readFile(pointerPath);}catch(error){if(error.code!=='ENOENT')throw error;}
    await installPointer(pointerPath,`${JSON.stringify({id:manifest.id})}\n`);
    try { await run(launchctl, ['kickstart', '-k', service], { timeout: 10000 }); }
    catch {
      const observed=await state().catch(()=>null);
      if(observed?.pid===current.pid){
        if(previousPointer)await installPointer(pointerPath,previousPointer);
        else await unlink(pointerPath);
      }
      throw new Error('系统未确认重载指令。请先核对服务状态、发布指针与日志，避免反复点击。');
    }
    console.log('正式入口正在重载，等待健康检查…');
    for (let retry = 0; retry < 24; retry++) {
      try {
        const next = await state();
        if (next.running && next.pid && next.pid !== current.pid) {
          const statuses=await Promise.all(available.map(origin => verifyOrigin(origin, ca)));
          if(statuses.some(value=>value.releaseId!==manifest.id||value.frontendDigest!==manifest.frontendDigest||value.maintenance!==true))throw new Error('入口发布编号或前端清单不一致。');
          console.log(`重载成功。已核验 ${available.map(origin => origin.origin).join('、')} 的发布 ${manifest.id}。`);
          if (offlineCount) console.log(`另有 ${offlineCount} 个网段本机未连接，接入相应网段后可验证。`);
          return;
        }
      } catch { /* 重载期间端口可能暂未可用，限时重试。 */ }
      await wait(1000);
    }
    throw new Error('已发出重载指令，但正式入口在检查时限内未全部恢复。请先查看服务状态和日志。');
  } finally {
    if (lock) { await lock.close(); await unlink(lockPath); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.code ? '本机检查未完成，请检查配置、权限或后台服务状态。' : error.message);
    process.exitCode = 1;
  });
}
