'use strict';
// 仅依据已授权的相对目录及文件名建议类别；不读像素、不联网、不选图或上传。
function inferDeliveryImageGroup(relativePath,choices){
  const aliases={
    'theme:wind':['风牌','风字牌','wind','winds'],
    'theme:dragon':['龙牌','三元牌','箭牌','dragon','dragons'],
    'theme:bamboo':['条牌','条子','索子','索牌','bamboo','bamboos'],
    'theme:dots':['筒牌','筒子','饼子','dots','circles'],
    'theme:characters':['万牌','万子','characters'],
    'theme:joker':['joker','jokers','百搭牌','鬼牌'],
    'theme:table_mat':['桌垫','台垫','麻将垫','tablemat','tablemats'],
    'theme:flower':['花牌','flower','flowers','fl'],
    'listing:solid_background':['纯色底图','纯色背景','纯色背景图','solidbackground'],
    'listing:lifestyle':['效果图','场景图','lifestyle'],
  };
  const normalize=value=>String(value).normalize('NFKC').trim().toLowerCase().replace(/^\d{1,3}[._、\s-]+/,'').replace(/[（(](?:透明|透明底|成品|原图|png)[）)]$/i,'').replace(/(?:图片|素材|资源|原图)$/,'').replace(/[\s_-]+/g,'');
  const available=new Map(choices),lookup=new Map();
  const add=(name,key)=>{const n=normalize(name);if(!n)return;const values=lookup.get(n)||new Set();values.add(key);lookup.set(n,values)};
  for(const [key,names] of Object.entries(aliases)){for(const name of [...names,key.split(':')[1]])add(name,key)}
  for(const [key,label] of choices)add(label,key);
  const broad={theme:['theme','themeimages','主题','主题组图','主题图片','主题作品'],listing:['listing','listingimages','展示','展示图片','展示作品','商品展示']};
  for(const [category,names] of Object.entries(broad))for(const name of names){for(const key of new Set([...Object.keys(aliases),...available.keys()]))if(key===category||key.startsWith(category+':'))add(name,key)}
  const tokens=value=>{const direct=lookup.get(normalize(value));if(direct)return {values:new Set(direct),partial:false};const parts=value.split(/[+＋&、,，]|和|与/).filter(Boolean);if(parts.length<2)return null;const values=new Set();let unknown=false;for(const part of parts){const match=lookup.get(normalize(part));if(match)for(const key of match)values.add(key);else unknown=true}return values.size?{values,partial:unknown}:null};
  const parts=String(relativePath||'').replaceAll('\\','/').split('/').filter(Boolean),filename=parts.pop()||'',stem=filename.replace(/\.[^.]+$/,'');
  let candidates=null,directory='';
  for(const part of parts){const match=tokens(part);if(!match)continue;if(match.partial)return {value:'',status:'ambiguous',basis:part,message:'混合目录含未识别类别，请核对'};directory=part;candidates=candidates?new Set([...candidates].filter(key=>match.values.has(key))):match.values;if(!candidates.size)return {value:'',status:'conflict',basis:part,message:'目录类别相互冲突，请核对'}}
  const complete=(keys,basis)=>{
    // 通用来源只收主题/展示时可收敛大类，但不能把其它细分类别擅自改成当前来源的任意类别。
    const mapped=new Set([...keys].map(key=>available.has(key)?key:available.has(key.split(':')[0])?key.split(':')[0]:key));
    if(mapped.size!==1)return {value:'',status:'ambiguous',basis,message:'混合目录需结合文件名核对'};
    const value=[...mapped][0];return available.has(value)?{value,status:'matched',basis,message:''}:{value:'',status:'unsupported',basis,message:'接收来源未提供此类别，请核对'};
  };
  if(candidates){const direct=complete(candidates,'目录：'+directory);if(direct.value||direct.status==='unsupported')return direct}
  let named=tokens(stem)?.values||new Set();
  // 已有混合目录中的标准导出名称；单独的E/F1等普通名称不据此猜类别。
  if(candidates?.has('theme:wind')&&candidates.has('theme:dragon')){
    if(/^(?:字母)?[ensw]$|^(?:east|north|south|west)$/i.test(stem))named.add('theme:wind');
    if(/^(?:r|g|red|green|white|soap(?:字标)?|红中|红龙|绿龙|白板)$/i.test(stem))named.add('theme:dragon');
  }
  if(candidates?.has('theme:flower')&&candidates.has('theme:joker')&&/^(?:f[1-8]|flower(?:[-_ ].*)?)$/i.test(stem))named.add('theme:flower');
  if(/^joker(?:[-_ ]?[ab12])?$/i.test(stem))named.add('theme:joker');
  if(/^(?:mat|met)[-_ ]?\d*$/i.test(stem))named.add('theme:table_mat');
  for(const token of stem.split(/[\s_-]+/)){const match=lookup.get(normalize(token));if(match?.size===1)for(const key of match)named.add(key)}
  if(candidates)named=new Set([...named].filter(key=>candidates.has(key)));
  if(named.size)return complete(named,(directory?'混合目录与文件名：':'文件名：')+filename);
  return {value:'',status:candidates?'ambiguous':'unknown',basis:directory,message:candidates?'目录与文件名未明确细分类别，请核对':'目录与文件名未明确类别，请核对'};
}
// 独立作品区：本机或共享盘原图按需读取；确认正式交付前不向需求方发送图片。
const workspacePreviewKeys=['entries','checked','groups','groupHints','onlyPending','hashes','page','query','path','pathInput','pathGuide','root','title','message','batch','sourceId','deliverChecked','deliveryProjectId'];
const newWorkspacePreview=()=>({entries:[],checked:new Set(),groups:new Map(),groupHints:new Map(),onlyPending:false,hashes:new Map(),page:0,query:'',path:'',pathInput:'',pathGuide:'',root:'',title:'',message:'',batch:null,sourceId:'',deliverChecked:new Set(),deliveryProjectId:''});
const workspacePreviews={shared:newWorkspacePreview(),personal:newWorkspacePreview()};
const workspaceState={...newWorkspacePreview(),view:'shared',urls:new Set(),sources:[],batches:[],busy:false,readingLocal:false,localRequest:0,lifecycle:0,releaseWhenIdle:false};
const workspaceReviewURLs=new Set();
function releaseWorkspaceReview(){
  for(const url of workspaceReviewURLs)URL.revokeObjectURL(url);
  workspaceReviewURLs.clear();
}
function workspaceReading(){return workspaceState.busy||workspaceState.readingLocal||(typeof sharedWorkspace!=='undefined'&&sharedWorkspace.busy)}
function workspaceReleaseURLs(){for(const url of workspaceState.urls)URL.revokeObjectURL(url);workspaceState.urls.clear()}
function workspaceSwitchView(view,paint=true){
  if(!['shared','personal'].includes(view))throw Error('作品页面不存在。');
  if(workspaceReading())throw Error('正在处理作品，请稍候再切换。');
  const w=workspaceState;if(w.view!==view){if(typeof stopSharedGallery==='function')stopSharedGallery()}if(w.view!==view){workspacePreviews[w.view]=Object.fromEntries(workspacePreviewKeys.map(key=>[key,w[key]]));workspaceReleaseURLs();const sourceId=w.sourceId;Object.assign(w,workspacePreviews[view],{view});if(!w.sourceId)w.sourceId=sourceId}
  if(paint){paintWorkspace();workspaceFocusView()}
}
function workspaceFocusView(){const panel=$('workspace-view-panel'),top=$('workspace-pages')||panel;top?.scrollIntoView?.({block:'start'});panel?.focus?.({preventScroll:true})}
function workspaceInvalidateShared(){workspacePreviews.shared=newWorkspacePreview();if(workspaceState.view==='shared'){workspaceReleaseURLs();const sourceId=workspaceState.sourceId;Object.assign(workspaceState,newWorkspacePreview(),{sourceId})}}
function resetWorkspace(){if(typeof stopSharedGallery==='function')stopSharedGallery();if(typeof resetSharedWorkspace==='function')resetSharedWorkspace();workspaceReleaseURLs();releaseWorkspaceReview();workspacePreviews.shared=newWorkspacePreview();workspacePreviews.personal=newWorkspacePreview();Object.assign(workspaceState,newWorkspacePreview(),{view:'shared',sources:[],batches:[],busy:false,readingLocal:false,localRequest:workspaceState.localRequest+1,lifecycle:workspaceState.lifecycle+1,releaseWhenIdle:false})}
function sourceMediaHTML(project){const media=project.requirements?.media||[];return media.length?`<div class="source-media">${media.map(image=>`<figure><img loading="lazy" decoding="async" referrerpolicy="no-referrer" src="${escape(image.url)}" alt="${escape(image.label)}"><figcaption>${escape(image.label)}</figcaption></figure>`).join('')}</div>`:''}
const workspaceSource=()=>workspaceState.sources.find(s=>s.id===workspaceState.sourceId);
const workspaceOptions=()=>{const groups=workspaceSource()?.groups||[];return groups.length?groups.map(g=>[`${g.category}:${g.key}`,g.label]):[['theme','主题作品'],['listing','展示作品']]};
function workspaceApplyAutoGroups(){
  const w=workspaceState,choices=workspaceOptions(),allowed=new Set(choices.map(([key])=>key));
  for(const entry of w.entries){
    const hint=w.groupHints.get(entry.path),previous=w.groups.get(entry.path);
    if(hint?.kind==='manual'||w.groups.has(entry.path)&&hint?.kind!=='auto'){
      if(previous&&!allowed.has(previous)){w.groups.delete(entry.path);w.groupHints.set(entry.path,{kind:'manual',value:'',message:'接收来源已变化，请重新核对此图类别'})}
      else if(!hint)w.groupHints.set(entry.path,{kind:'manual',value:previous});
      continue;
    }
    const result=workspaceSource()?inferDeliveryImageGroup(entry.path,choices):{value:'',message:'请先选择作品接收来源'};
    if(result.value)w.groups.set(entry.path,result.value);else w.groups.delete(entry.path);
    w.groupHints.set(entry.path,{...result,kind:'auto'});
  }
}
document.addEventListener('input',event=>{if(event.target.id==='workspace-title')workspaceState.title=event.target.value});
function workspaceSetGroup(path,value){workspaceState.groups.set(path,value);workspaceState.groupHints.set(path,{kind:'manual',value})}
function workspaceGroupHint(entry){const w=workspaceState,hint=w.groupHints.get(entry.path),label=workspaceOptions().find(([key])=>key===w.groups.get(entry.path))?.[1];return label?`${hint?.kind==='auto'?'自动识别':'手动指定'} · ${label}${hint?.kind==='auto'?'（'+hint.basis+'）':''}`:`待核对 · ${hint?.message||'请选择此图类别'}`}
function workspaceClassificationHTML(){
  const w=workspaceState,classified=w.entries.filter(e=>w.groups.get(e.path)),pending=w.entries.length-classified.length,automatic=classified.filter(e=>w.groupHints.get(e.path)?.kind==='auto').length;
  const scope=w.checked.size?w.entries.filter(e=>w.checked.has(e.path)):[],missing=(workspaceSource()?.groups||[]).filter(g=>g.required&&!scope.some(e=>w.groups.get(e.path)===g.category+':'+g.key));
  return `<div class="workspace-classification" role="status"><p>已自动识别 ${automatic} 张 · 手动指定 ${classified.length-automatic} 张 · 待核对 ${pending} 张。按目录和明确文件名整理，不识别画面内容；修改后以手动选择为准，不自动勾选或上传。</p>${scope.length&&missing.length?`<p>已勾选图片尚缺：${escape(missing.map(g=>g.label).join('、'))}。需完整交付的来源任务须补齐这些类别。</p>`:''}${pending||w.onlyPending?`<button class="text-button" data-work-action="pending">${w.onlyPending?'返回全部图片':'只看待核对图片（'+pending+'）'}</button>`:''}</div>`;
}
function workspaceFiltered(){const w=workspaceState;return w.entries.filter(e=>(!w.onlyPending||!w.groups.get(e.path))&&(!w.query||e.path.toLocaleLowerCase().includes(w.query.toLocaleLowerCase()))&&(!w.path||e.path.startsWith(w.path+'/')))}
function workspaceCode(entry){const hash=workspaceState.hashes.get(entry.path);return workspaceState.batch?.files.find(f=>f.sha256===hash)?.code||'待保存编号'}
function previewDimensionsHTML(){return '<small class="preview-dimensions" data-preview-dimensions hidden></small>'}
function resetPreviewDimensions(img){const badge=img.closest?.('[data-preview-card]')?.querySelector('[data-preview-dimensions]');if(badge){badge.textContent='';badge.hidden=true;badge.removeAttribute?.('title')}}
function updatePreviewDimensions(img){
  const badge=img.closest?.('[data-preview-card]')?.querySelector('[data-preview-dimensions]');if(!badge)return;
  const width=img.naturalWidth,height=img.naturalHeight;
  if(!img.getAttribute?.('src')||!Number.isInteger(width)||!Number.isInteger(height)||width<=0||height<=0){resetPreviewDimensions(img);return}
  badge.textContent=`${width} × ${height} px`;badge.title=`原图尺寸：宽 ${width} 像素，高 ${height} 像素`;badge.hidden=false;
}
for(const type of ['load','error'])document.addEventListener(type,event=>{
  const img=event.target;if(!img?.matches?.('[data-preview-image]'))return;
  // 共享懒加载事件必须仍属于当前活动预览，避免离开/收起后迟到的事件恢复尺寸。
  if(img.hasAttribute?.('data-shared-image')&&(typeof sharedGallery==='undefined'||!sharedGallery.root?.contains(img)||!sharedGallery.active.has(img)||img.dataset.galleryEpoch!==String(sharedGallery.epoch)))return;
  if(type==='load')updatePreviewDimensions(img);else resetPreviewDimensions(img);
},true);
function workspaceGrid(){const w=workspaceState,entries=workspaceFiltered();w.page=Math.min(w.page,Math.max(0,Math.ceil(entries.length/48)-1));for(const url of w.urls)URL.revokeObjectURL(url);w.urls.clear();return entries.slice(w.page*48,(w.page+1)*48).map(entry=>{const url=entry.shared?entry.previewUrl:URL.createObjectURL(entry.file);if(!entry.shared)w.urls.add(url);return `<article class="asset-card" data-preview-card><button type="button" class="shared-zoom-trigger workspace-zoom-trigger" data-shared-zoom="${escape(entry.path)}" aria-label="查看大图：${escape(entry.file.name)}"><img class="workspace-thumb" data-preview-image loading="lazy" decoding="async" src="${escape(url)}" alt="${escape(entry.file.name)}"></button><div class="asset-info"><label class="asset-check"><input type="checkbox" data-work-check="${escape(entry.path)}" ${w.checked.has(entry.path)?'checked':''}><strong>${escape(entry.file.name)}</strong></label><p class="preview-caption" title="${escape(entry.path)}"><span>${escape(entry.file.name)}</span>${previewDimensionsHTML()}</p><small>${formatBytes(entry.file.size)} · ${escape(entry.path)}</small></div></article>`}).join('')||(w.onlyPending?blank('没有待核对的图片','当前范围的图片均已分类，可返回全部图片继续核对。'):blank('拖入文件夹即可看图','未选图片只在本机预览，不上传；可以先做作品，再关联需求。'))}
async function workspacePage(){
  const actor=state.user?.id,lifecycle=workspaceState.lifecycle;
  if(typeof loadSharedWorkspace==='function')await loadSharedWorkspace();
  if(state.user?.id!==actor||workspaceState.lifecycle!==lifecycle)throw Error('账号或页面已变化，请重新打开作品区。');
  return workspaceHTML();
}
function workspacePersonalGallery(){
  const w=workspaceState;
  if(!w.entries.length)return '';
  return `<section class="panel"><div class="footer-actions"><button class="btn" data-work-action="choose-task">${w.checked.size?`交付所选 ${w.checked.size} 张`:'选择任务交付'}</button>
    <button class="text-button" data-work-action="check-page">勾选本页</button><button class="text-button" data-work-action="uncheck">清除勾选</button></div>
    <div class="grid resource-grid">${workspaceGrid()}</div>${workspaceFiltered().length>48?workspacePaginationHTML(workspaceFiltered().length):''}</section>`;
}
function workspaceHTML(){
  const w=workspaceState,shared=w.view==='shared',opened=typeof sharedWorkspace!=='undefined'&&sharedWorkspace.openWork;
  const tabs=`<nav class="workspace-pages" id="workspace-pages" aria-label="作品区页面"><button type="button" data-work-view="shared" aria-pressed="${shared}" ${workspaceReading()?'disabled':''}>共享作品<small>获准成员共同查看</small></button><button type="button" data-work-view="personal" aria-pressed="${!shared}" ${workspaceReading()?'disabled':''}>我的预览<small>仅当前浏览器</small></button></nav>`;
  const content=shared?(typeof sharedWorkspacePanel==='function'?sharedWorkspacePanel():'')+(opened&&!sharedWorkspace.loadingWork?sharedFolderGalleryHTML():''):workspaceLocalToolsHTML()+workspacePersonalGallery();
  return heading('作品区','预览共享或本机作品，选好后带入来源任务。')+tabs+`<div id="workspace-view-panel" tabindex="-1">${content}</div>`;
}
function workspaceLocalToolsHTML(){const w=workspaceState;return `<section class="panel workspace-tools"><div class="workspace-privacy"><h2>我的预览</h2><p>只在当前浏览器查看；确认交付后才发送所选原图。</p></div><div class="folder-dropzone" id="workspace-dropzone"><strong>拖入文件夹或图片，直接预览</strong><p>包含子目录，预览不上传。</p><button class="btn secondary" data-work-action="choose" ${workspaceReading()?'disabled':''}>选择文件夹</button><input id="workspace-input" type="file" webkitdirectory directory multiple hidden></div><details class="workspace-path-options" ${w.pathInput||w.pathGuide?'open':''}><summary>按路径定位（可选）</summary><form id="workspace-path-form" class="form-stack"><label class="field"><span>本机文件夹路径</span><input id="workspace-path-input" name="path" value="${escape(w.pathInput)}" placeholder="Mac /Users/… 或 Windows D:\\作品；授权后可填相对子目录" maxlength="1000" autocomplete="off" spellcheck="false"></label><button class="btn secondary" ${workspaceReading()?'disabled':''}>查看路径</button><small>首次读取完整路径需在系统窗口授权：Mac 按 ⌘⇧G、Windows 按 Ctrl+L 粘贴路径并选择。网页不会仅凭文本读取磁盘，也不能核验所选文件夹的完整磁盘位置。授权根目录后，默认展示多个子目录里的全部支持图片；填写相对子目录可缩小范围，留空恢复全部。</small>${w.pathGuide?`<p class="workspace-path-guide" role="status">${escape(w.pathGuide)}</p>`:''}</form></details>${w.entries.length?`<label class="field"><span>搜索文件名或子目录</span><input id="workspace-search" value="${escape(w.query)}"></label>`:''}<p role="status">${escape(w.readingLocal?'正在读取所选文件夹及子目录…':w.message||`${w.root||'未选目录'} · 共${w.entries.length}张图片`)} · 已勾选${w.checked.size}张</p></section>`}
function workspaceApplyPath(raw){
  if(workspaceReading())throw Error('正在读取或处理作品，请稍候。');
  if(workspaceState.view!=='personal')throw Error('请先进入“我的预览”。');
  const w=workspaceState,input=String(raw??'').trim().replace(/^("|')(.*)\1$/,'$2');
  if(input.length>1000||/[\x00-\x1f]/.test(input))throw Error('路径格式不正确，原预览保持不变。');
  const value=input.replaceAll('\\','/').replace(/^\.\//,'').replace(/\/$/,'');
  if(value.startsWith('/')||/^[a-z]:/i.test(value)){w.pathInput=input;w.pathGuide='请在系统文件夹窗口定位并授权此路径：'+input+'。Mac 按 ⌘⇧G，Windows 按 Ctrl+L。尚未授权前，原预览保持不变。';return true}
  if(value.split('/').some(p=>p==='..'||p.startsWith('.'))&&value)throw Error('只允许已授权目录内的非隐藏子路径，原预览保持不变。');
  if(value&&!w.entries.some(e=>e.path.startsWith(value+'/')))throw Error('当前已授权目录内没有这个路径，原预览保持不变。');
  w.pathInput=input;w.path=value;w.pathGuide='';w.page=0;return false;
}
function workspacePaginationHTML(total){const w=workspaceState;return `<div class="footer-actions workspace-image-pagination" aria-label="图片翻页"><button class="btn secondary" data-work-action="previous" ${w.page?'':'disabled'}>上一页</button><span>第${w.page+1}页 / 共${Math.max(1,Math.ceil(total/48))}页 · ${total}张</span><button class="btn secondary" data-work-action="next" ${(w.page+1)*48<total?'':'disabled'}>下一页</button></div>`}
function paintWorkspace(){
  if(!state.user||route()!=='workspace'){if(workspaceState.releaseWhenIdle&&!workspaceState.busy)resetWorkspace();return}
  const main=$('main-content'),focused=document.activeElement;
  const anchor=main?.contains?.(focused)?focused:null;
  const keys=['workDeliver','workBatch','workCheck','workGroup','workAction'];
  const key=anchor&&keys.find(item=>anchor.dataset?.[item]);
  const oldTop=anchor?.getBoundingClientRect?.().top;
  const scroll=typeof window==='undefined'?null:{x:window.scrollX,y:window.scrollY};
  if(typeof stopSharedGallery==='function')stopSharedGallery();const html=workspaceHTML();
  if(typeof paintSharedWorkspaceContent==='function')paintSharedWorkspaceContent(html);else main.innerHTML=html;
  if(typeof startSharedGallery==='function')startSharedGallery();
  if(!scroll)return;
  const replacement=anchor?.id?$(anchor.id):key?[...main.querySelectorAll('button,input,select')].find(element=>element.dataset[key]===anchor.dataset[key]):null;
  replacement?.focus({preventScroll:true});
  const targetY=Number.isFinite(oldTop)&&replacement?window.scrollY+replacement.getBoundingClientRect().top-oldTop:scroll.y;
  if(Math.abs(window.scrollY-targetY)>1)window.scrollTo({top:targetY,left:scroll.x,behavior:'instant'});
}
function leaveWorkspace(){
  const review=$('info-dialog');
  if(review?.open&&review.querySelector?.('[data-work-review]'))review.close();
  releaseWorkspaceReview();
  if(typeof closeSharedImage==='function')closeSharedImage(false);
  if(typeof stopSharedGallery==='function')stopSharedGallery();
  const root=$('workspace-view-panel');for(const img of root?.querySelectorAll?.('img')||[])img.removeAttribute('src');workspaceReleaseURLs();
  if(workspaceState.busy){workspaceState.releaseWhenIdle=true;return}
  resetWorkspace();
}
document.addEventListener('close',event=>{if(event.target.id==='info-dialog')releaseWorkspaceReview()},true);
async function workspaceAccept(input){const w=workspaceState,images=[],actor=state.user?.id;if(workspaceReading())throw Error('正在处理作品，请稍候。');const request=++w.localRequest;w.readingLocal=true;paintWorkspace();try{const active=()=>{if(state.user?.id!==actor||w.localRequest!==request)throw Error('账号已变化，已停止读取本机图片。')};let scanned=0,directories=0;const add=(file,relative)=>{active();if(++scanned>10000)throw Error('文件过多，请分子目录预览。');if(!/\.(png|jpe?g|webp|gif|avif)$/i.test(file.name)||file.size>50*1024*1024||relative.split('/').some(p=>p.startsWith('.')))return;if(images.length>=2500)throw Error('每次最多预览2500张图片，请分子目录。');images.push({path:relative,file})};
  async function walk(entry,prefix=''){active();if(!entry||entry.name.startsWith('.'))return;if(entry.isFile){const file=await new Promise((resolve,reject)=>entry.file(resolve,reject));add(file,prefix+entry.name)}else if(entry.isDirectory){if(++directories>10000||prefix.split('/').length>40)throw Error('目录层级或数量过多，请分子目录预览。');const reader=entry.createReader();for(;;){const entries=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));if(!entries.length)break;for(const child of entries)await walk(child,prefix+entry.name+'/')}}}
  if(input.items){const entries=Array.from(input.items).map(item=>item.webkitGetAsEntry?.()).filter(Boolean);if(entries.length)for(const entry of entries)await walk(entry);else for(const file of input.files||[])add(file,file.name)}else for(const file of input)add(file,(file.webkitRelativePath||file.name).replaceAll('\\','/'));
  if(!images.length)throw Error('没有可预览的图片，原预览保持不变。');const paths=new Set();if(images.some(e=>paths.has(e.path)||!paths.add(e.path)))throw Error('文件路径重名，请分开预览。');if(state.user?.id!==actor||w.localRequest!==request)throw Error('账号已变化，已停止读取本机图片。');w.readingLocal=false;workspaceSwitchView('personal',false);w.entries=images.sort((a,b)=>a.path.localeCompare(b.path));w.checked.clear();w.groups.clear();w.groupHints.clear();w.onlyPending=false;w.hashes.clear();w.path='';w.pathInput='';w.pathGuide='';w.query='';w.page=0;w.root=images[0].path.split('/')[0];w.title=images[0].path.includes('/')?w.root:'本机作品';workspaceApplyAutoGroups();w.message=`已载入 ${images.length} 张图片（含各级子目录），仅在当前浏览器预览，尚未上传。`;}finally{if(state.user?.id===actor&&w.localRequest===request){w.readingLocal=false;paintWorkspace()}}}
async function workspaceHash(entry){
  const w=workspaceState,actor=state.user?.id,lifecycle=w.lifecycle,hashes=w.hashes;
  if(hashes.has(entry.path))return hashes.get(entry.path);
  const file=typeof workspaceImageFile==='function'?await workspaceImageFile(entry):entry.file;
  const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
  if(state.user?.id!==actor||w.lifecycle!==lifecycle||w.hashes!==hashes)throw Error('预览已变化，请重新核对图片。');
  const hash=Array.from(new Uint8Array(digest)).map(byte=>byte.toString(16).padStart(2,'0')).join('');
  hashes.set(entry.path,hash);return hash;
}
document.addEventListener('input',event=>{if(event.target.id==='workspace-title')workspaceState.title=event.target.value;if(event.target.id==='workspace-path-input')workspaceState.pathInput=event.target.value;if(event.target.id==='workspace-search'){workspaceState.query=event.target.value;workspaceState.page=0;paintWorkspace({focus:'workspace-search'})}});
document.addEventListener('change',event=>{
  const target=event.target,w=workspaceState;
  if(target.id==='workspace-input'){
    if(target.files?.length)void workspaceAccept(target.files).catch(error=>toast(error.message));
    target.value='';
  }
  if(target.dataset.workCheck){
    if(target.checked)w.checked.add(target.dataset.workCheck);else w.checked.delete(target.dataset.workCheck);
    const button=document.querySelector('[data-work-action="choose-task"]');
    if(button)button.textContent=w.checked.size?`交付所选 ${w.checked.size} 张`:'选择任务交付';
  }
});
document.addEventListener('submit',event=>{if(event.target.id!=='workspace-path-form')return;event.preventDefault();try{const authorize=workspaceApplyPath(new FormData(event.target).get('path'));paintWorkspace();if(authorize){toast('请在系统窗口通过快捷键粘贴路径并选择文件夹，完成首次授权。');$('workspace-input').click()}}catch(e){toast(e.message)}});
document.addEventListener('dragover',event=>{if(event.target.closest('#workspace-dropzone'))event.preventDefault()});
document.addEventListener('drop',event=>{if(!event.target.closest('#workspace-dropzone'))return;event.preventDefault();void workspaceAccept(event.dataTransfer).catch(e=>toast(e.message))});
document.addEventListener('click',event=>{
  const target=event.target.closest('button');if(!target||!state.user)return;
  const w=workspaceState,action=target.dataset.workAction;
  if(target.dataset.workView){try{workspaceSwitchView(target.dataset.workView)}catch(error){toast(error.message)}return}
  if(!action)return;
  if(workspaceReading()){toast('正在处理，请稍候。');return}
  if(action==='choose'){$('workspace-input').click();return}
  if(action==='choose-task'){
    const entries=w.checked.size?w.entries.filter(entry=>w.checked.has(entry.path)):w.entries;
    if(!entries.length||w.view!=='personal')return;
    workspaceDeliveryTransfer={actor:state.user.id,root:w.root,entries:entries.map(({path,file})=>({path,file}))};
    go('packages//local');return;
  }
  if(action==='check-page')workspaceFiltered().slice(w.page*48,(w.page+1)*48).forEach(entry=>w.checked.add(entry.path));
  if(action==='uncheck')w.checked.clear();
  if(action==='previous')w.page--;
  if(action==='next')w.page++;
  paintWorkspace();
});
