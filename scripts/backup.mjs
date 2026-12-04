import { DatabaseSync, backup } from 'node:sqlite';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const data=path.resolve(process.env.ORDERPLATFORM_DATA_DIR||path.join(root,'.data'));
const out=path.resolve(process.env.ORDERPLATFORM_BACKUP_DIR||path.join(root,'work/backups'));
await fs.access(path.join(data,'platform.sqlite'));
const target=path.join(out,`${new Date().toISOString().replaceAll(':','-')}-${randomUUID().slice(0,8)}`);
await fs.mkdir(target,{recursive:true,mode:0o700});await fs.mkdir(path.join(target,'assets'),{mode:0o700});
const source=new DatabaseSync(path.join(data,'platform.sqlite'),{readOnly:true});
try{await backup(source,path.join(target,'platform.sqlite'))}finally{source.close()}
await fs.chmod(path.join(target,'platform.sqlite'),0o600);
const snapshot=new DatabaseSync(path.join(target,'platform.sqlite'));
let assets;
try{
  snapshot.exec('PRAGMA foreign_keys=ON; DELETE FROM sessions;');
  const hasRetention=snapshot.prepare('PRAGMA table_info(assets)').all().some(column=>column.name==='local_copy');
  assets=snapshot.prepare(`SELECT storage,sha256 FROM assets${hasRetention?" WHERE local_copy='PRESENT'":''}`).all();
  const result=snapshot.prepare('PRAGMA integrity_check').get();
  if(result.integrity_check!=='ok')throw new Error('数据库快照检查未通过。');
}finally{snapshot.close()}
for(const asset of assets){
  if(!/^[0-9a-f-]{36}$/.test(asset.storage))throw new Error('作品索引不完整，请停止使用此备份。');
  let bytes;
  try{bytes=await fs.readFile(path.join(data,'assets',asset.storage))}
  catch(error){if(error.code==='ENOENT')throw new Error('备份期间原图副本发生变化，请等待交付完成后重新备份。');throw error}
  if(createHash('sha256').update(bytes).digest('hex')!==asset.sha256)throw new Error('作品校验未通过，请停止使用此备份。');
  await fs.writeFile(path.join(target,'assets',asset.storage),bytes,{flag:'wx',mode:0o600});
}
await fs.copyFile(path.join(data,'secrets.key'),path.join(target,'secrets.key'));await fs.chmod(path.join(target,'secrets.key'),0o600);
await fs.writeFile(path.join(target,'备份说明.txt'),`OrderPlatform 备份\n时间：${new Date().toISOString()}\n作品数量：${assets.length}\n包含数据库、已暂存作品及渠道密钥。会话已从备份中清除，恢复后需重新登录。\n恢复前停止接单平台，将此目录复制到一个新的数据目录，使用 ORDERPLATFORM_DATA_DIR 指向新目录启动；不要覆盖现有数据。\n备份含私人作品与密钥，应保管在受控存储，不能放入代码仓库或对外分享。\n`,{flag:'wx',mode:0o600});
console.log(`备份已完成：${target}\n已校验 ${assets.length} 个作品文件。`);
