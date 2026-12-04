import {test} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createSharedResourcesAPI} from '../lib/shared-resources.mjs';
import {check,Problem} from '../lib/store.mjs';

const admin={id:'isolated-admin',role:'admin'},member={id:'isolated-member',role:'member'};
async function fixture(t){
  const dir=await fs.mkdtemp(path.join(tmpdir(),'orderplatform-shared-errors-')),root=path.join(dir,'已挂载共享'),unmounted=path.join(dir,'未挂载共享');
  await fs.mkdir(root);await fs.writeFile(path.join(dir,'shared-resources.json'),JSON.stringify({roots:[{id:'art',label:'隔离共享',path:root},{id:'offline',label:'离线共享',path:unmounted}]}));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  let row={root_id:'art',relative_path:'',revision:'revision-one'},writes=0;
  const store={get:sql=>sql.includes('workspace_shared_directory')?row:sql.includes('max(sent_at)')?{lastSentAt:null}:undefined,atomic:fn=>fn(),run:()=>{writes++}};
  const api=await createSharedResourcesAPI({store,dataDir:dir,resourceRoot:root,send:(res,status,data)=>Object.assign(res,{status,data}),jsonBody:async req=>req.body,requireAdmin:u=>check(u.role==='admin','仅管理员可设置。',403),audit(){}});
  const call=async(url,u=admin,body)=>{const res={headersSent:false};await api({method:body?'PUT':'GET',body},res,new URL(url,'https://isolated.test'),u);return res};
  return {root,unmounted,call,writes:()=>writes,setRow:value=>{row={...row,...value}}};
}
const works='/api/workspace/shared/works?revision=revision-one';
function rejectsSafely(f,status,code,pattern){return error=>{
  assert.ok(error instanceof Problem);assert.equal(error.status,status);assert.equal(error.code,code);assert.match(error.message,pattern);
  assert.ok(!error.message.includes(f.root)&&!error.message.includes(f.unmounted));assert.match(error.message,/原预览保持不变/);return true;
}}

test('共享目录未登记与已登记但未挂载明确区分；失败不保存配置',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.call('/api/workspace/shared/config',admin,{path:'/not-registered/art'}),e=>e.status===403&&/尚未登记/.test(e.message));
  await assert.rejects(f.call('/api/workspace/shared/config',admin,{path:'offline:'}),rejectsSafely(f,409,'SHARED_PATH_UNAVAILABLE',/尚未挂载/));
  assert.equal(f.writes(),0);
  f.setRow({root_id:'offline'});
  await assert.rejects(f.call(works,member),rejectsSafely(f,409,'SHARED_PATH_UNAVAILABLE',/联系管理员/));
});

test('共享登录或服务权限错误按安全文案提示，不泄露系统错误或原始凭证',async t=>{
  const f=await fixture(t),realpath=fs.realpath;
  for(const code of ['EACCES','EPERM']){
    const mock=t.mock.method(fs,'realpath',async p=>{if(p===f.root)throw Object.assign(new Error(`private-path password=not-a-real-secret ${p}`),{code});return realpath(p)});
    await assert.rejects(f.call(works),rejectsSafely(f,403,'SHARED_ACCESS_DENIED',/系统|服务账号授权/));
    await assert.rejects(f.call(works,member),rejectsSafely(f,403,'SHARED_ACCESS_DENIED',/联系管理员/));
    mock.mock.restore();
  }
});

test('已挂载但无法列目录不能保存；修复权限后可直接重试',async t=>{
  const f=await fixture(t),mock=t.mock.method(fs,'opendir',async()=>{throw Object.assign(Error('权限不足'),{code:'EACCES'})});
  await assert.rejects(f.call('/api/workspace/shared/config',admin,{path:'art:'}),rejectsSafely(f,403,'SHARED_ACCESS_DENIED',/读取权限/));
  assert.equal(f.writes(),0);mock.mock.restore();
  assert.equal((await f.call('/api/workspace/shared/config',admin,{path:'art:'})).status,200);assert.equal(f.writes(),1);
});

test('共享网络断开和超时保留预览，可重试且不写数据',async t=>{
  const f=await fixture(t),realpath=fs.realpath;
  for(const code of ['ENOTCONN','ETIMEDOUT','EHOSTDOWN','EHOSTUNREACH','ENETDOWN','ENETUNREACH','ECONNRESET','ESTALE','EIO']){
    const mock=t.mock.method(fs,'realpath',async p=>{if(p===f.root)throw Object.assign(Error('上游原始错误'),{code});return realpath(p)});
    await assert.rejects(f.call(works),rejectsSafely(f,503,'SHARED_CONNECTION_UNAVAILABLE',/通过系统重新连接/));
    await assert.rejects(f.call(works,member),rejectsSafely(f,503,'SHARED_CONNECTION_UNAVAILABLE',/联系管理员/));mock.mock.restore();
  }
  assert.equal((await f.call(works)).status,200);assert.equal(f.writes(),0);
});

test('单个作品被移走不误报共享盘需要登录；意外程序错误不伪装成密码错误',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.call('/api/workspace/shared/images?revision=revision-one&work=已移走'),rejectsSafely(f,409,'SHARED_PATH_UNAVAILABLE',/作品目录已变化/));
  const mock=t.mock.method(fs,'realpath',async()=>{throw new TypeError('隔离程序错误')});
  await assert.rejects(f.call(works),rejectsSafely(f,500,'SHARED_READ_FAILED',/检查接单服务/));mock.mock.restore();
});

test('多图共享作品最多4路元数据读取，保持顺序及根范围，失败等待本批完成且不读取原图',async t=>{
  const f=await fixture(t),work=path.join(f.root,'多图');await fs.mkdir(work);
  for(let i=0;i<12;i++)await fs.writeFile(path.join(work,`${String(i).padStart(2,'0')}.png`),'isolated-metadata-only');
  let active=0,max=0,fail=false;const lstat=fs.lstat;
  const mock=t.mock.method(fs,'lstat',async p=>{if(!p.endsWith('.png'))return lstat(p);active++;max=Math.max(max,active);try{await new Promise(resolve=>setTimeout(resolve,5));if(fail&&p.endsWith('00.png'))throw Object.assign(Error('isolated-only'),{code:'EACCES'});return await lstat(p)}finally{active--}});
  const noBytes=t.mock.method(fs,'readFile',async()=>{throw Error('扫描不得读取原图')});
  const url='/api/workspace/shared/images?revision=revision-one&work='+encodeURIComponent('多图');
  const result=await f.call(url);assert.equal(result.data.images.length,12);assert.ok(max>1&&max<=4);assert.equal(active,0);
  assert.deepEqual(result.data.images.map(e=>e.file.name),Array.from({length:12},(_,i)=>`${String(i).padStart(2,'0')}.png`));
  fail=true;await assert.rejects(f.call(url),e=>e.status===403);assert.equal(active,0);
  noBytes.mock.restore();mock.mock.restore();assert.equal(f.writes(),0);
});

test('作品深度扫描繁忙时仍可读取交付文件夹，列表不递归且拒绝过期目录版本',async t=>{
  const f=await fixture(t);
  const work=path.join(f.root,'整包主题');
  await fs.mkdir(path.join(work,'子目录'),{recursive:true});
  await fs.mkdir(path.join(f.root,'.隐藏'));
  const realRoot=await fs.realpath(f.root),realWork=await fs.realpath(work);
  const opendir=fs.opendir;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let deepReads=0, rootReads=0;
  t.mock.method(fs,'opendir',async dir=>{
    if(dir===realWork){deepReads++;entered.resolve();await release.promise}
    if(dir===realRoot)rootReads++;
    return opendir(dir);
  });

  const deep=f.call('/api/workspace/shared/images?revision=revision-one&work='+encodeURIComponent('整包主题'),member);
  try{
    await entered.promise;
    await assert.rejects(f.call(works,member),error=>error.status===429);
    const endpoint='/api/workspace/shared/package-works?revision=revision-one';
    const [first,second]=await Promise.all([f.call(endpoint,member),f.call(endpoint,admin)]);
    assert.deepEqual(first.data,second.data);
    assert.deepEqual(first.data.works,[{name:'整包主题'}]);
    assert.equal(deepReads,1);
    assert.equal(rootReads,1);
    f.setRow({revision:'revision-two'});
    await assert.rejects(f.call(endpoint,member),error=>error.status===409);
  }finally{
    f.setRow({revision:'revision-one'});
    release.resolve();
    await deep;
  }
});
