/* 共享作品只读展示；本机预览与其分开保留，不写原图、不后台轮询。 */
const sharedWorkspace={config:null,works:[],page:1,total:0,hasMore:false,loaded:false,busy:false,message:'',openWork:'',loadingWork:'',settingsOpen:false,request:0,imageRequest:0,mode:'browse',collapsedFolders:new Set(),listController:null,imageController:null};
function resetSharedWorkspace(){if(typeof closeSharedImage==='function')closeSharedImage(false);sharedWorkspace.listController?.abort();sharedWorkspace.imageController?.abort();++sharedWorkspace.request;++sharedWorkspace.imageRequest;Object.assign(sharedWorkspace,{config:null,works:[],page:1,total:0,hasMore:false,loaded:false,busy:false,message:'',openWork:'',loadingWork:'',settingsOpen:false,mode:'browse',collapsedFolders:new Set(),listController:null,imageController:null})}
async function loadSharedWorkspace(force=false){
  const s=sharedWorkspace,actor=state.user?.id,request=++s.request;s.listController?.abort();const controller=typeof AbortController==='undefined'?null:new AbortController();s.listController=controller;
  try{
    const config=await api('/api/workspace/shared/config',{signal:controller?.signal});if(state.user?.id!==actor||s.request!==request)return;
    const changed=s.config?.revision!==config.revision;
    if(s.config&&changed){s.openWork='';if(typeof workspaceInvalidateShared==='function')workspaceInvalidateShared()}
    s.config=config;
    if(config.configured&&(!s.loaded||changed||force)){
      const page=changed?1:s.page,data=await api(`/api/workspace/shared/works?revision=${encodeURIComponent(config.revision)}&page=${page}`,{signal:controller?.signal});
      if(state.user?.id!==actor||s.request!==request)return;Object.assign(s,{works:data.works,total:data.total,page:data.page,hasMore:data.hasMore,loaded:true,message:''});
    }else if(!config.configured)Object.assign(s,{works:[],loaded:false,total:0});
  }catch(e){if(e.name!=='AbortError'&&state.user?.id===actor&&s.request===request)s.message=e.message}finally{if(s.listController===controller)s.listController=null}
}
function sharedWorkspacePanel(){
  const s=sharedWorkspace,c=s.config,w=workspaceState,work=s.loadingWork||s.openWork;
  const key=JSON.stringify([c?.revision,s.page,s.loaded,s.message,s.busy,w.busy,s.openWork,s.loadingWork,s.settingsOpen,s.mode,w.entries.length]);
  if(work)return `<section class="panel shared-workspace" id="shared-workspace-panel" data-view-key="${escape(key)}"><div class="section-heading"><div><button type="button" class="text-button" data-shared-action="back">← 返回共享作品</button><h2>${escape(work)}</h2><p class="detail-copy">${s.loadingWork?'正在读取此作品及各级子目录的图片…':`共 ${w.entries.length} 张支持图片，按原子目录分组，默认展开；图片完整显示，不裁剪。`}</p></div><a class="btn secondary" href="#packages/${escape(encodeURIComponent(work))}">选择任务交付</a></div>${s.message?`<p role="alert">${escape(s.message)}</p>`:''}${s.loadingWork?'<p class="shared-loading" role="status">正在读取目录信息，请稍候。可以返回列表取消本次预览。</p>':''}</section>`;
  return `<section class="panel shared-workspace" id="shared-workspace-panel" data-view-key="${escape(key)}"><div class="section-heading"><div><h2>共享作品</h2><p class="detail-copy">选择作品文件夹，按子目录查看图片。</p></div><button class="btn secondary" data-shared-action="refresh" ${s.busy?'disabled':''}>重新读取目录</button></div>
    ${state.user?.role==='admin'?`<details class="shared-settings" id="shared-settings" ${s.settingsOpen?'open':''}><summary>共享目录设置（仅管理员）</summary><form id="shared-path-form" class="shared-path-form"><label class="field"><span>固定共享盘路径</span><input name="path" value="${escape(c?.path||'')}" placeholder="填写已登记的共享路径或根目录标识:子目录" maxlength="1000" required><small>需先在部署接单平台的电脑上通过系统登录并挂载共享盘，再登记精确目录；平台不接收共享盘密码，成员无需重复登录共享盘。支持已登记的 Mac 路径、Windows 共享路径及其别名。保存后向本平台获准成员共享展示，请勿选择含私人资料的目录。</small></label><button class="btn secondary" ${s.busy?'disabled':''}>保存并读取</button></form></details>`:''}
    <p role="status">${escape(s.busy?'正在读取共享目录…':s.message||(!c?.configured?'尚未设置共享作品目录，请管理员设置。':`${c.label}${c.relativePath?' / '+c.relativePath:''} · ${s.total} 个作品文件夹`))}</p>
    <div class="grid resource-grid">${s.works.map(work=>`<article class="asset-card shared-work-card" data-preview-card>${work.cover?`<img class="workspace-thumb" data-preview-image src="${escape(work.cover.previewUrl)}" loading="lazy" decoding="async" referrerpolicy="same-origin" alt="${escape(work.name)}">`:'<div class="shared-empty-cover">暂无可预览图片</div>'}<div class="asset-info"><div class="preview-caption"><h3 title="${escape(work.name)}">${escape(work.name)}</h3>${previewDimensionsHTML()}</div><div class="shared-work-actions"><button class="btn secondary" data-shared-work="${escape(work.name)}" ${s.busy||w.busy?'disabled':''}>查看作品图片</button><a class="text-button" href="#packages/${escape(encodeURIComponent(work.name))}">选择任务交付</a></div></div></article>`).join('')}</div>
    ${s.total?`<div class="footer-actions"><button class="btn secondary" data-shared-action="previous" ${s.page===1||s.busy?'disabled':''}>上一页作品</button><span>第 ${s.page} 页 · 每页最多24个作品</span><button class="btn secondary" data-shared-action="next" ${!s.hasMore||s.busy?'disabled':''}>下一页作品</button></div>`:''}
    <details class="workspace-path-options"><summary>图片格式与读取说明</summary><small>支持 PNG、JPEG、WebP、GIF、AVIF，单图不超过 50 MiB。预览按需读取，不生成或保存缩略图；目录内容改变后可重新读取。</small></details></section>`;
}
function paintSharedWorkspaceContent(html){
  // 保留未变化的共享封面，避免选图/编号操作重复读取所有封面。
  const old=$('shared-workspace-panel'),template=document.createElement('template');template.innerHTML=html;
  const next=template.content.querySelector('#shared-workspace-panel');
  if(old&&next&&old.dataset.viewKey===next.dataset.viewKey)next.replaceWith(old);
  $('main-content').replaceChildren(template.content);
}
async function openSharedWork(name,mode='browse'){
  const s=sharedWorkspace,w=workspaceState,actor=state.user?.id,revision=s.config?.revision;
  if(workspaceReading())throw Error('正在处理作品，请稍候。');workspaceSwitchView('shared',false);
  s.imageController?.abort();const controller=typeof AbortController==='undefined'?null:new AbortController();s.imageController=controller;s.mode=mode==='organize'?'organize':'browse';s.collapsedFolders=new Set();const request=++s.imageRequest;s.loadingWork=name;s.message='';s.busy=true;paintWorkspace();workspaceFocusView();
  try{
    const data=await api(`/api/workspace/shared/images?revision=${encodeURIComponent(revision)}&work=${encodeURIComponent(name)}`,{signal:controller?.signal});
    if(state.user?.id!==actor||s.config?.revision!==revision||s.imageRequest!==request)throw Error('账号或共享位置已变化，请重新读取。');
    if(data.work!==name)throw Error('作品返回内容不匹配，请重新读取。');
    if(!data.images.length)throw Error('该作品文件夹没有支持的图片，原预览保持不变。');
    workspaceReleaseURLs();w.entries=data.images.map(entry=>({...entry,shared:true}));w.checked.clear();w.groups.clear();w.groupHints.clear();w.onlyPending=false;w.hashes.clear();w.path='';w.pathInput='';w.query='';w.page=0;w.root=name;w.title=name;workspaceApplyAutoGroups();s.openWork=name;w.message=`共享作品「${name}」已载入，图片仍在共享盘，尚未上传。`;
  }catch(e){if(e.name==='AbortError')return;if(state.user?.id===actor&&s.imageRequest===request)s.message=e.message;throw e}
  finally{if(state.user?.id===actor&&s.imageRequest===request){s.busy=false;s.loadingWork='';s.imageController=null;paintWorkspace();workspaceFocusView()}}
}
async function workspaceImageFile(entry){
  if(!entry.shared)return entry.file;
  const actor=state.user?.id,response=await fetch(entry.previewUrl,{credentials:'same-origin',cache:'no-store',headers:{'X-OrderPlatform':'1'}});
  if(!response.ok){if(response.status===401)await api('/api/session');throw Error('共享图片不可读取或已变化，请重新读取作品后核对。')}
  const blob=await response.blob();if(state.user?.id!==actor)throw Error('账号已变化，停止读取图片。');
  if(blob.size!==entry.file.size||blob.size>50*1024*1024)throw Error('图片大小已变化，请重新读取作品。');return blob;
}
document.addEventListener('toggle',event=>{if(event.target.id==='shared-settings')sharedWorkspace.settingsOpen=event.target.open},true);
document.addEventListener('submit',event=>{
  if(event.target.id!=='shared-path-form')return;event.preventDefault();const s=sharedWorkspace;if(workspaceReading())return;
  const value=new FormData(event.target).get('path'),actor=state.user?.id;s.busy=true;
  void api('/api/workspace/shared/config',{method:'PUT',body:{path:value}}).then(async()=>{if(state.user?.id!==actor)return;s.loaded=false;s.page=1;await loadSharedWorkspace(true);if(!s.message)s.settingsOpen=false}).catch(e=>{if(state.user?.id===actor)s.message=e.message}).finally(()=>{if(state.user?.id!==actor)return;s.busy=false;paintWorkspace()});
});
document.addEventListener('click',event=>{
  const button=event.target.closest('[data-shared-action],[data-shared-work]');if(!button||!state.user)return;const s=sharedWorkspace;
  if(button.dataset.sharedAction==='back'&&!workspaceState.busy){s.imageController?.abort();s.imageController=null;++s.imageRequest;s.openWork='';s.loadingWork='';s.busy=false;s.message='';if(typeof stopSharedGallery==='function')stopSharedGallery();workspaceReleaseURLs();paintWorkspace();workspaceFocusView();return}
  if(workspaceReading())return;
  if(button.hasAttribute('data-shared-work')){const actor=state.user.id;void openSharedWork(button.dataset.sharedWork,button.dataset.sharedMode).catch(e=>{if(state.user?.id!==actor)return;s.message=e.message;paintWorkspace()});return}
  if(button.dataset.sharedAction==='previous')s.page=Math.max(1,s.page-1);if(button.dataset.sharedAction==='next'&&s.hasMore)s.page++;
  s.busy=true;paintWorkspace();void loadSharedWorkspace(true).finally(()=>{s.busy=false;paintWorkspace()});
});

// 纯浏览按真实目录树呈现；DOM可包含全部文件占位，原图仅在可视范围读取。
function sharedFolderGalleryHTML(){
  const s=sharedWorkspace,w=workspaceState,root={key:s.openWork,name:s.openWork,images:[],children:new Map(),count:0};
  for(const entry of w.entries){const parts=entry.path.split('/');if(parts[0]!==s.openWork)continue;let node=root;node.count++;for(const part of parts.slice(1,-1)){if(!node.children.has(part))node.children.set(part,{key:node.key+'/'+part,name:part,images:[],children:new Map(),count:0});node=node.children.get(part);node.count++}node.images.push(entry)}
  const card=entry=>`<figure class="shared-gallery-card" data-shared-card data-preview-card><button type="button" class="shared-image-frame shared-zoom-trigger" data-shared-zoom="${escape(entry.path)}" aria-label="查看大图：${escape(entry.file.name)}" data-phase="idle"><img class="workspace-thumb" data-preview-image data-shared-image="${escape(entry.path)}" data-src="${escape(entry.previewUrl)}" alt="${escape(entry.file.name)}" decoding="async"><span class="shared-image-feedback" data-image-feedback>滚动到此处时读取</span></button><figcaption class="preview-caption"><span>${escape(entry.file.name)}</span>${previewDimensionsHTML()}</figcaption><button class="text-button" data-shared-retry hidden>重新读取图片</button></figure>`;
  const folder=node=>`<details class="shared-folder" data-shared-folder="${escape(node.key)}" ${s.collapsedFolders.has(node.key)?'':'open'}><summary><span>${escape(node.name)}</span><small>${node.count} 张图片</small></summary><div class="shared-folder-content">${node.images.length?`<div class="grid resource-grid">${node.images.map(card).join('')}</div>`:''}${[...node.children.values()].map(folder).join('')}</div></details>`;
  return `<section class="panel shared-gallery-panel"><p class="shared-gallery-status" id="shared-gallery-status" role="status" aria-live="polite">目录已读取：${w.entries.length} 张图片。预览按滚动位置加载，收起目录可释放其中的图片。</p><div id="shared-folder-gallery">${root.images.length?folder(root):[...root.children.values()].map(folder).join('')}</div></section>`;
}
const sharedGallery={root:null,observer:null,near:new Set(),active:new Set(),loading:new Set(),loaded:new Set(),failed:new Set(),epoch:0,frame:0,fallback:null};
function galleryOpen(img){for(let p=img.parentElement;p&&p!==sharedGallery.root;p=p.parentElement)if(p.tagName==='DETAILS'&&!p.open)return false;return true}
function galleryPhase(img,phase){const card=img.closest('[data-shared-card]');if(!card)return;const frame=card.querySelector('.shared-image-frame');frame.dataset.phase=phase;const text=card.querySelector('[data-image-feedback]');if(text)text.textContent={idle:'滚动到此处时读取',loading:'正在读取图片…',ready:'',error:'图片读取失败，可重试'}[phase];const retry=card.querySelector('[data-shared-retry]');if(retry)retry.hidden=phase!=='error'}
function galleryRelease(img){sharedGallery.active.delete(img);sharedGallery.loading.delete(img);sharedGallery.failed.delete(img.dataset.sharedImage);img.removeAttribute('src');resetPreviewDimensions(img);galleryPhase(img,'idle')}
function galleryStatus(){const g=sharedGallery,status=$('shared-gallery-status');if(g.root&&status)status.textContent=`目录已读取：${workspaceState.entries.length} 张 · 本轮已显示 ${g.loaded.size} 张${g.loading.size?' · 正在读取 '+g.loading.size+' 张':''}${g.failed.size?' · '+g.failed.size+' 张读取失败，可单独重试':''}。图片按滚动位置读取；收起目录或离开页面会释放对应预览。`}
function galleryPump(){
  const g=sharedGallery;if(!g.root)return;
  for(const img of [...g.active])if(!g.near.has(img)||!galleryOpen(img))galleryRelease(img);
  for(const img of g.near){if(g.active.size>=48||g.loading.size>=4)break;if(!g.root.contains(img)||!galleryOpen(img)||g.active.has(img)||g.failed.has(img.dataset.sharedImage))continue;g.active.add(img);g.loading.add(img);img.dataset.galleryEpoch=String(g.epoch);galleryPhase(img,'loading');img.setAttribute('src',img.dataset.src)}
  galleryStatus();
}
function galleryVisible(){
  const g=sharedGallery;if(!g.root)return;const height=typeof window==='undefined'?900:window.innerHeight;
  for(const img of g.root.querySelectorAll('[data-shared-image]')){const box=img.getBoundingClientRect();if(galleryOpen(img)&&box.bottom>=-240&&box.top<=height+240)g.near.add(img);else g.near.delete(img)}galleryPump();
}
function stopSharedGallery(){
  const g=sharedGallery;++g.epoch;g.observer?.disconnect();g.observer=null;
  if(g.frame&&typeof cancelAnimationFrame==='function')cancelAnimationFrame(g.frame);g.frame=0;
  if(g.fallback&&typeof window!=='undefined'){window.removeEventListener('scroll',g.fallback,true);window.removeEventListener('resize',g.fallback)}g.fallback=null;
  for(const img of g.root?.querySelectorAll?.('[data-shared-image]')||[]){img.removeAttribute('src');resetPreviewDimensions(img)}
  g.root=null;g.near.clear();g.active.clear();g.loading.clear();g.loaded.clear();g.failed.clear();
}
function startSharedGallery(){
  stopSharedGallery();const g=sharedGallery,root=$('shared-folder-gallery');
  if(!root?.querySelectorAll||workspaceState.view!=='shared'||sharedWorkspace.mode!=='browse'||!sharedWorkspace.openWork||document.hidden||$('shared-image-dialog')?.open)return;g.root=root;
  if(typeof IntersectionObserver==='function'){g.observer=new IntersectionObserver(entries=>{if(g.root!==root)return;for(const e of entries){if(e.isIntersecting&&galleryOpen(e.target))g.near.add(e.target);else g.near.delete(e.target)}galleryPump()},{rootMargin:'240px 0px'});for(const img of root.querySelectorAll('[data-shared-image]'))g.observer.observe(img)}
  else if(typeof window!=='undefined'){g.fallback=()=>{if(g.frame)return;g.frame=requestAnimationFrame(()=>{g.frame=0;galleryVisible()})};window.addEventListener('scroll',g.fallback,true);window.addEventListener('resize',g.fallback);galleryVisible()}
}
for(const type of ['load','error'])document.addEventListener(type,event=>{
  const img=event.target,g=sharedGallery;if(!img?.matches?.('[data-shared-image]')||!g.root?.contains(img)||!g.active.has(img)||img.dataset.galleryEpoch!==String(g.epoch))return;
  g.loading.delete(img);if(type==='load'){g.loaded.add(img.dataset.sharedImage);g.failed.delete(img.dataset.sharedImage);galleryPhase(img,'ready')}else{g.failed.add(img.dataset.sharedImage);g.active.delete(img);img.removeAttribute('src');galleryPhase(img,'error')}galleryPump();
},true);
document.addEventListener('toggle',event=>{
  const folder=event.target;if(!folder?.matches?.('[data-shared-folder]')||!sharedGallery.root?.contains(folder))return;
  folder.open?sharedWorkspace.collapsedFolders.delete(folder.dataset.sharedFolder):sharedWorkspace.collapsedFolders.add(folder.dataset.sharedFolder);
  if(!folder.open)for(const img of folder.querySelectorAll('[data-shared-image]')){sharedGallery.near.delete(img);galleryRelease(img)}
  galleryVisible();
},true);
document.addEventListener('click',event=>{const retry=event.target.closest?.('[data-shared-retry]');if(!retry||!sharedGallery.root?.contains(retry))return;const img=retry.closest('[data-shared-card]').querySelector('[data-shared-image]');sharedGallery.failed.delete(img.dataset.sharedImage);sharedGallery.near.add(img);galleryPump()});
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopSharedGallery();else if(state.user&&route()==='workspace')startSharedGallery()});
if(typeof window!=='undefined')window.addEventListener('pagehide',()=>{if(typeof leaveWorkspace==='function')leaveWorkspace()});

// 大图使用原始受保护图片流，不生成副本；关闭即移除src和窗口内容。
const sharedImageViewer={path:'',scale:1,fit:true,objectURL:'',items:[],index:0,trigger:null};
function releaseLargeImage(dialog){
  for(const img of dialog?.querySelectorAll('img')||[])img.removeAttribute('src');
  if(sharedImageViewer.objectURL)URL.revokeObjectURL(sharedImageViewer.objectURL);
  sharedImageViewer.objectURL='';
}
function closeSharedImage(resume=true){
  const dialog=$('shared-image-dialog'),trigger=sharedImageViewer.trigger;
  if(dialog?.open){releaseLargeImage(dialog);dialog.close();dialog.innerHTML=''}
  Object.assign(sharedImageViewer,{path:'',scale:1,fit:true,items:[],index:0,trigger:null});
  if(resume&&trigger?.isConnected)trigger.focus({preventScroll:true});
  if(resume&&state.user&&route()==='workspace')startSharedGallery();
}
function sharedLargeScale(fit,scale=1){
  const dialog=$('shared-image-dialog');if(!dialog?.open)return;const img=dialog.querySelector('[data-shared-large]'),stage=dialog.querySelector('.shared-image-stage');if(!img?.naturalWidth)return;
  const v=sharedImageViewer;v.fit=fit;v.scale=fit?Math.max(.001,Math.min(1,(stage.clientWidth-24)/img.naturalWidth,(stage.clientHeight-24)/img.naturalHeight)):Math.max(.05,Math.min(4,scale));
  stage.classList.toggle('is-fit',fit);img.style.width=Math.max(1,Math.round(img.naturalWidth*v.scale))+'px';img.style.height=Math.max(1,Math.round(img.naturalHeight*v.scale))+'px';
  const info=dialog.querySelector('[data-large-info]');info.textContent=`${img.naturalWidth} × ${img.naturalHeight} · ${fit?'适应窗口':Math.round(v.scale*100)+'%'}`;
}
function paintLargeImage(index,focusAction){
  const viewer=sharedImageViewer,entry=viewer.items[index],dialog=$('shared-image-dialog');
  if(!entry)return;
  releaseLargeImage(dialog);
  Object.assign(viewer,{index,path:entry.key,fit:true,scale:1});
  const imageURL=entry.url||(viewer.objectURL=URL.createObjectURL(entry.file));
  const nav=(direction,label,symbol,disabled)=>`<button type="button" class="shared-image-nav" data-large-action="${direction}" aria-label="${label}" title="${label}" ${disabled?'disabled':''}>${symbol}</button>`;
  dialog.innerHTML=`<header class="shared-image-toolbar"><div><h2 id="shared-image-heading">${escape(entry.name)}</h2><p data-large-info>正在读取原图…</p></div><div class="shared-image-controls"><button class="btn secondary" data-large-action="fit">适应窗口</button><button class="btn secondary" data-large-action="actual">原尺寸 100%</button><button class="btn secondary" data-large-action="minus" aria-label="缩小图片">−</button><button class="btn secondary" data-large-action="plus" aria-label="放大图片">＋</button><button class="btn" data-large-action="close" autofocus>关闭</button></div></header><div class="shared-image-layout">${viewer.items.length>1?nav('prev','上一张','‹',index===0):''}<div class="shared-image-stage is-fit" tabindex="0"><img data-shared-large src="${escape(imageURL)}" alt="${escape(entry.name)}" referrerpolicy="no-referrer" draggable="false"></div>${viewer.items.length>1?nav('next','下一张','›',index===viewer.items.length-1):''}</div><p class="shared-image-status" data-large-status role="status">正在读取原图，请稍候…</p>`;
  if(!dialog.open)dialog.showModal();
  if(focusAction){const control=dialog.querySelector(`[data-large-action="${focusAction}"]`);(control?.disabled?dialog.querySelector('[data-large-action="close"]'):control)?.focus?.({preventScroll:true})}
}
function openLargeImages(items,key,trigger){
  const index=items.findIndex(entry=>entry.key===key);
  if(!state.user||index<0)throw Error('图片已变化，请重新打开作品。');
  const dialog=$('shared-image-dialog');if(!dialog?.showModal)throw Error('当前浏览器不支持大图窗口。');
  closeSharedImage(false);
  if(route()==='workspace')stopSharedGallery();
  Object.assign(sharedImageViewer,{items,trigger});
  paintLargeImage(index);
}
function openSharedImage(key,trigger){
  if(route()!=='workspace')throw Error('图片已变化，请重新打开作品。');
  const galleryOrder=sharedWorkspace.mode==='browse'&&$('shared-folder-gallery')?.querySelectorAll('[data-shared-zoom]');
  const entriesByPath=new Map(workspaceState.entries.map(entry=>[entry.path,entry]));
  const entries=galleryOrder?.length?[...galleryOrder].map(button=>entriesByPath.get(button.dataset.sharedZoom)).filter(Boolean):workspaceFiltered();
  openLargeImages(entries.map(entry=>({key:entry.path,name:entry.file.name,url:entry.shared?entry.previewUrl:'',file:entry.file})),key,trigger);
}
for(const type of ['load','error'])document.addEventListener(type,event=>{
  const img=event.target,dialog=$('shared-image-dialog');if(!img?.matches?.('[data-shared-large]')||!dialog?.open||!dialog.contains(img))return;
  const status=dialog.querySelector('[data-large-status]'),viewer=sharedImageViewer;
  const position=viewer.items.length>1?`第 ${viewer.index+1} / ${viewer.items.length} 张 · `:'';
  if(type==='load'){sharedLargeScale(true);status.textContent=position+'原图已加载。可切换原尺寸，放大后滚动查看。'}else status.textContent=position+'原图读取失败，可继续查看相邻图片或返回重试。';
},true);
document.addEventListener('cancel',event=>{if(event.target.id==='shared-image-dialog'){event.preventDefault();closeSharedImage()}},true);
document.addEventListener('click',event=>{
  const zoom=event.target.closest?.('[data-shared-zoom]');if(zoom){try{openSharedImage(zoom.dataset.sharedZoom,zoom)}catch(e){toast(e.message)}return}
  const source=event.target.closest?.('[data-source-zoom]');
  if(source){
    const group=source.closest('.source-feedback,.source-media')||source.parentElement,items=new Map();
    for(const button of group.querySelectorAll('[data-source-zoom]')){
      const key=sourceImageURL(button.dataset.sourceZoom);
      if(key&&!items.has(key))items.set(key,{key,url:key,name:button.dataset.imageTitle||'来源图片'});
    }
    try{openLargeImages([...items.values()],sourceImageURL(source.dataset.sourceZoom),source)}catch(e){toast(e.message)}
    return;
  }
  const control=event.target.closest?.('[data-large-action]');if(!control)return;const action=control.dataset.largeAction;
  if(action==='prev'||action==='next')paintLargeImage(sharedImageViewer.index+(action==='next'?1:-1),action);
  else if(action==='close')closeSharedImage();else if(action==='fit')sharedLargeScale(true);else if(action==='actual')sharedLargeScale(false,1);else sharedLargeScale(false,sharedImageViewer.scale*(action==='plus'?1.25:.8));
});
document.addEventListener('keydown',event=>{if(!$('shared-image-dialog')?.open||event.altKey||event.metaKey||event.ctrlKey)return;if(['ArrowLeft','ArrowRight'].includes(event.key)&&sharedImageViewer.items.length>1){event.preventDefault();paintLargeImage(sharedImageViewer.index+(event.key==='ArrowRight'?1:-1));return}if(['+','=','-','0','1'].includes(event.key)){event.preventDefault();if(event.key==='0')sharedLargeScale(true);else if(event.key==='1')sharedLargeScale(false,1);else sharedLargeScale(false,sharedImageViewer.scale*(event.key==='-'?.8:1.25))}});
if(typeof window!=='undefined')window.addEventListener('resize',()=>{if(sharedImageViewer.fit)sharedLargeScale(true)});
