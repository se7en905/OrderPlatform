import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const scripts=await Promise.all(['workspace.js','shared-workspace.js'].map(p=>readFile(new URL('../'+p,import.meta.url),'utf8')));
const file=(name,relative)=>({name,webkitRelativePath:relative,size:10,type:'image/png',arrayBuffer:async()=>new Uint8Array([1,2,3]).buffer});
function fixture(role='member'){
 const calls=[],focus=[],state={user:{id:'isolated-member',role},projects:[]};let revision='r1',defer=null,html='',made=0;
 const images=Array.from({length:53},(_,i)=>({path:`作品甲/目录${i%2}/层级/图片${i}.png`,file:{name:`图片${i}.png`,size:10,type:'image/png'},previewUrl:'/api/workspace/shared/image?revision=r1&file='+i}));
 const context=createContext({state,console,Error,Date,JSON,Blob,Set,Map,crypto:webcrypto,document:{addEventListener(){}},URL:{createObjectURL:()=>`blob:local-${++made}`,revokeObjectURL(){}},escape:v=>String(v??'').replaceAll('<','&lt;'),formatBytes:String,blank:()=>'',heading:()=>'',when:String,route:()=> 'workspace',toast(){},$:(id)=>({innerHTML:'',value:'隔离批次',scrollIntoView:()=>focus.push(id),focus(){}}),api:async url=>{calls.push(url);if(url.endsWith('/config'))return {configured:true,label:'共享目录',revision,relativePath:'',path:role==='admin'?'art:':undefined};if(url.includes('/works?'))return {works:[{name:'作品甲',cover:images[0]}],total:1,page:1,hasMore:false};if(url.includes('/images?')){if(defer)await defer;return {work:'作品甲',images}}throw Error('不允许访问此测试接口')},fetch:()=>{throw Error('预览元数据不应读取原图')}});
 runInContext(scripts.join('\n')+'\npaintWorkspace=()=>{globalThis.lastHTML=workspaceHTML()};globalThis.bridge={workspaceState,workspacePreviews,sharedWorkspace,workspaceSwitchView,workspaceHTML,workspaceApplyPath,workspaceAccept,workspaceFiltered,workspaceGrid,openSharedWork,loadSharedWorkspace,resetWorkspace};',context);
 return {b:context.bridge,state,calls,focus,made:()=>made,html:()=>context.lastHTML||html,setRevision:v=>{revision=v},deferImages:()=>{let resolve;defer=new Promise(r=>resolve=r);return resolve}};
}

test('作品区默认展示共享页；个人拖入与路径不混排，管理员配置默认收起且成员不可见',async()=>{
 const f=fixture('admin');await f.b.loadSharedWorkspace();const html=f.b.workspaceHTML();
 assert.match(html,/data-work-view="shared" aria-pressed="true"/);assert.match(html,/<details class="shared-settings" id="shared-settings" >/);assert.doesNotMatch(html,/id="workspace-dropzone"/);
 const member=fixture();await member.b.loadSharedWorkspace();assert.doesNotMatch(member.b.workspaceHTML(),/shared-path-form|shared-settings/);
 f.b.workspaceSwitchView('personal');const personal=f.b.workspaceHTML();assert.match(personal,/workspace-dropzone/);assert.match(personal,/本机文件夹路径/);assert.doesNotMatch(personal,/shared-path-form|data-shared-work/);
});

test('查看作品为纯目录浏览，所有图片按目录分组默认展开，不混入搜索或交付表单',async()=>{
 const f=fixture();await f.b.loadSharedWorkspace();const release=f.deferImages(),pending=f.b.openSharedWork('作品甲');
 assert.match(f.html(),/正在读取此作品及各级子目录/);assert.doesNotMatch(f.html(),/data-shared-work=/);assert.throws(()=>f.b.workspaceSwitchView('personal'),/稍候/);
 release();await pending;const html=f.b.workspaceHTML();assert.match(html,/共 53 张支持图片/);assert.match(html,/返回共享作品/);assert.doesNotMatch(html,/data-shared-work=|workspace-dropzone/);
 assert.equal((html.match(/class="workspace-thumb"/g)||[]).length,53);assert.doesNotMatch(html,/workspace-search|workspace-source|workspace-bulk|图片翻页|workspace-title|保存选图/);assert.match(html,/data-shared-folder="作品甲\/目录0" open/);assert.match(html,/data-shared-folder="作品甲\/目录1" open/);assert.doesNotMatch(html,/<img[^>]*\ssrc=/);assert.equal(f.made(),0);assert.ok(f.focus.includes('workspace-pages'));
 f.b.sharedWorkspace.collapsedFolders.add('作品甲/目录0');assert.match(f.b.workspaceHTML(),/data-shared-folder="作品甲\/目录0" >/);
});

test('共享与本机作品均进入来源任务交付，作品区不展示旧编号或独立回传',async()=>{
 const f=fixture();await f.b.loadSharedWorkspace();
 assert.match(f.b.workspaceHTML(),/选择任务交付/);
 assert.ok(f.b.workspaceHTML().includes(`#packages/${encodeURIComponent('作品甲')}`));
 await f.b.openSharedWork('作品甲');
 assert.match(f.b.workspaceHTML(),/选择任务交付/);
 await f.b.workspaceAccept([file('图.png','本机/风牌/图.png')]);
 const html=f.b.workspaceHTML();assert.match(html,/data-work-action="choose-task"/);
 assert.doesNotMatch(html,/workspace-source|保存选图编号|独立交付/);
});

test('切换共享作品与个人预览保留各自文件、筛选、分类、选图和标题，互不覆盖',async()=>{
 const f=fixture();await f.b.loadSharedWorkspace();await f.b.workspaceAccept([file('甲.png','本机/主题/甲.png'),file('乙.png','本机/展示/乙.png')]);
 const local=f.b.workspaceState.entries;f.b.workspaceState.checked.add(local[0].path);f.b.workspaceState.groups.set(local[0].path,'theme:winds');f.b.workspaceState.title='私人制作';
 await f.b.openSharedWork('作品甲');assert.equal(f.b.workspaceState.view,'shared');assert.equal(f.b.workspaceState.entries.length,53);assert.equal(f.b.workspaceState.checked.size,0);
 f.b.workspaceSwitchView('personal');assert.equal(f.b.workspaceState.entries,local);assert.equal(f.b.workspaceState.title,'私人制作');assert.equal(f.b.workspaceState.checked.size,1);assert.equal(f.b.workspaceState.groups.get(local[0].path),'theme:winds');
 assert.equal(f.b.workspaceFiltered().length,2);f.b.workspaceApplyPath('本机\\主题');assert.equal(f.b.workspaceFiltered().length,1);f.b.workspaceApplyPath('');assert.equal(f.b.workspaceFiltered().length,2);
 f.b.workspaceSwitchView('shared');assert.equal(f.b.workspaceState.entries.length,53);assert.equal(f.b.workspaceState.title,'作品甲');
});

test('完整Mac、Windows与共享路径只引导本机系统授权；不发送路径、不猜测同名目录，错误保留预览',async()=>{
 const f=fixture();await f.b.workspaceAccept([file('甲.png','本机/子目录/甲.png')]);const before=f.b.workspaceState.entries;
 for(const p of ['/Users/someone/本机','D:\\资源\\本机','\\\\server\\share\\本机']){assert.equal(f.b.workspaceApplyPath(p),true);assert.equal(f.b.workspaceState.entries,before);assert.equal(f.b.workspaceState.path,'');assert.match(f.b.workspaceState.pathGuide,/尚未授权/)}
 assert.equal(f.calls.length,0);assert.throws(()=>f.b.workspaceApplyPath('本机/不存在'),/原预览保持不变/);assert.throws(()=>f.b.workspaceApplyPath('../其他账号'),/原预览保持不变/);assert.equal(f.b.workspaceState.entries,before);
});

test('管理员改变共享位置只失效共享预览，不清除个人图片；切换账号则两边都释放',async()=>{
 const f=fixture();await f.b.loadSharedWorkspace();await f.b.workspaceAccept([file('私.png','本机/私.png')]);await f.b.openSharedWork('作品甲');f.b.workspaceSwitchView('personal');const before=f.b.workspaceState.entries;
 f.setRevision('r2');await f.b.loadSharedWorkspace(true);assert.equal(f.b.sharedWorkspace.openWork,'');assert.equal(f.b.workspaceState.entries,before);assert.equal(f.b.workspacePreviews.shared.entries.length,0);
 f.b.resetWorkspace();assert.equal(f.b.workspaceState.entries.length,0);assert.equal(f.b.workspacePreviews.personal.entries.length,0);assert.equal(f.b.workspacePreviews.shared.entries.length,0);
});

test('本机异步扫描途中切换账号，不把旧账号文件填入新会话，也不创建编号或上传',async()=>{
 const f=fixture();let giveFile;const pending=f.b.workspaceAccept({items:[{webkitGetAsEntry:()=>({name:'甲.png',isFile:true,file:resolve=>{giveFile=resolve}})}]});
 assert.equal(f.b.workspaceState.readingLocal,true);f.state.user={id:'another-member',role:'member'};f.b.resetWorkspace();giveFile(file('甲.png','甲.png'));
 await assert.rejects(pending,/账号已变化/);assert.equal(f.b.workspaceState.entries.length,0);assert.equal(f.b.workspacePreviews.personal.entries.length,0);assert.equal(f.calls.length,0);
});
