import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';
const scripts=await Promise.all(['workspace.js','shared-workspace.js'].map(p=>readFile(new URL('../'+p,import.meta.url),'utf8')));
function fixture(){
 const events=new Map(),observers=[],revoked=[],requests=[];let currentRoute='workspace',pendingAPI=null;const status={textContent:''};
 const root={querySelectorAll:()=>images,contains:target=>target===folder||images.some(img=>[img,img.card,img.retry].includes(target))};
 const folder={tagName:'DETAILS',open:true,dataset:{sharedFolder:'作品/子目录'},parentElement:root,matches:s=>s==='[data-shared-folder]',querySelectorAll:()=>images};
 const images=Array.from({length:80},(_,i)=>{
  const frame={dataset:{}},feedback={textContent:''},retry={hidden:true},dimensions={textContent:'',hidden:true,removeAttribute(key){delete this[key]}};
  const card={querySelector:s=>s==='.shared-image-frame'?frame:s==='[data-image-feedback]'?feedback:s==='[data-shared-retry]'?retry:s==='[data-preview-dimensions]'?dimensions:img};
  const img={dataset:{sharedImage:`作品/子目录/${i}.png`,src:`/api/workspace/shared/image?file=${i}`},naturalWidth:2000,naturalHeight:1000,parentElement:folder,attrs:{},card,retry,frame,feedback,dimensions,matches:s=>s==='[data-shared-image]'||s==='[data-preview-image]',closest:()=>card,hasAttribute:s=>s==='data-shared-image'||Object.hasOwn(img.attrs,s),getAttribute:k=>img.attrs[k]||null,getBoundingClientRect:()=>({top:100,bottom:310}),setAttribute(k,v){this.attrs[k]=v},removeAttribute(k){delete this.attrs[k]}};
  retry.closest=()=>card;return img;
 });
 class Observer{constructor(callback){this.callback=callback;this.disconnected=false;observers.push(this)}observe(){}disconnect(){this.disconnected=true}fire(entries){this.callback(entries)}}
 const context=createContext({AbortController,console,Error,Date,JSON,Blob,Set,Map,document:{hidden:false,addEventListener(type,callback){const list=events.get(type)||[];list.push(callback);events.set(type,list)}},IntersectionObserver:Observer,state:{user:{id:'isolated-member',role:'member'},projects:[]},URL:{createObjectURL:()=>'',revokeObjectURL:url=>revoked.push(url)},route:()=>currentRoute,escape:String,heading:()=>'',blank:()=>'',formatBytes:String,when:String,$:id=>id==='shared-folder-gallery'?root:id==='shared-gallery-status'?status:id==='workspace-view-panel'?{querySelectorAll:()=>images}:{innerHTML:''},api:async url=>{requests.push(url);if(pendingAPI)return await pendingAPI;throw Error('纯预览不应写入平台')},toast(){}});
 runInContext(scripts.join('\n')+'\nconst realPaint=paintWorkspace;paintWorkspace=()=>{};globalThis.b={workspaceState,workspacePreviews,sharedWorkspace,sharedGallery,startSharedGallery,stopSharedGallery,leaveWorkspace,realPaint,loadSharedWorkspace};',context);
 const b=context.b;b.workspaceState.entries=images.map(img=>({path:img.dataset.sharedImage}));b.sharedWorkspace.openWork='作品';
 const emit=(type,target)=>{for(const callback of events.get(type)||[])callback({target})};
 return {b,images,root,folder,status,revoked,requests,observers,emit,setRoute:value=>{currentRoute=value},deferAPI:()=>{let complete;pendingAPI=new Promise(resolve=>complete=resolve);return complete},visible:()=>observers.at(-1).fire(images.map(target=>({target,isIntersecting:true})))};
}

test('全部图片占位不预取原图；最多4路加载、48个带src预览，滚动与停止均释放',()=>{
 const f=fixture();f.b.startSharedGallery();assert.equal(f.images.filter(img=>img.attrs.src).length,0);f.visible();assert.equal(f.b.sharedGallery.loading.size,4);
 for(let i=0;i<80;i++){const next=[...f.b.sharedGallery.loading][0];if(!next)break;f.emit('load',next);assert.ok(f.b.sharedGallery.loading.size<=4);assert.ok(f.b.sharedGallery.active.size<=48)}
 assert.equal(f.b.sharedGallery.active.size,48);assert.equal(f.b.sharedGallery.loaded.size,48);assert.match(f.status.textContent,/本轮已显示 48 张/);
 f.observers.at(-1).fire(f.images.map((target,i)=>({target,isIntersecting:i>=48})));assert.equal(f.images.slice(0,48).filter(img=>img.attrs.src).length,0);assert.equal(f.b.sharedGallery.loading.size,4);
 f.b.stopSharedGallery();assert.equal(f.b.sharedGallery.root,null);assert.equal(f.b.sharedGallery.active.size,0);assert.equal(f.images.filter(img=>img.attrs.src).length,0);assert.equal(f.observers.at(-1).disconnected,true);assert.equal(f.requests.length,0);
});

test('收起目录立即移除其中的src与加载队列，重新展开可重新读取；失败有明确提示与单图重试',()=>{
 const f=fixture();f.b.startSharedGallery();f.visible();const img=[...f.b.sharedGallery.loading][0];f.emit('error',img);assert.equal(img.frame.dataset.phase,'error');assert.equal(img.retry.hidden,false);assert.match(f.status.textContent,/读取失败/);
 f.emit('click',{closest:selector=>selector==='[data-shared-retry]'?img.retry:null});assert.equal(f.b.sharedGallery.failed.size,0);
 f.folder.open=false;f.emit('toggle',f.folder);assert.equal(f.b.sharedGallery.active.size,0);assert.equal(f.b.sharedGallery.loading.size,0);assert.equal(f.images.filter(image=>image.attrs.src).length,0);assert.equal(f.b.sharedWorkspace.collapsedFolders.has('作品/子目录'),true);
 f.folder.open=true;f.emit('toggle',f.folder);assert.equal(f.b.sharedGallery.loading.size,4);assert.equal(f.b.sharedWorkspace.collapsedFolders.has('作品/子目录'),false);
});

test('离开作品区取消未完成请求、释放两侧文件引用和Blob地址，不改编号回执或调用外部接口',()=>{
 const f=fixture(),controller=new AbortController();f.b.sharedWorkspace.imageController=controller;f.b.workspaceState.urls.add('blob:isolated');f.b.workspacePreviews.personal.entries=[{file:{name:'本机.png'}}];f.b.startSharedGallery();f.visible();
 f.setRoute('market');f.b.leaveWorkspace();assert.equal(controller.signal.aborted,true);assert.equal(f.b.workspaceState.entries.length,0);assert.equal(f.b.workspacePreviews.personal.entries.length,0);assert.equal(f.b.sharedWorkspace.works.length,0);assert.equal(f.b.sharedWorkspace.openWork,'');assert.deepEqual(f.revoked,['blob:isolated']);assert.equal(f.requests.length,0);
});

test('已经明确确认的交付不被导航中途清空原图，完成后再释放；迟到的图片事件不能回填',()=>{
 const f=fixture();f.b.startSharedGallery();f.visible();const img=[...f.b.sharedGallery.loading][0],before=f.b.workspaceState.entries;
 f.b.workspaceState.busy=true;f.setRoute('market');f.b.leaveWorkspace();assert.equal(f.b.workspaceState.entries,before);assert.equal(f.b.workspaceState.releaseWhenIdle,true);assert.equal(f.images.filter(image=>image.attrs.src).length,0);
 f.b.workspaceState.busy=false;f.b.realPaint();assert.equal(f.b.workspaceState.entries.length,0);f.emit('load',img);assert.equal(f.b.sharedGallery.active.size,0);assert.equal(f.b.sharedGallery.loaded.size,0);
});

test('离开后未完成的目录响应不得恢复已清理的目录或图片',async()=>{
 const f=fixture(),complete=f.deferAPI(),configCall=f.b.loadSharedWorkspace();assert.equal(f.requests.length,1);
 f.b.leaveWorkspace();complete({configured:true,revision:'late',label:'迟到目录'});await configCall;assert.equal(f.b.sharedWorkspace.config,null);assert.equal(f.b.workspaceState.entries.length,0);assert.equal(f.requests.length,1);
});

test('共享图仅在活动预览读取成功后显示原图宽高，收起和离开清空尺寸，迟到事件不恢复',()=>{
 const f=fixture();f.b.startSharedGallery();f.visible();const img=[...f.b.sharedGallery.loading][0];assert.equal(img.dimensions.hidden,true);f.emit('load',img);assert.equal(img.dimensions.textContent,'2000 × 1000 px');assert.equal(img.dimensions.hidden,false);
 f.folder.open=false;f.emit('toggle',f.folder);assert.equal(img.dimensions.hidden,true);assert.equal(img.dimensions.textContent,'');f.emit('load',img);assert.equal(img.dimensions.hidden,true);
 f.folder.open=true;f.emit('toggle',f.folder);f.emit('load',img);assert.equal(img.dimensions.hidden,false);f.b.stopSharedGallery();assert.equal(img.dimensions.hidden,true);f.emit('load',img);assert.equal(img.dimensions.hidden,true);assert.equal(f.requests.length,0);
});
