import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const workspace=await readFile(new URL('../workspace.js',import.meta.url),'utf8'),shared=await readFile(new URL('../shared-workspace.js',import.meta.url),'utf8');
function fixture(){
 let filesRead=0,made=0,fail=false;const calls=[],png=new Uint8Array([1,2,3]),entries=[{path:'作品甲/主题.png',file:{name:'主题.png',size:3,type:'image/png'},previewUrl:'/api/workspace/shared/image?revision=r1&file=art.png&version=3:1'}];
 const context=createContext({Error,Date,JSON,Blob,Set,Map,crypto:webcrypto,state:{user:{id:'member',role:'member'},projects:[]},document:{addEventListener(){}},URL:{createObjectURL(){made++;return 'blob:test'},revokeObjectURL(){}},escape:String,formatBytes:String,blank:()=>'',heading:()=>'',when:String,route:()=> 'workspace',toast(){},$:()=>({value:'作品甲',innerHTML:''}),api:async(url)=>{calls.push(url);if(fail)throw Error('共享盘已断开');if(url.endsWith('/config'))return {configured:true,label:'测试共享',revision:'r1',relativePath:'',canManage:false};if(url.includes('/works?'))return {works:[{name:'作品甲',cover:entries[0]}],total:1,page:1,hasMore:false};if(url.includes('/images?'))return {images:entries,work:'作品甲'};throw Error('未批准的测试接口')},fetch:async()=>{filesRead++;return {ok:true,blob:async()=>new Blob([png],{type:'image/png'})}}});
 runInContext(workspace+'\n'+shared+'\npaintWorkspace=()=>{};globalThis.bridge={sharedWorkspace,workspaceState,loadSharedWorkspace,sharedWorkspacePanel,openSharedWork,workspaceImageFile,workspaceGrid,workspaceHash,resetWorkspace};',context);return {b:context.bridge,calls,filesRead:()=>filesRead,made:()=>made,setFail:()=>{fail=true}};
}
test('共享作品进入页面只查元数据，不读取原图；按作品名称分组、打开后沿用分页选图与编号哈希',async()=>{
 const f=fixture();await f.b.loadSharedWorkspace();assert.equal(f.filesRead(),0);const html=f.b.sharedWorkspacePanel();assert.match(html,/作品甲/);assert.doesNotMatch(html,/<form id="shared-path-form"/);assert.match(html,/loading="lazy"/);
 await f.b.openSharedWork('作品甲');assert.equal(f.b.workspaceState.title,'作品甲');assert.equal(f.b.workspaceState.entries.length,1);assert.equal(f.filesRead(),0);
 const grid=f.b.workspaceGrid();assert.match(grid,/\/api\/workspace\/shared\/image/);assert.equal(f.made(),0);
 const hash=await f.b.workspaceHash(f.b.workspaceState.entries[0]);assert.match(hash,/^[a-f0-9]{64}$/);assert.equal(f.filesRead(),1);assert.equal(f.b.workspaceState.hashes.size,1);assert.equal(f.b.workspaceState.entries[0].file.arrayBuffer,undefined);
 f.b.resetWorkspace();assert.equal(f.b.workspaceState.entries.length,0);assert.equal(f.b.sharedWorkspace.config,null);
});
test('共享盘断开或读取失败保留已有作品；不自动调用上传和任务更新接口',async()=>{
 const f=fixture();await f.b.loadSharedWorkspace();await f.b.openSharedWork('作品甲');const before=f.b.workspaceState.entries;
 f.setFail();await assert.rejects(f.b.openSharedWork('作品乙'),/断开/);assert.equal(f.b.workspaceState.entries,before);assert.equal(f.b.sharedWorkspace.busy,false);assert.ok(f.calls.every(u=>!u.includes('/batches')&&!u.includes('/upload')));
});
test('管理员共享目录说明明确系统登录与平台密码边界，不显示密码输入框',()=>{
 const context=createContext({state:{user:{id:'admin',role:'admin'}},document:{addEventListener(){}},workspaceState:{busy:false,entries:[]},escape:String});
 runInContext(shared+'\nglobalThis.panel=sharedWorkspacePanel;',context);const html=context.panel();
 assert.match(html,/部署接单平台的电脑/);assert.match(html,/平台不接收共享盘密码/);assert.doesNotMatch(html,/type="password"/);
});
