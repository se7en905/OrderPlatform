import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';
const scripts=await Promise.all(['workspace.js','shared-workspace.js'].map(p=>readFile(new URL('../'+p,import.meta.url),'utf8')));

function fixture(){
  const listeners=new Map(),revoked=[],created=[],info={textContent:''},status={textContent:''};
  let resumes=0,stops=0,liveImage=null,html='',currentRoute='workspace';
  const stage={clientWidth:1024,clientHeight:624,classList:{toggle(){}}};
  const dialog={open:false,showModal(){this.open=true},close(){this.open=false},contains:img=>img===liveImage,querySelectorAll:()=>liveImage?[liveImage]:[],querySelector:s=>s==='[data-shared-large]'?liveImage:s==='.shared-image-stage'?stage:s==='[data-large-info]'?info:status,
    get innerHTML(){return html},set innerHTML(value){html=value;liveImage=value?{naturalWidth:4000,naturalHeight:2000,style:{},attrs:{src:/src="([^"]+)"/.exec(value)[1]},matches:s=>s==='[data-shared-large]',removeAttribute(k){delete this.attrs[k]}}:null}};
  const context=createContext({state:{user:{id:'isolated-member'},projects:[]},route:()=>currentRoute,document:{addEventListener(type,fn){const list=listeners.get(type)||[];list.push(fn);listeners.set(type,list)}},$ :id=>id==='shared-image-dialog'?dialog:null,URL:{createObjectURL:file=>{created.push(file);return 'blob:isolated-large'},revokeObjectURL:url=>revoked.push(url)},escape:v=>String(v).replaceAll('"','&quot;').replaceAll('<','&lt;'),toast(){}});
  runInContext(scripts.join('\n')+'\nstartSharedGallery=()=>{globalThis.resume()};stopSharedGallery=()=>{globalThis.stop()};globalThis.b={workspaceState,sharedWorkspace,sharedImageViewer,openSharedImage,closeSharedImage,sharedLargeScale,leaveWorkspace};',Object.assign(context,{resume:()=>resumes++,stop:()=>stops++}));
  dialog.id='shared-image-dialog';const b=context.b;b.workspaceState.entries=[{shared:true,path:'作品/图.png',previewUrl:'/api/workspace/shared/image?file=isolated',file:{name:'图.png'}}];
  return {b,dialog,stage,info,status,revoked,created,context,get image(){return liveImage},emit(type,target=liveImage,more={}){for(const fn of listeners.get(type)||[])fn({target,preventDefault(){},...more})},setRoute:v=>currentRoute=v,resumes:()=>resumes,stops:()=>stops};
}

test('大图只使用当前已列出的图片，打开暂停背后预览；加载后适应窗口并支持原尺寸与缩放上限',()=>{
  const f=fixture();assert.throws(()=>f.b.openSharedImage('/任意路径/图.png'),/图片已变化/);f.b.openSharedImage('作品/图.png');assert.equal(f.dialog.open,true);assert.equal(f.stops(),1);assert.equal(f.image.attrs.src,'/api/workspace/shared/image?file=isolated');assert.match(f.dialog.innerHTML,/正在读取原图/);
  f.emit('load');assert.equal(f.image.style.width,'1000px');assert.equal(f.image.style.height,'500px');assert.match(f.info.textContent,/4000 × 2000/);
  f.b.sharedLargeScale(false,1);assert.equal(f.image.style.width,'4000px');assert.match(f.info.textContent,/100%/);
  f.b.sharedLargeScale(false,99);assert.equal(f.b.sharedImageViewer.scale,4);f.b.sharedLargeScale(false,0);assert.equal(f.b.sharedImageViewer.scale,.05);
});

test('关闭与Escape均移除大图src和内容，恢复目录浏览；迟到的加载事件不得恢复窗口',()=>{
  const f=fixture();f.b.openSharedImage('作品/图.png');const old=f.image;f.emit('cancel',f.dialog);assert.equal(f.dialog.open,false);assert.equal(f.dialog.innerHTML,'');assert.equal(old.attrs.src,undefined);assert.equal(f.resumes(),1);f.emit('load',old);assert.equal(f.dialog.innerHTML,'');
});

test('本机大图使用独立Blob地址，关闭立即释放，不借用服务器路径、不发送图片',()=>{
  const f=fixture(),file={name:'本机.png'};f.b.workspaceState.view='personal';f.b.workspaceState.entries=[{path:'本机/本机.png',file}];f.b.openSharedImage('本机/本机.png');assert.equal(f.image.attrs.src,'blob:isolated-large');assert.equal(f.created[0],file);f.b.closeSharedImage();assert.deepEqual(f.revoked,['blob:isolated-large']);assert.equal(f.b.sharedImageViewer.objectURL,'');
});

test('离开作品区即使交付正在进行，也要关闭大图而不提前清空交付引用',()=>{
  const f=fixture();f.b.openSharedImage('作品/图.png');const old=f.image,entries=f.b.workspaceState.entries;f.b.workspaceState.busy=true;f.setRoute('market');f.b.leaveWorkspace();assert.equal(f.dialog.open,false);assert.equal(old.attrs.src,undefined);assert.equal(f.resumes(),0);assert.equal(f.b.workspaceState.entries,entries);assert.equal(f.b.workspaceState.releaseWhenIdle,true);
});

test('原图读取失败明确告知且保留关闭入口；不支持对话框时不暂停原有预览',()=>{
  const f=fixture();f.b.openSharedImage('作品/图.png');f.emit('error');assert.match(f.status.textContent,/读取失败/);f.b.closeSharedImage(false);f.dialog.showModal=undefined;const stops=f.stops();assert.throws(()=>f.b.openSharedImage('作品/图.png'),/不支持/);assert.equal(f.stops(),stops);
});
