'use strict';
const $=id=>document.getElementById(id);
const icon=name=>`<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const state={user:null,csrf:null,setupRequired:false,ssoRequired:false,authError:'',mode:'member',filter:'全部项目',query:'',sort:'default',saved:new Set(),projects:[],notifications:[],selected:'',detail:null,draft:null,resourceMode:'local',resourcePath:'',resourceEntries:[],serverAll:new Map(),localEntries:[],localFiles:new Map(),localRootName:'',localPrefix:'',localDirectories:new Set(['']),localPathInput:'',localPathMessage:'',localPathGuide:false,localObjectUrls:new Set(),resourceError:'',resourceCategories:new Map(),resourceTruncated:false,serverTruncated:false,resourcePage:0,localBusy:false,localWaiting:false,localScanned:0,localSkipped:0,resourceQuery:'',format:'all',usage:'all',checked:new Set(),orders:new Map(),draftStatus:'',prepared:[],submitKey:'',busy:false};
const memberNav=[['market','grid','项目广场'],['mine','folder','我的项目'],['workspace','upload','作品区'],['packages','folder','交付区'],['delivery','folder','项目交付'],['feedback','check','反馈中心'],['messages','bell','消息中心'],['archived','folder','已归档']];
const adminNav=[['overview','chart','运营概览'],['market','grid','项目管理'],['members','folder','成员管理'],['sources','link','合作渠道'],['activity','chart','最近操作'],['messages','bell','消息中心']];
const feedbackState={projectId:'',task:'',query:'',sourceId:'',attention:false,history:false,before:'',pages:[],syncing:false,syncStatus:'',continuations:null};
const routeNames={feedback:'反馈中心',archived:'已归档',workspace:'作品区',packages:'交付区',market:'项目广场',mine:'我的项目',delivery:'项目交付',resources:'资源工作区',messages:'消息中心',overview:'运营概览',sources:'接入设置',members:'成员管理',activity:'最近操作'};
const statusNames={DRAFT:'待发布',OPEN:'待承接',CLAIM_PENDING:'正在确认',RELEASE_PENDING:'等待来源释放',PROCESSING:'制作中',CHANGES_REQUESTED:'需要调整',SUBMITTING:'正在交付',SUBMITTED:'已提交',COMPLETED:'已确认',FAILED:'已终止',NEEDS_ATTENTION:'需要核对',ARCHIVED:'已归档'};
const deliveryCategory=value=>String(value||'').split(':')[0];
const deliveryKey=item=>item.groupKey?`${item.category}:${item.groupKey}`:item.category;
function deliveryChoices(){const groups=activeProject()?.deliveryGroups||[];return groups.length?groups.map(g=>[`${g.category}:${g.key}`,`${g.category==='theme'?'主题':'展示'} · ${g.label}${g.required?'':'（可选）'}`]):[['theme','主题作品'],['listing','展示作品']]}
function resourceCategoryOptions(selected){return [['','未分类'],...deliveryChoices(),['backup','备用作品']].map(([value,label])=>`<option value="${value}" ${selected===value?'selected':''}>${escape(label)}</option>`).join('')}
let toastTimer,resourceRequest=0,localScan=0,dragDepth=0,dropRequest=0,renderRequest=0,draftTimer,draftSequence=0;
let projectDeliveryWatch,workspaceDeliveryTransfer,stagedSubmission;
const projectShared={revision:'',work:'',owner:'',entries:[],prefix:'',request:0,busy:false};
let lastVisitKey='';
const activityState={filter:{actorId:'all',q:'',identity:'',kind:'all',from:'',to:''},page:1,accounts:[],accountsAt:0,result:null,appliedKey:'',loading:false};
async function recordPageVisit(route,projectId){
  if(!state.user)return;const key=`${state.user.id}:${route}:${projectId||''}`;if(key===lastVisitKey)return;lastVisitKey=key;
  try{await api('/api/activity/visit',{method:'POST',body:{route,...projectId?{projectId}:{}}})}
  catch(e){if(lastVisitKey===key)lastVisitKey='';if(state.user)toast('访问记录暂未保存，请刷新页面重试。')}
}
const workbenchIdentity={config:null,nonce:'',pending:false,timer:null};
async function initializeIdentity(){
  try{
    const config=await api('/api/auth/config');workbenchIdentity.config=config;state.ssoRequired=config.ssoRequired;
    if(config.ssoRequired&&window.parent!==window){requestWorkbenchIdentity();return}
    await bootstrap();
  }catch(e){$('main-content').innerHTML=blank('暂时无法确认工作台入口',e.message)}
}
function requestWorkbenchIdentity(){
  const config=workbenchIdentity.config;if(!config?.ssoRequired||workbenchIdentity.pending)return;
  clearSession();state.authError='';renderAuth();
  if(window.parent===window){state.authError='请回到美术工作台，从 ArtAI 集栈重新打开；直接输入链接不会取得新的身份授权。';renderAuth();return}
  workbenchIdentity.nonce=crypto.randomUUID();
  for(const origin of config.parentOrigins)window.parent.postMessage({type:'ORDERPLATFORM_READY',entryId:config.entryId,nonce:workbenchIdentity.nonce},origin);
  clearTimeout(workbenchIdentity.timer);workbenchIdentity.timer=setTimeout(()=>{if(!state.user){state.authError='尚未收到工作台确认。请确认集栈身份接入已经完成，再重新打开。';renderAuth()}},12000);
}
window.addEventListener('message',event=>{void (async()=>{
  const config=workbenchIdentity.config,data=event.data;
  if(!config?.ssoRequired||event.source!==window.parent||window.parent===window||!config.parentOrigins.includes(event.origin)||!data||data.type!=='ORDERPLATFORM_TICKET'||data.entryId!==config.entryId||!workbenchIdentity.nonce||data.nonce!==workbenchIdentity.nonce||typeof data.ticket!=='string'||!data.ticket||data.ticket.length>12000||workbenchIdentity.pending)return;
  workbenchIdentity.pending=true;workbenchIdentity.nonce='';clearTimeout(workbenchIdentity.timer);
  try{
    await api('/api/sso/exchange',{method:'POST',body:{ticket:data.ticket,parentOrigin:event.origin}});await bootstrap();
    if(!state.user){state.authError='浏览器未保留工作台会话。请使用同站点 HTTPS 部署，或联系负责人检查嵌入 Cookie 策略。';renderAuth()}
    else window.parent.postMessage({type:'ORDERPLATFORM_AUTHENTICATED',entryId:config.entryId,nonce:data.nonce},event.origin);
  }catch(e){state.authError=e.message;renderAuth()}finally{workbenchIdentity.pending=false}
})()});
// 页面展示不是鉴权依据；服务端对每次业务请求和后续交付重新核验工作台会话。
setInterval(()=>{if(state.ssoRequired&&state.user&&!document.hidden)void api('/api/session').then(session=>{if(!session.user){clearSession();state.authError='工作台会话已失效，请重新进入。';renderAuth()}else state.user=session.user}).catch(e=>{if(e.status!==401)toast(e.message)})},30000);
const when=value=>value?new Date(value).toLocaleString('zh-CN',{hour12:false}):'—';
function toast(text){$('toast').textContent=text;$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,4200)}
function route(){const key=location.hash.slice(1).split('/')[0];return key==='resources'?'delivery':routeNames[key]?key:'market'}
function go(value){if(location.hash===`#${value}`)void render();else location.hash=value}
function heading(title,sub,extra=''){return `<div class="page-heading"><div><h1>${escape(title)}</h1>${sub?`<p class="sub">${escape(sub)}</p>`:''}</div>${extra}</div>`}
function blank(title,description,extra=''){return `<section class="empty"><h3>${escape(title)}</h3><p>${escape(description)}</p>${extra}</section>`}
function modal(title,body,footer='',dialog='info-dialog'){const d=$(dialog);d.innerHTML=`<div class="dialog-top"><h2 id="${dialog==='info-dialog'?'info':'confirm'}-heading">${escape(title)}</h2><button class="icon-button" data-close="${dialog}" aria-label="关闭窗口">${icon('close')}</button></div><div class="dialog-body">${body}</div><div class="dialog-footer">${footer||`<button class="btn" data-close="${dialog}">完成</button>`}</div>`;if(!d.open)d.showModal()}
function formError(form,message){let e=form.querySelector('[role="alert"]');if(!e){e=document.createElement('p');e.className='form-error';e.setAttribute('role','alert');form.append(e)}e.textContent=message}
async function api(url,options={}){
  const headers={'X-OrderPlatform':'1',...(state.csrf?{'X-CSRF-Token':state.csrf}:{}),...options.headers};
  if(options.body&&!(options.body instanceof Blob)){headers['Content-Type']='application/json';options={...options,body:JSON.stringify(options.body)}}
  const res=await fetch(url,{credentials:'same-origin',...options,headers});const payload=await res.json();
  if(!res.ok){const error=new Error(payload.error||'操作未完成。');error.code=payload.code;error.status=res.status;if((res.status===401||payload.code==='SSO_REVOKED')&&state.user){clearSession();state.authError=payload.error;await bootstrap()}throw error}return payload;
}
function clearSession(){stagedSubmission=null;projectDeliveryWatch=null;workspaceDeliveryTransfer=null;feedbackState.syncing=false;feedbackState.syncStatus='';feedbackState.projectId='';feedbackState.task='';feedbackState.query='';feedbackState.sourceId='';feedbackState.attention=false;feedbackState.history=false;feedbackState.continuations=null;feedbackState.before='';feedbackState.pages=[];feedbackState.entries=[];if(typeof resetWorkspace==='function')resetWorkspace();lastVisitKey='';if(typeof resetActivityView==='function')resetActivityView();++renderRequest;resetProjectShared();clearTimeout(draftTimer);draftSequence++;state.user=null;state.csrf=null;state.selected='';state.detail=null;state.draft=null;state.projects=[];state.prepared=[];state.submitKey='';state.sources=[];state.notifications=[];state.resourceEntries=[];state.orders.clear();state.resourceCategories.clear();state.serverAll.clear();resetLocalFolder();for(const d of document.querySelectorAll('dialog[open]'))d.close()}
async function refreshProjects(){const result=await api('/api/projects');state.projects=result.projects;state.saved=new Set(result.favorites)}
async function bootstrap(){try{const session=await api('/api/session');state.user=session.user;state.csrf=session.csrf;state.setupRequired=session.setupRequired;state.ssoRequired=session.ssoRequired;if(state.user){await refreshProjects();state.mode=['overview','sources','members','activity'].includes(route())&&state.user.role==='admin'?'admin':'member';await render()}else renderAuth()}catch(e){$('main-content').innerHTML=blank('暂时无法连接工作台',e.message,`<button class="btn" data-action="reconnect">重新连接</button>`)}}
function renderAuth(){if(state.ssoRequired){document.body.classList.add('auth-mode');document.title='进入工作台 · OrderPlatform';$('main-content').innerHTML=`<section class="auth-card"><a class="brand" href="#market"><span class="brandmark">o</span>OrderPlatform</a><h1>从美术工作台继续</h1><p>使用当前工作台身份进入，无需另建账号。</p><p role="status">${escape(state.authError||'正在等待工作台确认身份，请从 ArtAI 集栈打开此入口。')}</p><button class="btn secondary" data-action="reconnect">重新连接</button><small>每台电脑仅预览本人主动选择的文件夹；确认交付前不上传图片。</small></section>`;return}document.body.classList.add('auth-mode');document.title='登录 · OrderPlatform';const setup=state.setupRequired;$('main-content').innerHTML=`<section class="auth-card"><a class="brand" href="#market"><span class="brandmark">o</span>OrderPlatform</a><p class="notice">本机开发验证入口：正式成员从美术工作台进入，无需另行登录；当前尚未配置正式身份接入。</p><h1>${setup?'创建你的工作空间':'欢迎回来'}</h1><p>${setup?'首次使用，请创建管理员账号。之后可以在成员管理中添加同事。':'登录后继续处理项目与作品。'}</p><form id="auth-form" class="form-stack">${setup?'<label class="field"><span>显示名称</span><input name="name" autocomplete="name" maxlength="60" required></label>':''}<label class="field"><span>登录名</span><input name="username" autocomplete="username" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{2,39}" minlength="3" maxlength="40" required><small>3 至 40 位字母、数字、点、下划线或短横线</small></label><label class="field"><span>密码</span><input name="password" type="password" autocomplete="${setup?'new-password':'current-password'}" minlength="${setup?'12':'1'}" maxlength="128" required>${setup?'<small>至少 12 个字符，不设默认密码</small>':''}</label>${setup?'<label class="field"><span>确认密码</span><input name="confirmation" type="password" autocomplete="new-password" minlength="12" maxlength="128" required></label>':''}<p class="form-error" role="alert"></p><button class="btn" type="submit">${setup?'创建并进入工作台':'登录工作台'}</button></form><small>本机独立工作空间 · 作品只会在你确认提交后传入本平台</small></section>`}
function workspaceNavigation(admin){return admin?[...memberNav.filter(([r])=>r!=='delivery'),['overview','chart','运营概览'],['members','folder','成员管理'],['sources','link','接入设置'],['activity','chart','最近操作']]:memberNav.filter(([r])=>r!=='delivery')}
function nav(){document.body.classList.remove('auth-mode');const admin=state.user.role==='admin',items=workspaceNavigation(admin);const current=route(),navRoute=current==='delivery'?'packages':current;$('desktop-nav').innerHTML=items.map(([r,i,label])=>`<a href="#${r}" ${navRoute===r?'aria-current="page"':''}>${icon(i)}<span>${label}</span>${r==='mine'?`<span class="count">${state.projects.filter(p=>p.assigneeId===state.user.id&&!['COMPLETED','ARCHIVED'].includes(p.status)).length}</span>`:''}</a>`).join('');$('mobile-nav').innerHTML=items.slice(0,5).map(([r,i,label])=>`<a href="#${r}" ${navRoute===r?'aria-current="page"':''}>${icon(i)}${label}</a>`).join('')+`<button type="button" class="mobile-more" data-action="mobile-more" aria-haspopup="dialog" ${items.slice(5).some(([r])=>r===navRoute)?'aria-current="true"':''}>${icon('grid')}更多</button>`;$('nav-label').textContent='接单工作空间';$('profile-role').textContent=admin?'管理员':'创作成员';$('profile-role').previousElementSibling.textContent=state.user.name;document.querySelectorAll('.avatar').forEach(a=>{a.textContent=state.user.name.slice(0,1);a.setAttribute('aria-label',state.user.name)});$('switch-mode').hidden=true;$('switch-mode').querySelector('span').textContent=state.mode==='admin'?'创作工作台':'运营工作台';$('crumb').textContent=routeNames[navRoute];const actions=document.querySelector('.top-actions');actions.innerHTML=`<span class="demo">${state.ssoRequired?'接单工作空间':'本机开发工作空间'}</span><button class="icon-button" aria-label="消息中心" data-route="messages">${icon('bell')}</button><button class="text-button" data-action="account">${escape(state.user.name)}</button><button class="text-button" data-action="logout">退出</button>`}
function art(p){return `<div class="demand-type"><span>${escape(p.category)}</span><small>${escape(p.sourceName)}</small></div>`}
function projectMedia(p){return Array.isArray(p.requirements?.media)?p.requirements.media.filter(item=>item&&typeof item.url==='string'&&item.url):[]}
function projectMediaHTML(p,{compact=false}={}){
  const media=projectMedia(p),shown=compact?media.slice(0,1):media;
  if(!shown.length)return compact?'<div class="project-placeholder" role="img" aria-label="暂无参考图"><span>暂无参考图</span><small>需求方未提供图片</small></div>':'<div class="project-placeholder project-placeholder-detail" role="img" aria-label="暂无参考图"><span>暂无参考图</span><small>需求方未提供图片</small></div>';
  return `<div class="source-media${compact?' source-media-compact':''}" aria-label="参考图展示区">${shown.map((item,index)=>{const title=item.label||`参考图 ${index+1}`;const url=sourceImageURL(item.url);return `<figure>${compact||!url?`<img src="${escape(item.url)}" alt="${escape(title)}" loading="lazy" referrerpolicy="no-referrer">`:sourceImageButton(url,title)}<figcaption>${escape(title)}</figcaption></figure>`}).join('')}${compact&&media.length>1?`<span class="media-count">共 ${media.length} 张参考图</span>`:''}</div>`;
}
function latestProjectTime(p){const created=Date.parse(p.createdAt||'')||0,updated=Date.parse(p.updatedAt||'')||0;return Math.max(created,updated)}
function canOpenProjectFromCard(project){
  return !!project?.assigneeId&&!project.summaryOnly&&!['OPEN','DRAFT','ARCHIVED'].includes(project.status)&&
    (project.assigneeId===state.user?.id||state.user?.role==='admin');
}
async function openProjectCard(projectId){
  if(!state.user)return;
  const project=state.projects.find(item=>item.id===projectId);
  if(canOpenProjectFromCard(project))await openProject(projectId);
  else await showDetail(projectId);
}
function quantityLabel(p,category){const value=category==='theme'?p.requiredTheme:p.requiredListing;return p.external&&!p.requirements?.known?.[category]?'来源数量待核对':`至少 ${value} 张`}
function requirementsHTML(p,{hideProgress=false}={}){
  const fields=(p.requirements?.fields||[]).filter(field=>!hideProgress||field.label!=='来源进度');
  return fields.length?`<dl class="requirement-list">${fields.map(f=>`<div><dt>${escape(f.label)}</dt><dd>${escape(f.value)}</dd></div>`).join('')}</dl>`:'';
}
function validationCopy(p){
  if(!p.external)return `每张不小于 ${p.minWidth} × ${p.minHeight} 像素。`;
  const known=p.requirements?.known||{};
  if(known.theme&&known.listing&&known.width&&known.height)return `主题作品至少 ${p.requiredTheme} 张，展示作品至少 ${p.requiredListing} 张；每张不小于 ${p.minWidth} × ${p.minHeight} 像素。`;
  return `未映射的来源数量或尺寸请核对需求正文，不将基础校验视为合作方已确认要求。当前提交校验：主题至少 ${p.requiredTheme} 张，展示至少 ${p.requiredListing} 张，尺寸至少 ${p.minWidth} × ${p.minHeight} 像素；如与正文不符，请负责人核对字段后再发布承接。`;
}
function projectLifecycleActions(p){
  if(p.status==='ARCHIVED'&&state.user.role==='admin')return `<button class="btn secondary" data-restore="${escape(p.id)}" ${p.archivePreviousStatus?'':'disabled title="旧归档未记录原状态，请先核对历史记录"'}>恢复归档</button>`;
  if(p.status==='RELEASE_PENDING')return '<p class="detail-copy">旧版记录显示“等待来源释放”，此状态已改为接单平台内立即释放；请刷新后查看当前状态。</p>';
  return (p.assigneeId===state.user.id||state.user.role==='admin')&&['PROCESSING','CHANGES_REQUESTED'].includes(p.status)?`<button class="btn secondary" data-release="${escape(p.id)}">取消承接</button>`:'';
}
function updateProjectCard(project){
  const index=state.projects.findIndex(p=>p.id===project.id);
  if(index>=0)state.projects[index]=project;else state.projects.push(project);
  if(route()==='market'&&$('project-grid'))filterCards();
}
function finishProjectClaim(project){
  updateProjectCard(project);$('confirm-dialog').close();$('info-dialog').close();
  toast('已在接单平台承接，可在“我的项目”查看。');
  void openProject(project.id).catch(()=>toast('承接已成功；项目暂未打开，请从“我的项目”进入。'));
}
async function showClaimFailure(error,pid,actor){
  if(state.user?.id!==actor)return;
  const dialog=$('confirm-dialog');
  const uncertain=!error.status||error.status>=500;
  const conflict=error.code==='CLAIM_CONFLICT'||(error.status===409&&!error.code);
  if(!uncertain&&!conflict){dialog.querySelector('[role="alert"]').textContent=error.message;$('confirm-claim').disabled=false;return}
  if(uncertain){const text=dialog.querySelector('[role="alert"]');if(text)text.textContent='正在核对接单平台记录，请勿重复提交。'}
  let project;
  try{
    ({project}=await api(`/api/projects/${encodeURIComponent(pid)}`));
  }catch(e){
    if([403,404].includes(e.status)&&state.user?.id===actor){
      try{project=(await api('/api/projects')).projects.find(p=>p.id===pid)}catch{}
    }
  }
  if(state.user?.id!==actor||!dialog.open)return;
  if(project?.assigneeId===actor&&!['OPEN','DRAFT','ARCHIVED'].includes(project.status)){finishProjectClaim(project);return}
  if(project?.status==='OPEN'&&uncertain&&$('confirm-claim')){updateProjectCard(project);dialog.querySelector('[role="alert"]').textContent='接单平台当前仍显示待承接，可重新确认。';$('confirm-claim').disabled=false;return}
  if(project)updateProjectCard(project);
  $('info-dialog').close();
  const message=project&&(project.assigneeId||project.assigneeName)?`该项目已由${project.assigneeName||'其他成员'}承接。`:project?'项目状态已变化，请以项目广场为准。':conflict?'项目已被承接或状态已变化，请核对接单平台记录。':'暂未查到接单平台的最新状态。请先核对，不要重复提交。';
  modal(project||conflict?'未承接此项目':'承接状态暂未查到',`<p class="detail-copy">${escape(message)}</p>`,`<button class="btn secondary" data-close="confirm-dialog">关闭</button>${!project?`<button class="btn" data-check-local-claim="${escape(pid)}">核对平台状态</button>`:''}`,'confirm-dialog');
}
async function restoreArchivedProject(pid){
  if(state.busy)throw Error('交付处理中，请等待结果。');
  const {project}=await api(`/api/projects/${encodeURIComponent(pid)}`);
  if(project.status!=='ARCHIVED'||!project.archivePreviousStatus)throw Error('项目已变化，或旧归档缺少原状态记录，请刷新并核对。');
  confirmAction('恢复归档项目',`确认将“${project.title}”恢复为“${statusNames[project.archivePreviousStatus]}”？恢复原项目状态和操作归属，仅影响本平台；已完成或已终止项目不会自动变成待承接。`,async()=>{
    await api(`/api/projects/${encodeURIComponent(pid)}/restore`,{method:'POST',body:{confirm:true}});$('info-dialog').close();await refreshProjects();go('market');toast('项目已恢复，可在项目广场查阅。');
  });
}
async function cancelProjectClaim(pid){
  if(state.busy)throw Error('交付处理中，请等待结果。');
  if(state.selected===pid)await saveDraft();
  confirmAction('取消承接','确认后，项目立即回到待承接，其他成员可以重新接单。此操作仅在接单平台生效，不通知需求方。原草稿、作品和制作记录保留，不移交给下一位接单人。',async()=>{
    const result=await api(`/api/projects/${encodeURIComponent(pid)}/release`,{method:'POST',body:{confirm:true}});
    if(state.selected===pid){clearTimeout(draftTimer);draftSequence++;resourceRequest++;dropRequest++;resetProjectShared();state.selected='';state.detail=null;state.draft=null;state.prepared=[];state.submitKey='';state.resourceEntries=[];state.serverAll.clear();state.resourceCategories.clear();state.orders.clear();state.draftStatus='';resetLocalFolder()}
    $('info-dialog').close();updateProjectCard(result.project);go('mine');toast('承接已取消，项目已回到项目广场。');
  });
}
function sourceImageURL(value){
  try{const u=new URL(value);return u.protocol==='https:'&&!u.username&&!u.password?u.href:''}catch{return ''}
}
function feedbackThumbnailURL(original){
  const url=new URL(original);
  if(url.origin==='https://ai-guohe-new.oss-cn-hangzhou.aliyuncs.com'&&!url.search){
    url.searchParams.set('x-oss-process','image/resize,m_lfit,w_320,h_320/format,webp');
  }
  return url.href;
}
function feedbackImageHTML(original,className='source-feedback-thumb'){
  return `<img class="${className}" data-feedback-thumb src="${escape(feedbackThumbnailURL(original))}" loading="lazy" decoding="async" referrerpolicy="no-referrer" alt="来源图片预览"><span class="source-preview-unavailable" hidden>预览暂不可用</span>`;
}
function sourceImageButton(url,label,className){
  const name=label||'来源图片';
  return `<button type="button" class="source-preview-link text-button" data-source-zoom="${escape(url)}" data-image-title="${escape(name)}">${feedbackImageHTML(url,className)}<span>查看原图<span class="sr-only"> · ${escape(name)}</span></span></button>`;
}
function sourceDetailsHTML(details){
  const labels={id:'来源任务编号',theme:'主题',title:'标题',description:'需求说明',category:'类别',status:'来源状态',progress:'进度',createTime:'创建时间',updateTime:'更新时间',feedback:'整体反馈',imageRatings:'逐图评价',referenceImages:'参考图',themeImages:'主题图片',listingImages:'展示图片',wind:'风牌',dragon:'龙牌',bamboo:'条牌',dots:'筒牌',characters:'万牌',joker:'Joker',table_mat:'桌垫',flower:'花牌',solid_background:'纯色底图',lifestyle:'效果图',imageUrl:'图片地址',url:'地址',rating:'评价',comment:'评价说明',group:'图片组',downloadCount:'下载次数'};
  const isImageField=key=>['referenceImages','themeImages','listingImages','imageUrl'].includes(key);
  const objects=value=>value!==null&&typeof value==='object';
  const displayField=key=>escape(labels[key]||key);
  const groups=(value,inImageGroup=false)=>{
    if(!Object.keys(value).length)return '<span class="detail-copy">空对象</span>';
    return `<dl class="source-business-grid">${Object.entries(value).map(([key,item])=>{
      const images=inImageGroup||isImageField(key);
      const wide=images||objects(item)||typeof item==='string'&&item.length>110;
      return `<div${wide?' class="is-wide"':''}><dt>${displayField(key)}${labels[key]?` <small>(${escape(key)})</small>`:''}</dt><dd>${show(item,key,images)}</dd></div>`;
    }).join('')}</dl>`;
  };
  function show(value,key='',images=false){
    if(value===null)return '<span class="detail-copy">空值</span>';
    if(Array.isArray(value)){
      if(!value.length)return '<span class="detail-copy">空列表</span>';
      const gallery=value.every(item=>typeof item==='string'&&sourceImageURL(item)&&(images||/\.(png|jpe?g|webp|gif|avif|bmp)(?:[?#]|$)/i.test(item)));
      return `<ol class="${gallery?'source-business-gallery':'source-value-list'}">${value.map((item,index)=>`<li>${show(item,gallery?`${labels[key]||key} ${index+1}`:key,images)}</li>`).join('')}</ol>`;
    }
    if(objects(value))return groups(value,images);
    const url=typeof value==='string'?sourceImageURL(value):'';
    if(url&&(images||isImageField(key)||/\.(png|jpe?g|webp|gif|avif|bmp)(?:[?#]|$)/i.test(url)))return sourceImageButton(url,labels[key]||key,'source-business-image');
    return url?`<a href="${escape(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${escape(value)}</a>`:`<span>${value===''?'空字符串':escape(value)}</span>`;
  }
  return `<details class="source-feedback-details"><summary>查看来源返回的完整业务信息</summary>${groups(details||{})}</details>`;
}
function feedbackNeedsReview(r){return ['dislike','rejected'].includes(String(r.rating||'').toLowerCase())}
function feedbackEntryHTML(f){
  const ratingNames={like:'点赞',dislike:'差评',approved:'认可',rejected:'需调整'};
  const categories={wind:'风牌',dragon:'龙牌',bamboo:'条牌',dots:'筒牌',characters:'万牌',joker:'Joker',table_mat:'桌垫',flower:'花牌',solid_background:'纯色底图',lifestyle:'效果图'};
  const statuses={PENDING:'待处理',PROCESSING:'处理中',SUCCEEDED:'已完成',FAILED:'失败'};
  const ratings=f.ratings||[];
  const projectAction=f.unbound?'<span class="badge">无来源任务</span>':'';
  const cards=ratings.map((r,index)=>({r,index})).sort((a,b)=>Number(feedbackNeedsReview(b.r))-Number(feedbackNeedsReview(a.r))).map(({r,index})=>{
    const url=sourceImageURL(r.imageUrl),decision=String(r.rating||'').toLowerCase(),needsReview=feedbackNeedsReview(r);
    const category=categories[r.category]||categories[r.group]||r.category||r.group||`图片 ${index+1}`;
    const identifier=r.delivery?`第 ${r.delivery.version} 版 · ${r.delivery.name}`:r.imageCode||'';
    return `<article class="feedback-rating-card"><div class="feedback-rating-heading"><strong>${escape(category)}</strong><span class="feedback-decision${needsReview?' needs-review':''}">${escape(ratingNames[decision]||r.rating||'未提供评价')}</span></div>
      ${url?sourceImageButton(url,identifier||category,'source-rating-image'):''}
      ${identifier?`<small class="detail-copy">${escape(identifier)}</small>`:''}${r.note?`<p>${escape(r.note)}</p>`:''}
      ${r.delivery?`<div class="feedback-image-actions"><button type="button" class="text-button" data-feedback-locate-project="${escape(f.projectId)}" data-feedback-locate-submission="${escape(r.delivery.submissionId)}" data-feedback-locate-asset="${escape(r.delivery.assetId)}">定位交付原图</button>${r.delivery.canReplace?`<button type="button" class="text-button" data-feedback-replace-project="${escape(f.projectId)}" data-feedback-replace-submission="${escape(r.delivery.submissionId)}" data-feedback-replace-asset="${escape(r.delivery.assetId)}">更新这张图</button>`:''}</div>`:''}</article>`;
  }).join('');
  return `<article class="source-feedback"><header class="feedback-detail-header"><div><h2>${escape(f.taskTitle||f.projectTitle)}</h2><ul class="feedback-meta"><li>${escape(f.sourceName)}</li><li>来源任务：${escape(f.externalTaskId||'未提供')}</li><li>最近读取：${escape(when(f.receivedAt))}</li>${f.firstSeenAt?`<li>首次记录：${escape(when(f.firstSeenAt))}</li>`:''}</ul></div><div class="feedback-detail-tags"><span class="badge">${escape(statuses[f.externalStatus]||f.externalStatus||'状态未提供')}</span>${projectAction}</div></header>
    ${f.message?`<section class="feedback-detail-section"><h3>整体反馈</h3><p class="feedback-copy">${escape(f.message)}</p></section>`:!ratings.length?'<p class="detail-copy">当前没有文字反馈或逐图评价。</p>':''}
    ${cards?`<section class="feedback-detail-section"><h3>逐图评价 <small>${ratings.length} 条${ratings.some(feedbackNeedsReview)?` · ${ratings.filter(feedbackNeedsReview).length} 条需关注，已排在前面`:''}</small></h3><div class="feedback-rating-grid">${cards}</div></section>`:''}
    ${ratings.length||f.message?sourceDetailsHTML(f.details):sourceDetailsHTML(f.details).replace('class="source-feedback-details"','class="source-feedback-details" open')}</article>`;
}
function feedbackCardHTML(entry,index){
  const title=entry.taskTitle||entry.projectTitle,ratings=entry.ratings||[];
  const dislikes=ratings.filter(feedbackNeedsReview);
  const statuses={PENDING:'待处理',PROCESSING:'处理中',SUCCEEDED:'已完成',FAILED:'失败'};
  const cover=sourceImageURL(entry.summary?.cover)||[...dislikes,...ratings].map(r=>sourceImageURL(r.imageUrl)).find(Boolean);
  const count=entry.summary?.count??ratings.length,issues=entry.summary?.issues??dislikes.length;
  const ratingNote=entry.summary?.note||dislikes.find(r=>r.note)?.note;
  const note=(issues&&ratingNote)||entry.message||ratingNote||ratings.find(r=>r.note)?.note;
  return `<article class="feedback-card"><button type="button" data-feedback-card="${index}" aria-label="查看反馈详情 ${escape(title)}">
    <span class="feedback-card-head"><strong>${escape(title)}</strong><span>${escape(statuses[entry.externalStatus]||entry.externalStatus||'状态未提供')}</span></span>
    <span class="feedback-card-meta">${escape(entry.sourceName)}${entry.externalTaskId?' · #'+escape(entry.externalTaskId):''}${entry.unbound?' · 无来源任务':''}${feedbackState.history&&entry.firstSeenAt?' · 首次记录 '+escape(when(entry.firstSeenAt)):''}</span>
    <span class="feedback-card-summary">${cover?feedbackImageHTML(cover,'feedback-card-thumb'):''}<span>${escape(note||(count?'查看逐图评价':'暂无评价'))}</span></span>
    <span class="feedback-card-foot"><span>${count?`${count} 条逐图评价${issues?` · ${issues} 条需关注`:''}`:entry.message?'有文字反馈':'暂无评价'}${!feedbackState.history&&entry.firstSeenAt?' · 本版记录 '+escape(when(entry.firstSeenAt)):''}</span><span aria-hidden="true">${icon('arrow')}</span></span>
  </button></article>`;
}
async function feedbackPage(request=renderRequest){
  const params=new URLSearchParams({view:'cards'});if(feedbackState.projectId)params.set('projectId',feedbackState.projectId);if(feedbackState.before)params.set('before',feedbackState.before);if(feedbackState.task)params.set('task',feedbackState.task);if(feedbackState.query)params.set('q',feedbackState.query);if(feedbackState.sourceId)params.set('sourceId',feedbackState.sourceId);if(feedbackState.attention)params.set('attention','1');if(feedbackState.history)params.set('history','1');
  const data=await api(`/api/feedback?${params}`);
  if(request===renderRequest)feedbackState.entries=data.feedback;
  const admin=state.user.role==='admin',sourceSync=admin?`<span class="source-read-action"><button class="btn" data-feedback-all-sync ${feedbackState.syncing?'disabled':''}>${feedbackState.syncing?'正在读取…':'读取全部来源信息'}</button><small class="detail-copy" data-full-read-time>${escape(fullReadTimeLabel(data.sync||[]))}</small></span>`:'';
  const syncLabels={unread:'尚未完整读取',reading:'正在读取',partial:'未读完',failed:'读取失败，保留已保存内容',complete:'读取完成'};
  const syncSummary=admin?(data.sync||[]).map(row=>`<li>${escape(row.name)} · ${escape(syncLabels[row.state])}${row.checkedAt?' · 最近尝试 '+escape(when(row.checkedAt)):''}${row.completedAt?' · 最近读完 '+escape(when(row.completedAt)):''}</li>`).join(''):'';
  return heading('反馈中心','来源任务与评价集中展示；没有本地关联、没有评价的任务也保留。',`<button class="text-button" data-action="refresh-feedback-center">刷新已保存内容</button>${sourceSync}`)+`<section class="panel feedback-filter-panel"><div class="feedback-filter-layout"><div class="feedback-toolbar"><label class="field"><span>项目</span><select id="feedback-project-filter"><option value="">全部来源信息</option>${data.projects.map(p=>`<option value="${escape(p.id)}" ${feedbackState.projectId===p.id?'selected':''}>${escape(p.title)} · ${escape(statusNames[p.status]||p.status)}</option>`).join('')}</select></label><button class="btn secondary" data-feedback-sync="${escape(feedbackState.projectId)}" ${feedbackState.projectId?'':'disabled'}>读取需求方反馈（当前项目）</button></div><form class="feedback-toolbar feedback-search-toolbar" id="feedback-search-form"><label class="field"><span>搜索主题、任务号或来源</span><input name="query" maxlength="200" value="${escape(feedbackState.query)}" placeholder="输入关键词，支持部分匹配"></label><label class="field"><span>来源任务号（精确）</span><input name="task" maxlength="200" value="${escape(feedbackState.task)}" placeholder="可选"></label><label class="field"><span>来源</span><select name="sourceId"><option value="">全部来源</option>${(data.sources||[]).map(source=>`<option value="${escape(source.id)}" ${feedbackState.sourceId===source.id?'selected':''}>${escape(source.name)}</option>`).join('')}</select></label><button class="btn secondary" type="submit">查找</button><button class="text-button" type="button" data-action="feedback-clear-filters">清除筛选</button><label><input type="checkbox" id="feedback-attention" ${feedbackState.attention?'checked':''}> 优先看需调整</label><label><input type="checkbox" id="feedback-history" ${feedbackState.history?'checked':''}> 显示历史快照</label></form></div><p class="detail-copy">${admin?'点击“读取全部来源信息”会按来源支持的各状态持续分页读取，并保存任务与评价。':'可查看未关联的来源反馈、部分公开项目和本人当前承接的反馈。'} 刷新已保存内容不会向来源查询。读取时间不是评价发布时间；打开来源图片会访问图片服务。</p>${syncSummary?`<ul class="detail-copy">${syncSummary}</ul>`:''}<p id="source-sync-status" role="status">${escape(feedbackState.syncStatus||'')}</p>${admin&&feedbackState.continuations&&!feedbackState.syncing?'<button class="btn secondary" data-feedback-continue>继续上次读取</button>':''}</section><section class="feedback-grid" aria-label="来源信息">${data.feedback.length?data.feedback.map(feedbackCardHTML).join(''):feedbackState.task?blank('没有找到可查看的任务快照','请核对任务号和筛选条件。这里只查本平台已保存的内容。'):blank('暂无已保存的来源信息',admin?'点击“读取全部来源信息”同步需求与评价；未关联项目也会保留。':'当前没有可查看的来源记录。已保存的内容由管理员统一同步。')}</section><div class="footer-actions"><button class="btn secondary" data-action="feedback-previous" ${feedbackState.pages.length?'':'disabled'}>上一页</button><span>第 ${feedbackState.pages.length+1} 页 · 每页最多50项</span><button class="btn secondary" data-feedback-next="${escape(data.nextBefore||'')}" ${data.hasMore?'':'disabled'}>下一页</button></div>`;
}
function fullReadTimeLabel(rows){
  if(!rows.length||rows.some(row=>!row.completedAt))return '上次完整读取：尚未读完全部来源';
  return `上次完整读取：${when(rows.map(row=>row.completedAt).sort()[0])}`;
}
function syncAllSourceFeedback(resume=false,sourceId=''){
  if(feedbackState.syncing)return;
  confirmAction('读取全部来源信息',`读取${sourceId?'该渠道':'当前已启用来源'}的各状态任务、需求、图片地址和评价，并保存到本平台。没有关联项目或没有评价的任务也保留。不会上传作品或更新来源任务。`,async()=>{
    const actor=state.user?.id;let continuations=resume?feedbackState.continuations:null,read=0,added=0,pages=0;feedbackState.continuations=continuations;
    feedbackState.syncing=true;feedbackState.syncStatus='正在读取来源信息…';
    try{
      do{
        if(state.user?.id!==actor)return;
        const result=await api('/api/feedback/sync',{method:'POST',body:{confirm:true,...sourceId?{sourceId}:{},...continuations?{continuations}:{}}});
        if(state.user?.id!==actor)return;
        read+=result.read;added+=result.added;pages+=result.pages;continuations=result.continuations;feedbackState.continuations=continuations;
        feedbackState.syncStatus=`已读取 ${read} 条来源记录、${pages} 页${continuations?'，正在继续读取…':'；读取完成。'}`;
        if($('source-sync-status'))$('source-sync-status').textContent=feedbackState.syncStatus;
      }while(continuations);
      feedbackState.before='';feedbackState.pages=[];await render();toast(`已读取 ${read} 条来源记录，新增或更新 ${added} 项。`);
    }catch(e){if(state.user?.id===actor){feedbackState.syncStatus=`读取未完成：${e.message} 已完成批次的记录保留，可重新读取。`;await render()}throw e}
    finally{if(state.user?.id===actor){feedbackState.syncing=false;await render()}}
  });
}
function syncProjectFeedback(pid){
  confirmAction('读取需求方反馈','向此项目所属需求方查询已成功任务的文字反馈及逐图评价。仅新增未保存的反馈，不上传图片，不修改任务状态；查不到时保留已有内容。',async()=>{
    const result=await api(`/api/feedback/${encodeURIComponent(pid)}/sync`,{method:'POST',body:{confirm:true}});feedbackState.before='';feedbackState.pages=[];await render();toast(result.added?'已读取并保存需求方反馈。':result.empty?'来源当前未提供反馈内容。':'反馈已是已保存内容，没有重复新增。');
  });
}
function sourceReadControls(source,syncing=feedbackState.syncing){
  const sid=escape(source.id);
  return `<span class="source-read-action"><button type="button" class="btn" data-source-sync="${sid}">${source.pendingRead?.nextPage?'续读待处理项目':'读取待处理项目'}</button><small class="detail-copy" data-pending-read-time="${sid}">${escape(pendingReadTimeLabel(source.lastSync,source.pendingRead))}</small></span>
    <span class="source-read-action"><button type="button" class="btn secondary" data-source-feedback="${sid}" ${syncing?'disabled':''}>读取全部来源信息</button><small class="detail-copy" data-feedback-read-time="${sid}">${escape(sourceFeedbackTimeLabel(source.feedbackSync||{}))}</small></span>`;
}
function pendingReadTimeLabel(time, pending){
  const loaded=`上次成功读入：${time?when(time):'尚未读取'}`;
  if(!pending)return loaded;
  return [loaded,`上次完整读完：${pending.completedAt?when(pending.completedAt):'暂无记录'}`,
    pending.checkedAt?`最近尝试：${when(pending.checkedAt)}${pending.failed?'（失败）':''}`:'',
    pending.nextPage?`未读完，从第 ${pending.nextPage} 页续读`:''].filter(Boolean).join(' · ');
}
function sourceFeedbackTimeLabel(feedback){
  const status={reading:'正在读取',partial:'未读完',failed:'最近失败'}[feedback.state];
  return `上次完整读取：${feedback.completedAt?when(feedback.completedAt):'尚未完成'}${status?' · '+(feedback.state==='failed'?'上次尝试失败':status):''}${status&&feedback.checkedAt?' · '+when(feedback.checkedAt):''}`;
}
function sourceSyncSummary(source){
 const sync=source.observations?.find(item=>item.kind==='sync'),feedback=source.observations?.find(item=>item.kind==='feedback');
 const rows=[];
 if(sync)rows.push(`需求${sync.outcome==='failed'?'读取失败':`读取 ${sync.detail?.read??0} 项，新增 ${sync.detail?.added??0}，变更 ${sync.detail?.updated??0} · ${when(sync.checkedAt)}${sync.detail?.capped?' · 未读完':''}`}`);
 if(feedback)rows.push(`全部来源${feedback.outcome==='failed'?'读取失败':`最近批次 ${feedback.detail?.read??0} 条，新增/变化 ${feedback.detail?.added??0} · ${when(feedback.checkedAt)}${feedback.outcome==='partial'?' · 未读完':''}`}`);
 return rows.join('；')||'尚无来源读取记录';
}
function sourceScheduleLabel(schedule={}){
  return schedule.enabled?(schedule.running?'正在读取 · ':'')+`下次定时读取：${when(schedule.nextAt)}`:'定时读取未开启';
}
function sourceReadScheduleForm(source){
  const schedule=source.readSchedule||{},sid=escape(source.id);
  return `<form class="source-read-schedule" data-source-schedule="${sid}"><label class="field"><span>定时读取（待处理项目及全部来源信息）</span><select name="minutes">${[15,30,60,120].map(minutes=>`<option value="${minutes}" ${minutes===(schedule.minutes||30)?'selected':''}>每 ${minutes} 分钟</option>`).join('')}</select></label>
    <button type="submit" class="btn secondary">${schedule.enabled?'保存间隔':'开启定时读取'}</button>
    ${schedule.enabled?`<button type="button" class="text-button" data-source-stop-read="${sid}">关闭定时读取</button>`:''}
    <small class="detail-copy" data-schedule-next="${sid}">${escape(sourceScheduleLabel(schedule))}</small></form>`;
}
let readingSourceLabels=false;
async function refreshVisibleSourceReadTimes(){
  const page=route(),actor=state.user?.id;
  if(readingSourceLabels||document.hidden||state.user?.role!=='admin'||!['sources','feedback'].includes(page))return;
  readingSourceLabels=true;
  try{
    const {sources}=await api('/api/admin/source-read-status');
    if(state.user?.id!==actor||route()!==page)return;
    const rows=new Map(sources.map(s=>[s.id,s]));
    if(page==='sources'){
      for(const node of document.querySelectorAll('[data-pending-read-time]')){const s=rows.get(node.dataset.pendingReadTime);if(s){node.textContent=pendingReadTimeLabel(s.lastSync,s.pendingRead);const button=node.parentElement?.querySelector('[data-source-sync]');if(button)button.textContent=s.pendingRead?.nextPage?'续读待处理项目':'读取待处理项目';}}
      for(const node of document.querySelectorAll('[data-feedback-read-time]')){const s=rows.get(node.dataset.feedbackReadTime);if(s)node.textContent=sourceFeedbackTimeLabel(s.feedbackSync||{});}
      for(const node of document.querySelectorAll('[data-schedule-next]')){const s=rows.get(node.dataset.scheduleNext);if(s)node.textContent=sourceScheduleLabel(s.readSchedule);}
    }else{
      const label=document.querySelector('[data-full-read-time]');if(label)label.textContent=fullReadTimeLabel(sources.map(s=>s.feedbackSync||{}));
    }
  }catch{/* 页面内时间读取失败时保留原状态，不重载当前视图。 */}
  finally{readingSourceLabels=false;}
}
function archivedProjects(){
  const list=state.projects.filter(p=>p.status==='ARCHIVED'&&(state.user.role==='admin'||p.assigneeId===state.user.id)).sort((a,b)=>latestProjectTime(b)-latestProjectTime(a));
  return heading('已归档',state.user.role==='admin'?'查看全部归档项目及保留的制作记录。':'查看本人承接过的归档项目及制作记录。','<button class="text-button" data-action="refresh">刷新项目</button>')+`<div class="sectionline"><strong>${list.length} 个归档项目</strong><span>按最近更新时间排列</span></div><section class="grid archived-project-grid">${list.length?list.map(card).join(''):blank('暂无归档项目',state.user.role==='admin'?'归档后的项目会收录在这里，原有作品与反馈记录保留。':'本人承接过的项目归档后会显示在这里。')}</section>`;
}
function showProjectSummary(p){
  modal(p.title,`<div class="detail-heading"><span class="badge">${escape(p.statusName)}</span><span class="tag">${escape(p.category)}</span></div><div class="detail-grid detail-grid-meta"><div><small>接单人</small><strong>${escape(p.assigneeName||'待确认')}</strong></div><div><small>创建时间</small><strong>${escape(when(p.createdAt))}</strong></div><div><small>更新时间</small><strong>${escape(when(p.updatedAt))}</strong></div></div><p class="detail-copy">该项目已进入处理流程，不能重复承接。此处展示公开接单状态；制作资料、草稿、交付及反馈由承接人和管理员查阅。</p>${projectMediaHTML(p)}`);
}
function readinessHTML(value){
  const names={configured:'已配置',observed:'有记录',pending:'待完成',manual:'待实机验收'};
  return `<section class="panel readiness-panel"><h2>接入检查</h2><p class="detail-copy">只核对平台已有记录，不会连接来源、承接任务或上传文件。${value.publicOrigin?`正式入口：${escape(value.publicOrigin)}`:'当前地址仅供本机开发验证。'}</p><div class="readiness-list">${value.checks.map(c=>`<article><div><strong>${escape(c.label)}</strong><p>${escape(c.detail)}</p></div><span class="badge">${names[c.state]||'待核对'}</span></article>`).join('')}</div><small>“已配置”不代表公网可达；来源读取有记录也不代表来源接口和真实业务已完成验收。</small></section>`;
}
function card(p){const opensProject=canOpenProjectFromCard(p);return `<article class="project project-card" data-project-card="${escape(p.id)}" tabindex="0" role="button" aria-label="${opensProject?'打开项目':'查看项目'} ${escape(p.title)}"><div class="project-cover">${projectMediaHTML(p,{compact:true})}<button class="bookmark" ${p.summaryOnly?'disabled title="仅承接人和管理员可操作该项目"':''} data-save="${p.id}" aria-label="${state.saved.has(p.id)?'取消收藏':'收藏'}${escape(p.title)}" aria-pressed="${state.saved.has(p.id)}">${icon('bookmark')}</button></div><div class="project-body"><div class="project-overline"><span>${escape(p.category)}</span><span class="badge">${escape(p.statusName)}</span></div><h3>${escape(p.title)}</h3>${p.assigneeName?`<p class="project-assignee">接单人：${escape(p.assigneeName)}</p>`:''}<div class="project-times"><span>创建 ${escape(when(p.createdAt))}</span><span>更新 ${escape(when(p.updatedAt))}</span></div><div class="project-card-hint">${opensProject?'打开项目':p.summaryOnly?'查看接单状态':'点击查看全部需求信息'} ${icon('arrow')}</div>${projectLifecycleActions(p)}</div></article>`}
async function refreshMarketReadTime(){
  const label=$('market-read-time');
  if(!label||route()!=='market'||document.hidden)return;
  try{
    const {lastReadAt}=await api('/api/projects/read-time');
    if($('market-read-time')===label&&route()==='market')label.textContent=pendingReadTimeLabel(lastReadAt);
  }catch{
    if($('market-read-time')===label)label.textContent='上次读取时间暂不可用';
  }
}
function market(){return heading('项目广场','按更新时间查找需求，查看承接状态。','<p id="market-read-time" class="market-read-time" role="status">正在读取同步时间…</p>')+`<div class="toolbar"><div class="filters">${['全部项目','仅看待承接','主题组图','商品展示','我的收藏'].map(f=>`<button class="chip" data-filter="${f}" aria-pressed="${state.filter===f}">${f}</button>`).join('')}</div><label class="search">${icon('search')}<input id="project-search" type="search" placeholder="搜索项目" aria-label="搜索项目" value="${escape(state.query)}"></label></div><div class="sectionline"><strong id="result-count"></strong><label>排序：<select id="sort" aria-label="项目排序"><option value="default">最新更新时间</option><option value="quantity">作品数量</option></select></label></div><section class="grid" id="project-grid"></section>`}
function filterCards(){
  const query=state.query.trim().toLowerCase(),visible=state.projects.filter(p=>p.status!=='ARCHIVED'&&(p.status!=='DRAFT'||state.user.role==='admin'));
  const list=visible.filter(p=>(state.filter==='全部项目'||(state.filter==='仅看待承接'?p.status==='OPEN':state.filter==='我的收藏'?state.saved.has(p.id):p.category===state.filter))&&`${p.title} ${p.description||''} ${p.assigneeName||''}`.toLowerCase().includes(query));
  if(state.sort==='quantity')list.sort((a,b)=>((b.requiredTheme||0)+(b.requiredListing||0))-((a.requiredTheme||0)+(a.requiredListing||0))||latestProjectTime(b)-latestProjectTime(a));else list.sort((a,b)=>latestProjectTime(b)-latestProjectTime(a));
  $('project-grid').innerHTML=list.length?list.map(card).join(''):query||state.filter!=='全部项目'?blank('没有符合条件的项目','换个关键词或清除筛选条件。','<button type="button" class="btn secondary" data-action="clear-market-filter">清除筛选</button>'):blank('这里还没有项目',state.user.role==='admin'?'尚无已同步的可用需求，请在接入设置中读取来源需求。':'项目发布后会显示在这里。');
  $('result-count').textContent=`${list.length} 个项目`;$('sort').value=state.sort;
}
function myProjectPriority(p){return ({CHANGES_REQUESTED:0,NEEDS_ATTENTION:1,PROCESSING:2,SUBMITTING:3})[p.status]??4}
function mine(){const list=state.projects.filter(p=>p.assigneeId===state.user.id&&p.status!=='ARCHIVED').sort((a,b)=>myProjectPriority(a)-myProjectPriority(b)||latestProjectTime(b)-latestProjectTime(a));return heading('我的项目','查看本人承接的项目及交付状态。',`<button class="text-button" data-action="refresh">刷新项目</button>`)+`<div class="stack">${list.length?list.map(p=>`<article class="work-row project-card" data-project-card="${escape(p.id)}" tabindex="0" role="button" aria-label="打开项目 ${escape(p.title)}"><div class="work-thumb" style="background:#c9d7c1"><div class="tile">發</div></div><div class="work-info"><h3>${escape(p.title)}</h3><p>${escape(p.statusName)}${['PROCESSING','CHANGES_REQUESTED'].includes(p.status)&&p.leaseUntil?` · 制作窗口至 ${when(p.leaseUntil)}`:''}</p></div><div class="work-actions"><button class="text-button" data-delivery="${p.id}">打开项目 ${icon('arrow')}</button>${projectLifecycleActions(p)}</div></article>`).join(''):blank('还没有承接项目','在项目广场查看要求，确认后开始制作。',`<a class="btn" href="#market">查看项目广场</a>`)}</div>`}
    function resourceKey(item){return `${state.selected}:${state.resourceMode}:${state.resourceMode==='shared'?projectShared.revision+':':''}${item.path}`}
    function currentResourceEntries(){
      if(state.resourceMode==='server')return state.resourceEntries;
      const folder=state.resourceMode==='shared'?projectShared.prefix:state.localPrefix;
      const prefix=folder?`${folder}/`:'';
      const visibleFiles=allResourceImages().filter(item=>item.path.startsWith(prefix));
      const folders=new Map();
      const files=[];
      for(const item of visibleFiles){const rest=item.path.slice(prefix.length);const slash=rest.indexOf('/');if(slash>=0){const name=rest.slice(0,slash),folderPath=prefix+name;if(!folders.has(folderPath))folders.set(folderPath,{type:'directory',name,path:folderPath})}files.push(item)}
      return [...folders.values(),...files].sort((a,b)=>a.type===b.type?a.path.localeCompare(b.path,'zh-CN',{numeric:true}):a.type==='directory'?-1:1)
    }
    function allResourceImages(){
      if(state.resourceMode==='shared')return projectShared.owner===projectSharedOwner()?projectShared.entries:[];
      return state.resourceMode==='local'?state.localEntries:Array.from(state.serverAll.values());
    }
    function formatBytes(bytes){if(bytes<1024)return `${bytes} B`;if(bytes<1048576)return `${(bytes/1024).toFixed(0)} KB`;return `${(bytes/1048576).toFixed(1)} MB`}
    function clearLocalObjectUrls(){for(const url of state.localObjectUrls)URL.revokeObjectURL(url);state.localObjectUrls.clear()}
    function resetLocalFolder(){localScan++;state.resourcePage=0;clearLocalObjectUrls();state.localEntries=[];state.localRootName='';state.localPrefix='';state.localFiles.clear();state.checked.clear();state.localDirectories=new Set(['']);state.localPathInput='';state.localPathMessage='';state.localPathGuide=false;state.localBusy=false;state.localScanned=0;state.localSkipped=0;state.resourceTruncated=false;state.resourceError='';for(const key of state.resourceCategories.keys())if(key.includes(':local:'))state.resourceCategories.delete(key);renderResources()}
    async function scanLocalDirectory(rootHandle){
      resetLocalFolder();const scan=++localScan;state.localRootName=rootHandle.name;state.localBusy=true;renderResources();
      const allowed=new Set(['.png','.jpg','.jpeg','.webp','.gif','.avif']);let scanned=0,lastPaint=0;
      async function progress(){if(scan!==localScan)return;state.localScanned=scanned;if(performance.now()-lastPaint>180){lastPaint=performance.now();renderResources();await new Promise(resolve=>setTimeout(resolve,0))}}
      async function walk(directory,relative='',depth=0){
        if(scan!==localScan)return;if(depth>12||scanned>=2500){state.resourceTruncated=true;return}
        try{for await(const handle of directory.values()){
          if(scan!==localScan)return;if(handle.name.startsWith('.'))continue;if(scanned>=2500){state.resourceTruncated=true;return}scanned++;await progress();
          if(handle.kind==='directory'){const directoryPath=relative?`${relative}/${handle.name}`:handle.name;state.localDirectories.add(directoryPath);await walk(handle,directoryPath,depth+1);continue}
          const dot=handle.name.lastIndexOf('.'),ext=dot>=0?handle.name.slice(dot).toLowerCase():'';
          if(!allowed.has(ext)){state.localSkipped++;continue}
          let file;try{file=await handle.getFile()}catch(error){state.localSkipped++;continue}if(scan!==localScan)return;
          if(file.size>50*1024*1024){state.localSkipped++;continue}
          const objectUrl=URL.createObjectURL(file);state.localObjectUrls.add(objectUrl);const rel=relative?`${relative}/${handle.name}`:handle.name;
          state.localFiles.set(rel,file);state.localEntries.push({type:'image',name:handle.name,path:rel,size:file.size,modifiedAt:new Date(file.lastModified).toISOString(),mimeType:file.type||({'.jpg':'image/jpeg','.jpeg':'image/jpeg'}[ext]||`image/${ext.slice(1)}`),previewUrl:objectUrl})
        }}catch(error){if(scan===localScan){if(depth===0)throw error;state.localSkipped++}}
      }
      try{await walk(rootHandle)}catch(error){if(scan===localScan){state.localBusy=false;state.resourceError='文件夹已选中，但浏览器未能读取内容。请使用“兼容选择”，或将文件夹直接拖入。';renderResources();throw error}return}
      if(scan!==localScan)return;state.localBusy=false;state.localScanned=scanned;state.localEntries.sort((a,b)=>a.path.localeCompare(b.path,'zh-CN',{numeric:true}));state.resourceError='';onResourcesLoaded();renderResources();toast(`已在本机载入 ${state.localEntries.length} 张图片用于预览；没有上传。`)
    }
    async function acceptFallbackFolder(fileList){
      resetLocalFolder();const allowed=new Set(['.png','.jpg','.jpeg','.webp','.gif','.avif']);const files=Array.from(fileList||[]);state.localRootName=files[0]?.webkitRelativePath?.split('/')[0]||'';let scanned=0;
      for(const file of files){if(scanned++>=2500){state.resourceTruncated=true;break}const relative=file.webkitRelativePath||file.name;const parts=relative.split('/');if(parts.length>14){state.resourceTruncated=true;continue}if(parts.some(part=>part.startsWith('.')))continue;for(let i=2;i<parts.length;i++)state.localDirectories.add(parts.slice(1,i).join('/'));const dot=file.name.lastIndexOf('.'),ext=dot>=0?file.name.slice(dot).toLowerCase():'';if(!allowed.has(ext)||file.size>50*1024*1024)continue;const objectUrl=URL.createObjectURL(file);state.localObjectUrls.add(objectUrl);state.localFiles.set(parts.slice(1).join('/')||file.name,file);state.localEntries.push({type:'image',name:file.name,path:parts.slice(1).join('/')||file.name,size:file.size,modifiedAt:new Date(file.lastModified).toISOString(),mimeType:file.type||({'.jpg':'image/jpeg','.jpeg':'image/jpeg'}[ext]||`image/${ext.slice(1)}`),previewUrl:objectUrl})}
      state.localEntries.sort((a,b)=>a.path.localeCompare(b.path,'zh-CN',{numeric:true}));onResourcesLoaded();renderResources();toast(`已在本机载入 ${state.localEntries.length} 张图片用于预览；没有上传。`)
    }
    function openLocalPath(value){
      state.localPathInput=value;state.localPathMessage='';state.localPathGuide=false;
      let normalized=value.trim();
      if((normalized.startsWith('"')&&normalized.endsWith('"'))||(normalized.startsWith("'")&&normalized.endsWith("'")))normalized=normalized.slice(1,-1);
      if(!normalized){state.localPathMessage='请输入已选目录内的相对路径，例如：主题图；填写 . 返回所选目录。';renderResources();return}
      if(/[\u0000-\u001f]/.test(normalized)){state.localPathMessage='路径中包含换行或控制字符，请重新复制文件夹路径。';renderResources();return}
      // 完整磁盘路径只用于系统定位提示，绝不发送到服务端，也不按同名目录猜测授权。
      if(/^(?:[\\/]|[a-z]:|~[\\/]|file:)/i.test(normalized)){
        state.localPathGuide=true;state.localPathMessage='这是完整磁盘路径，请在系统窗口中定位并选择该目录。当前预览保持原样。';renderResources();return;
      }
      normalized=normalized.replaceAll('\\','/');const parts=normalized.split('/').filter(part=>part&&part!=='.');
      if(parts.includes('..')){state.localPathMessage='只能打开已授权目录内的子文件夹，不能使用 .. 离开该目录。';renderResources();return}
      if(!state.localRootName){state.localPathMessage='请先选择或拖入一个文件夹完成授权，再输入该目录内的相对路径。';renderResources();return}
      if(state.localBusy){state.localPathMessage='文件夹仍在读取，请等扫描完成后再打开子路径。';renderResources();return}
      const target=parts.join('/');
      if(!state.localDirectories.has(target)){state.localPathMessage=state.resourceTruncated?'当前扫描范围中未找到这个目录。请拖入目标文件夹单独预览。':'已授权目录中未找到这个子文件夹。请核对名称、大小写及目录层级。';renderResources();return}
      state.localPrefix=target;state.localPathInput=target||'.';state.resourcePage=0;renderResources();toast('已打开所选目录内的路径。');
    }
    async function copyLocalPath(){
      try{await navigator.clipboard.writeText(state.localPathInput.trim().replace(/^(["'])(.*)\1$/,'$2'));toast('路径已复制，请在系统选择窗口中粘贴定位。')}
      catch(error){$('local-resource-path').focus();$('local-resource-path').select();toast('请按 ⌘C 或 Ctrl+C 复制路径，再打开系统选择窗口。')}
    }
    async function chooseLocalFolder(){
      dropRequest++;state.resourceMode='local';state.resourceError='';state.localWaiting=true;renderResources();
      if(window.self!==window.top||typeof window.showDirectoryPicker!=='function'){state.localWaiting=false;renderResources();$('local-folder-input').click();return}
      try{const handle=await window.showDirectoryPicker({id:'orderplatform-images',mode:'read'});state.localWaiting=false;await scanLocalDirectory(handle)}catch(error){state.localWaiting=false;if(error?.name==='AbortError'){renderResources();toast('已取消选择，当前预览保持原样。');return}state.resourceError='文件夹未能读取。请使用“兼容选择”，或直接拖入文件夹。';renderResources()}
    }
    // 将旧版拖放目录接口转成统一的只读目录句柄；readEntries 必须读到空批次。
    function droppedEntryHandle(entry){
      if(entry.isFile)return {kind:'file',name:entry.name,getFile:()=>new Promise((resolve,reject)=>entry.file(resolve,reject))};
      return {kind:'directory',name:entry.name,async *values(){const reader=entry.createReader();while(true){const batch=await new Promise((resolve,reject)=>reader.readEntries(resolve,reject));if(!batch.length)return;for(const child of batch)yield droppedEntryHandle(child)}}};
    }
    async function acceptDroppedItems(candidates,files,request){
      try{
        const settled=await Promise.all(candidates.map(async candidate=>{
          try{const handle=await candidate.modern;if(handle)return handle}catch(error){/* 浏览器拒绝新接口时使用在 drop 中捕获的旧接口。 */}
          if(candidate.entry)return droppedEntryHandle(candidate.entry);
          return null;
        }));
        if(request!==dropRequest)return;
        let handles=settled.filter(Boolean);
        // 文件回退只适用于实际 File，不尝试把文本路径解释为可读文件。
        if(!handles.length)handles=files.filter(file=>file.size||file.type).map(file=>({kind:'file',name:file.name,getFile:async()=>file}));
        if(!handles.length){toast('未能读取拖入的文件夹，请使用“选择文件夹”或“兼容选择”。');return}
        if(new Set(handles.map(handle=>handle.name)).size!==handles.length){toast('拖入的资源存在同名文件夹或文件，请分别预览，避免作品混淆。');return}
        resourceRequest++;state.resourceMode='local';state.resourceError='';renderResources();
        const root=handles.length===1&&handles[0].kind==='directory'?handles[0]:{kind:'directory',name:handles.some(handle=>handle.kind==='directory')?'拖入的资源':'拖入的图片',async *values(){yield* handles}};
        await saveDraft();await scanLocalDirectory(root);
      }catch(error){if(request!==dropRequest)return;state.resourceError='无法读取拖入的目录，可能没有访问权限。请重新拖入或使用文件夹选择。';renderResources()}
    }
    function finishResourceDrag(){dragDepth=0;document.querySelector('.resource-panel')?.classList.remove('is-dragging')}
    function resourcePanelAt(event){return event.target instanceof Element?event.target.closest('.resource-panel'):null}
    document.addEventListener('dragenter',event=>{if(!resourcePanelAt(event)||!Array.from(event.dataTransfer?.types||[]).includes('Files'))return;event.preventDefault();dragDepth++;resourcePanelAt(event).classList.add('is-dragging')});
    document.addEventListener('dragover',event=>{if(!resourcePanelAt(event)||!Array.from(event.dataTransfer?.types||[]).includes('Files'))return;event.preventDefault();event.dataTransfer.dropEffect='copy'});
    document.addEventListener('dragleave',event=>{if(!resourcePanelAt(event))return;dragDepth=Math.max(0,dragDepth-1);if(dragDepth===0)finishResourceDrag()});
    document.addEventListener('drop',event=>{
      const panel=resourcePanelAt(event);finishResourceDrag();
      const items=Array.from(event.dataTransfer?.items||[]).filter(item=>item.kind==='file');
      const files=Array.from(event.dataTransfer?.files||[]);
      if(!items.length&&!files.length){if(panel&&event.target.id!=='resource-path'){event.preventDefault();toast('拖入真实文件夹或图片即可预览；路径文字请在系统文件夹选择窗口中定位。')}return}
      event.preventDefault();if(!panel){toast('请将文件夹拖到作品预览的资源区域。');return}
      // 必须在 drop 事件当前执行栈内取得所有句柄 Promise 和旧目录条目。
      const candidates=items.map(item=>{let modern=null,entry=null;try{modern=typeof item.getAsFileSystemHandle==='function'?Promise.resolve(item.getAsFileSystemHandle()).catch(()=>null):null}catch(error){}try{entry=typeof item.webkitGetAsEntry==='function'?item.webkitGetAsEntry():null}catch(error){}return {modern,entry}});
      const request=++dropRequest;acceptDroppedItems(candidates,files,request);
    });
    window.addEventListener('dragend',finishResourceDrag);
    window.addEventListener('blur',finishResourceDrag);
    function switchResourceMode(mode){
      if(mode===state.resourceMode||state.busy)return;
      if(state.resourceMode==='shared'){projectShared.request++;projectShared.busy=false}
      dropRequest++;state.resourcePage=0;resourceRequest++;state.resourceMode=mode;state.resourceError='';state.localPrefix='';state.prepared=[];state.submitKey='';
      renderResources();
      if(mode==='server')void loadResources(state.resourcePath);
      if(mode==='shared')void loadProjectSharedFolders();
    }

function projectSharedOwner(){return JSON.stringify([state.user?.id,state.selected,state.detail?.project?.runId])}
function projectResourceDraftMode(){return state.resourceMode==='local'?'local':'server'}
function projectResourceDraftRoot(){
  if(state.resourceMode==='local')return state.localRootName;
  // 草稿沿用服务器资源格式，相对路径包含作品目录，目录版本隔离共享根切换。
  return state.resourceMode==='shared'?`共享作品:${projectShared.revision}`:'项目资源';
}
function resetProjectShared(){
  Object.assign(projectShared,{revision:'',work:'',owner:'',entries:[],prefix:'',request:projectShared.request+1,busy:false,shortcut:''});
  for(const key of state.resourceCategories.keys())if(key.startsWith(`${state.selected}:shared:`))state.resourceCategories.delete(key);
  for(const key of state.checked)if(key.startsWith(`${state.selected}:shared:`))state.checked.delete(key);
  for(const key of state.orders.keys())if(key.startsWith(`${state.selected}:shared:`))state.orders.delete(key);
}
async function loadProjectSharedFolders(page=1,preselected=''){
  const panel=$('project-shared-folders');
  if(!panel||state.resourceMode!=='shared')return;
  const owner=projectSharedOwner(),request=++projectShared.request;
  projectShared.busy=false;
  const active=()=>panel.isConnected&&state.resourceMode==='shared'&&route()==='delivery'&&owner===projectSharedOwner()&&request===projectShared.request;
  panel.innerHTML='<p role="status">正在读取共享作品文件夹…</p>';
  try{
    const config=await api('/api/workspace/shared/config');
    if(!active())return;
    const selected=projectShared.owner===owner&&projectShared.revision===config.revision&&config.configured;
    if(!selected){projectShared.work='';projectShared.entries=[];projectShared.prefix=''}
    projectShared.owner=owner;projectShared.revision=config.revision;renderResources();
    if(!config.configured){panel.textContent='作品区尚未设置共享目录。';return}
    const result=await api(`/api/workspace/shared/package-works?${new URLSearchParams({revision:config.revision,page})}`);
    if(!active())return;
    panel.innerHTML=result.works.length?`<div class="project-shared-options" role="group" aria-label="共享作品文件夹">${result.works.map(({name})=>`<button type="button" class="btn secondary" data-project-shared-work="${escape(name)}" title="${escape(name)}" aria-pressed="${name===projectShared.work}"><span class="project-shared-option-name">${escape(name)}</span></button>`).join('')}</div>`:'<p>当前没有可选的共享作品文件夹。</p>';
    if(preselected&&preselected!==projectShared.work)void selectProjectSharedWork(preselected);
    if(page>1||result.hasMore)panel.insertAdjacentHTML('beforeend',`<div class="project-shared-pages"><button type="button" class="btn secondary" data-project-shared-page="${page-1}" ${page<=1?'disabled':''}>上一页</button><span>第 ${page} 页</span><button type="button" class="btn secondary" data-project-shared-page="${page+1}" ${!result.hasMore?'disabled':''}>下一页</button></div>`);
  }catch(error){if(active())panel.innerHTML=`<p role="alert">${escape(error.message)}</p><button type="button" class="btn secondary" data-project-shared-page="${page}">重新读取</button>`}
}
async function selectProjectSharedWork(name){
  const owner=projectSharedOwner(),{revision}=projectShared,panel=$('project-shared-folders');
  if(!panel||!revision||projectShared.owner!==owner||state.resourceMode!=='shared'||projectShared.busy||state.busy)return;
  const request=++projectShared.request;
  const active=()=>panel.isConnected&&route()==='delivery'&&state.resourceMode==='shared'&&owner===projectSharedOwner()&&request===projectShared.request;
  projectShared.busy=true;state.resourceError='';renderResources();
  try{
    const result=await api(`/api/workspace/shared/images?${new URLSearchParams({revision,work:name})}`);
    if(!active())return;
    if(result.revision!==revision||result.work!==name)throw Error('共享位置已变化，请重新打开共享作品。');
    if(!result.images.length)throw Error('该文件夹没有可交付的图片。');
    projectShared.work=name;projectShared.prefix='';state.resourcePage=0;state.submitKey='';state.prepared=[];
    projectShared.entries=result.images.map(({path,file,previewUrl})=>({type:'image',path,name:file.name,size:file.size,mimeType:file.type,modifiedAt:new Date(file.lastModified).toISOString(),previewUrl}));
    for(const button of panel.querySelectorAll('[data-project-shared-work]'))button.setAttribute('aria-pressed',String(button.dataset.projectSharedWork===name));
    onResourcesLoaded();
  }catch(error){if(active())state.resourceError=projectShared.work?`${error.message} 当前仍选用「${projectShared.work}」。`:error.message}
  finally{if(request===projectShared.request){projectShared.busy=false;if(active())renderResources()}}
}
function activeProject(){return state.projects.find(p=>p.id===state.selected)||state.detail?.project}
function projectWorkAccess(project,user){return !!project?.assigneeId&&(project.assigneeId===user?.id||user?.role==='admin'&&project.canOperateProjectWork===true)}
function editable(){const p=activeProject();return projectWorkAccess(p,state.user)&&['PROCESSING','CHANGES_REQUESTED'].includes(p.status)}
function projectDeliveryBlock(project,user){
  if(!project)return '请先打开项目。';
  if(!project.assigneeId)return '请先承接项目，再交付作品。';
  if(!projectWorkAccess(project,user)){
    const owner=project.assigneeName?`承接人「${project.assigneeName}」`:'当前承接人';
    return `当前账号仅可查看，正式交付由${owner}确认。`;
  }
  if(project.status==='SUBMITTING')return '正在交付，请查看下方交付记录。';
  if(project.status==='NEEDS_ATTENTION')return '上一次交付需要核对，请查看下方交付记录。';
  if(!['PROCESSING','CHANGES_REQUESTED'].includes(project.status))return `当前项目状态为「${project.statusName||'待确认'}」，暂无法提交新交付。`;
  if(project.leaseUntil&&Date.parse(project.leaseUntil)<=Date.now())return '制作窗口已到期，请刷新核对项目状态。';
  if(project.deliveryAvailable===false)return '来源接收能力暂未配置。';
  return '';
}
function filteredResources(){const entries=currentResourceEntries();return entries.filter(item=>item.type==='directory'||(!state.resourceQuery||item.path.toLocaleLowerCase().includes(state.resourceQuery.trim().toLocaleLowerCase()))&&(state.format==='all'||item.mimeType===state.format)&&(state.usage==='all'||(state.usage==='unclassified'?!state.resourceCategories.get(resourceKey(item)):deliveryCategory(state.resourceCategories.get(resourceKey(item)))===state.usage)))}
function resourceRows(){const entries=filteredResources(),folders=entries.filter(e=>e.type==='directory'),images=entries.filter(e=>e.type==='image');state.resourcePage=Math.min(state.resourcePage,Math.max(0,Math.ceil(images.length/60)-1));const shown=[...folders,...images.slice(state.resourcePage*60,(state.resourcePage+1)*60)];return shown.length?shown.map(item=>item.type==='directory'?`<button class="folder-row" data-folder="${escape(item.path)}">${icon('folder')}<span class="resource-folder-name" title="${escape(item.name)}">${escape(item.name)}</span><small>打开文件夹 ${icon('arrow')}</small></button>`:`<article class="asset-card"><button class="asset-preview" data-preview="${escape(item.path)}" aria-label="预览 ${escape(item.name)}"><img loading="lazy" src="${escape(item.previewUrl)}" alt="${escape(item.name)}" data-resource-image="${escape(item.path)}"></button><div class="asset-info"><label class="asset-check"><input type="checkbox" data-check="${escape(item.path)}" ${state.checked.has(resourceKey(item))?'checked':''} ${editable()?'':'disabled'}><strong title="${escape(item.name)}">${escape(item.name)}</strong></label><small title="${escape(item.path)}">${escape(item.path)} · ${escape(item.mimeType.replace('image/','').toUpperCase())} · ${formatBytes(item.size)}</small><small class="asset-meta" data-meta="${escape(item.path)}">${item.loadError?'图片读取失败，请检查文件':item.width?`${item.width} × ${item.height} 像素`:'尺寸读取中'} · ${when(item.modifiedAt)}</small><label class="field"><span>作品用途</span><select data-category="${escape(item.path)}" aria-label="${escape(item.name)}的作品用途" ${editable()?'':'disabled'}>${resourceCategoryOptions(state.resourceCategories.get(resourceKey(item)))}</select></label></div></article>`).join(''):`<div class="empty" style="grid-column:1/-1"><h3>${state.resourceError?'暂时无法读取这个路径':state.localWaiting?'等待系统窗口确认选择':state.localBusy?'正在读取文件夹…':state.resourceMode==='local'&&!state.localRootName?'选择或拖入本机文件夹开始预览':'没有符合条件的图片'}</h3><p>${escape(state.resourceError||'支持 PNG、JPG、WebP、GIF 与 AVIF。预览不会自动上传图片。')}</p></div>`}
async function loadResources(pathValue=state.resourcePath){if(state.resourceMode!=='server'||!state.selected)return;const request=++resourceRequest;state.resourcePage=0;state.resourcePath=pathValue;state.resourceError='';renderResources();try{const payload=await api(`/api/resources?projectId=${encodeURIComponent(state.selected)}&path=${encodeURIComponent(pathValue)}`);if(request!==resourceRequest||state.resourceMode!=='server')return;state.resourceEntries=payload.entries;for(const entry of payload.entries)if(entry.type==='image')state.serverAll.set(entry.path,entry);state.serverTruncated=payload.truncated;state.resourcePath=payload.path;onResourcesLoaded();renderResources()}catch(e){if(request!==resourceRequest||state.resourceMode!=='server')return;state.resourceEntries=[];state.resourceError=e.message;renderResources()}}
function renderResources(){if(!$('resource-list')||!state.user)return;const server=state.resourceMode==='server',shared=state.resourceMode==='shared';$('project-shared-tools').hidden=!shared&&!server;$('project-shared-folders').hidden=!shared;$('project-shared-selected').hidden=!shared;$('project-shared-selected').textContent=projectShared.busy?'正在打开所选文件夹…':state.resourceError|| (projectShared.work?`已选：${projectShared.work}`:'请选择用于本项目交付的共享作品。');$('project-shared-tab').setAttribute('aria-pressed',String(shared||server));$('server-path-form').hidden=!server;$('local-folder-tools').hidden=shared||server;if($('server-path-tab'))$('server-path-tab').hidden=server;if($('return-project-shared'))$('return-project-shared').hidden=!server;$('local-path-tab').setAttribute('aria-pressed',String(!shared&&!server));$('resource-path').value=state.resourcePath;document.querySelector('[data-action="clear-local-folder"]').disabled=!state.localRootName;$('selected-folder-name').textContent=state.localWaiting?'请在系统窗口选好目录，再点击“选择”':state.localBusy?`正在读取 ${state.localRootName}…已检查 ${state.localScanned} 项`:state.localRootName?`${state.localRootName}${state.localSkipped?' · 已跳过 '+state.localSkipped+' 项不可读或不支持内容':''}`:'尚未选择文件夹';if($('local-resource-path').value!==state.localPathInput)$('local-resource-path').value=state.localPathInput;$('local-path-feedback').textContent=state.localPathMessage;$('local-path-feedback').classList.toggle('is-error',!!state.localPathMessage&&!state.localPathGuide);$('local-path-guide').hidden=!state.localPathGuide;const entries=currentResourceEntries(),images=allResourceImages();$('resource-count').textContent=`${entries.filter(e=>e.type==='image').length} 张图片 · ${entries.filter(e=>e.type==='directory').length} 个子文件夹`;$('resource-selection').textContent=`已分类 ${images.filter(i=>['theme','listing'].includes(deliveryCategory(state.resourceCategories.get(resourceKey(i))))).length} 张 · 待核对 ${images.filter(i=>!state.resourceCategories.has(resourceKey(i))).length} 张 · 已勾选 ${images.filter(i=>state.checked.has(resourceKey(i))).length} 张`;const crumbs=(server?state.resourcePath:shared?projectShared.prefix:state.localPrefix).split('/').filter(Boolean),rootName=server?'项目资源目录':shared?'共享作品':state.localRootName||'本机文件夹';$('resource-breadcrumbs').innerHTML=`<button data-breadcrumb-root="true">${escape(rootName)}</button>`+crumbs.map((part,i)=>`<span>/</span><button ${server?'data-path':'data-local-path'}="${escape(crumbs.slice(0,i+1).join('/'))}">${escape(part)}</button>`).join('');$('resource-list').innerHTML=((server?state.serverTruncated:state.resourceTruncated)?'<div class="notice" style="grid-column:1/-1">资源较多，已达到本次扫描上限。请选择更小的文件夹继续查看。</div>':'')+resourceRows();const pages=Math.max(1,Math.ceil(filteredResources().filter(e=>e.type==='image').length/60));$('resource-paging').innerHTML=pages>1?`<button class="btn secondary" data-resource-page="${state.resourcePage-1}" ${state.resourcePage===0?'disabled':''}>上一页</button><span>第 ${state.resourcePage+1} / ${pages} 页</span><button class="btn secondary" data-resource-page="${state.resourcePage+1}" ${state.resourcePage+1>=pages?'disabled':''}>下一页</button>`:'';$('draft-status').textContent=state.draftStatus||(shared?'按目录建议分组，确认前可调整。':'分类后会保存交付草稿；本机文件仍需当前页面授权。');document.querySelectorAll('[data-resource-image]').forEach(img=>{if(img.complete&&img.naturalWidth)updateImageMeta(img)});
  const blocked=projectDeliveryBlock(activeProject(),state.user);
  const status=blocked||(state.busy?'正在处理交付…':state.localBusy||projectShared.busy?'正在读取所选文件夹…':!images.length?'请先选择包含作品图片的文件夹。':'');
  const hint=$('project-delivery-status');hint.hidden=!status;hint.textContent=status;
  $('prepare-delivery').disabled=!!status;
}
function updateImageMeta(img){const item=allResourceImages().find(e=>e.path===img.dataset.resourceImage);if(!item)return;item.width=img.naturalWidth;item.height=img.naturalHeight;item.loadError=false;const meta=Array.from(document.querySelectorAll('[data-meta]')).find(e=>e.dataset.meta===item.path);if(meta)meta.textContent=`${item.width} × ${item.height} 像素 · ${when(item.modifiedAt)}`}
function autoClassifyProjectResources(){
  if(!activeProject()||typeof inferDeliveryImageGroup!=='function')return;
  const groups=activeProject()?.deliveryGroups||[],choices=groups.length?groups.map(g=>[g.category+':'+g.key,g.label]):[['theme','主题作品'],['listing','展示作品']];
  for(const entry of allResourceImages()){
    const key=resourceKey(entry);if(state.resourceCategories.has(key))continue;
    const path=(state.resourceMode==='local'&&state.localRootName?state.localRootName+'/':'')+entry.path,result=inferDeliveryImageGroup(path,choices);
    if(result.value)state.resourceCategories.set(key,result.value);
  }
}
function onResourcesLoaded(){const draft=state.draft;if(draft&&draft.mode===projectResourceDraftMode()&&draft.rootName===projectResourceDraftRoot()){let restored=0,changed=0;for(const saved of draft.entries||[]){const item=allResourceImages().find(e=>e.path===saved.path);if(!item)continue;if(item.size===saved.size&&item.modifiedAt===saved.modifiedAt){state.resourceCategories.set(resourceKey(item),deliveryKey(saved));state.orders.set(resourceKey(item),saved.order||0);restored++}else changed++}state.draftStatus=changed?`${changed} 张作品与草稿记录不同，请重新分类。`:`已匹配 ${restored} 张草稿记录，请核对作品后提交。`}autoClassifyProjectResources();renderResources()}
function queueDraft(){state.submitKey='';clearTimeout(draftTimer);state.draftStatus='正在保存草稿…';if($('draft-status'))$('draft-status').textContent=state.draftStatus;draftTimer=setTimeout(()=>void saveDraft().catch(e=>{state.draftStatus=`草稿未保存：${e.message}`;if($('draft-status'))$('draft-status').textContent=state.draftStatus}),600)}
async function saveDraft(){if(!editable()||state.localBusy||projectShared.busy||!allResourceImages().length)return;clearTimeout(draftTimer);const projectId=state.selected,seq=++draftSequence,entries=allResourceImages().filter(i=>state.resourceCategories.has(resourceKey(i))).map(i=>({path:i.path,name:i.name,category:deliveryCategory(state.resourceCategories.get(resourceKey(i))),groupKey:String(state.resourceCategories.get(resourceKey(i))||'').split(':')[1]||'',size:i.size,modifiedAt:i.modifiedAt||'',order:state.orders.get(resourceKey(i))||0}));const draft={mode:projectResourceDraftMode(),rootName:projectResourceDraftRoot(),entries};const result=await api(`/api/projects/${projectId}/draft`,{method:'PUT',body:draft});if(seq===draftSequence&&projectId===state.selected){state.draft={...draft,runId:activeProject()?.runId};state.draftStatus=`草稿已保存 · ${when(result.savedAt)}。${draft.mode==='local'?'刷新后需重新选择本机目录。':draft.rootName.startsWith('共享作品:')?'重新选择同一共享文件夹可恢复分类。':''}`;if($('draft-status'))$('draft-status').textContent=state.draftStatus}}
const deliveryJobActive=job=>job?.status==='PENDING'||job?.status==='RUNNING';
function deliveryJobMessage(submission){
  const job=submission.job;
  if(job?.error)return job.error;
  if(job?.status==='PENDING')return '正在等待发送作品…';
  if(job?.status==='RUNNING'&&Number.isInteger(job.uploaded)){
    const total=submission.assets.length;
    if(total>0&&job.uploaded===total)return `原图已上传 ${total} / ${total} 张，正在确认来源任务结果…`;
    return `正在发送原图，已上传 ${job.uploaded} / ${total} 张…`;
  }
  return '正在发送作品，请稍候…';
}
function deliveryAssetURL(asset,submission,preview=false){
  return `/api/assets/${encodeURIComponent(asset.id)}?submissionId=${encodeURIComponent(submission.id)}${preview?'&preview=1':''}`;
}
function deliveryRecordStatus(s){
  if(s.job?.status==='FAILED')return '回传失败';
  if(s.job?.status==='UNCERTAIN')return '结果待核对';
  if(s.status==='SENT')return s.job?.uploaded===s.assets.length?'来源已确认任务结果':'已登记交付核对结果';
  if(s.status==='RECEIVED')return '本平台已收到';
  return '交付处理中';
}
function deliveryGalleryHTML(submission,project){
  const groups=new Map(),names=Object.fromEntries((project.deliveryGroups||[]).map(g=>[`${g.category}:${g.key}`,g.label]));
  for(const asset of submission.assets){
    const key=`${asset.category}:${asset.groupKey||''}`;
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(asset);
  }
  return [...groups].map(([key,assets])=>`<section class="delivery-image-group"><h3>${escape(names[key]||(key.startsWith('theme:')?'主题作品':'展示作品'))} <small>${assets.length} 张</small></h3><div class="delivery-image-grid">${assets.map(asset=>`<article class="delivery-image-card">
    <button type="button" class="delivery-image-button" data-delivery-image="${escape(asset.id)}" data-image-submission="${escape(submission.id)}" aria-label="查看原图：${escape(asset.name)}"><img loading="lazy" decoding="async" referrerpolicy="no-referrer" data-feedback-thumb src="${escape(deliveryAssetURL(asset,submission,true))}" alt="${escape(asset.name)}"><span class="source-preview-unavailable" hidden>预览暂不可用</span></button>
    <strong title="${escape(asset.name)}">${escape(asset.name)}</strong><small>${asset.width} × ${asset.height} px</small>
    ${project.canSupplementDelivery&&submission.run_id===project.runId&&submission.job?.status==='SENT'&&asset.canReplace?`<button type="button" class="text-button" data-replace-submission="${escape(submission.id)}" data-replace-asset="${escape(asset.id)}">更新这张图</button>`:''}</article>`).join('')}</div></section>`).join('');
}
function historyHTML(detail){
  const submissions=detail.submissions||[],p=detail.project,admin=state.user.role==='admin';
  const batches=detail.batches||[],platformFeedback=(detail.feedback||[]).filter(item=>item.decision!=='external');
  if(!submissions.length&&!batches.length&&!platformFeedback.length)return '';
  return `<section class="panel project-history"><div class="compact-section-header"><h2>交付记录</h2>${submissions.length?`<small>共 ${submissions.length} 版</small>`:''}</div>
    ${submissions.map((s,index)=>{
      const job=s.job,active=deliveryJobActive(job);
      return `<details class="delivery-version" ${index===0?'open':''}><summary><strong>第 ${s.version} 版${s.replacement?' · 单张更新':''}</strong><span class="package-state-tag${s.status==='SENT'?' is-sent':''}">${escape(deliveryRecordStatus(s))}</span><small>${s.assets.length} 张 · ${escape(when(s.created_at))}</small></summary>
        ${job&&job.status!=='SENT'?`<div class="delivery-record-notice"><span${active?` role="status" data-delivery-progress="${escape(s.id)}"`:''}>${escape(deliveryJobMessage(s))}</span>
          ${index===0&&job.status==='FAILED'&&p.canOperateProjectWork?`<button class="text-button" data-retry="${escape(p.id)}">继续交付</button>`:index===0&&job.status==='UNCERTAIN'&&admin?`${job.error?.startsWith('来源处理窗口未能建立。')&&p.canOperateProjectWork?`<button class="btn secondary" data-resume-window="${escape(p.id)}">继续正式交付</button>`:''}<button class="text-button" data-resolve="${escape(p.id)}">登记核对结果</button>`:''}</div>`:''}
        ${deliveryGalleryHTML(s,p)}
        ${admin&&!p.external&&p.status==='SUBMITTED'&&index===0?`<button class="btn secondary" data-feedback="${escape(s.id)}">填写项目反馈</button>`:''}</details>`;
    }).join('')}
    ${batches.length?`<details class="delivery-version"><summary>历史编号清单 <small>${batches.length} 份</small></summary>${batches.map(b=>`<article class="submission"><strong>${escape(b.title)} · ${escape(workspaceStatus(b.status))}</strong><p>${b.files.map(f=>escape(f.code)+' · '+escape(f.name)).join('<br>')}</p></article>`).join('')}</details>`:''}
    ${platformFeedback.length?`<details class="delivery-version"><summary>平台内部反馈 <small>${platformFeedback.length} 条</small></summary>${platformFeedback.map(f=>`<article class="feedback-item"><strong>${f.decision==='confirmed'?'作品已确认':'需要调整'}</strong><p>${escape(f.message)}</p><small>${escape(when(f.created_at))}</small>${Array.isArray(f.ratings)?f.ratings.map(r=>{const asset=submissions.flatMap(s=>s.assets).find(a=>a.id===r.assetId);return `<p>${escape(asset?.name||r.assetId||'图片评价')} · ${escape(({like:'点赞',dislike:'差评'})[r.rating]||r.rating||'')} ${escape(r.note||'')}</p>`}).join(''):''}</article>`).join('')}</details>`:''}</section>`;
}
function projectRequirementsPanel(p,working){
  const media=projectMedia(p);
  return `<section class="panel project-context"><div class="compact-section-header"><h2>需求详情</h2></div>
    ${p.description?`<p class="project-requirements">${escape(p.description)}</p>`:''}${requirementsHTML(p,{hideProgress:true})}
    ${working?`<details class="project-reference"><summary>交付校验要求</summary><p>${escape(validationCopy(p))}</p></details>`:''}
    ${media.length?`<details class="project-reference"><summary>需求参考图 · ${media.length} 张</summary>${projectMediaHTML(p)}</details>`:''}</section>`;
}
function delivery(){
  const detail=state.detail,p=detail?.project;
  if(!p)return heading('项目交付','')+blank('请选择交付任务','从交付区打开对应项目。','<a class="btn" href="#packages">进入交付区</a>');
  const working=editable(),actions=`<div class="project-page-actions"><a class="text-button" href="#packages">返回交付区</a>${p.external&&projectWorkAccess(p,state.user)?`<button class="btn secondary" data-project-feedback-page="${escape(p.id)}">去反馈中心</button>`:''}${projectLifecycleActions(p)}${state.user.role==='admin'&&['COMPLETED','FAILED'].includes(p.status)?`<button class="btn secondary" data-archive="${escape(p.id)}">归档</button>`:''}<button class="text-button" data-action="refresh-detail">刷新状态</button></div>`;
  const status=p.status==='SUBMITTED'&&(detail.submissions||[]).some(s=>s.job?.status==='SENT'&&s.job.uploaded===s.assets.length&&s.assets.length)?'已交付':p.statusName||p.status;
  const title=`<header class="page-heading project-detail-heading"><div><h1>${escape(p.title)}</h1><ul class="feedback-meta"><li><span class="badge">${escape(status)}</span></li><li>${escape(p.sourceName)}</li>${p.assigneeName?`<li>承接人：${escape(p.assigneeName)}</li>`:''}${working&&p.leaseUntil?`<li>制作窗口至 ${escape(when(p.leaseUntil))}</li>`:''}</ul></div>${actions}</header>`;
  const history=historyHTML(detail),requirements=projectRequirementsPanel(p,working);
  return title+`<div class="project-detail-stack">${requirements}${working?projectResourcePanel(p):''}${history}</div>`+`${['PROCESSING','CHANGES_REQUESTED','NEEDS_ATTENTION'].includes(p.status)&&(p.assigneeId===state.user.id||state.user.role==='admin')?'<button class="text-button release-button" data-action="terminate-project">终止本次制作</button>':''}`;
}
function projectResourcePanel(p){return `<section class="panel resource-panel" aria-labelledby="project-resource-heading"><div class="resource-panel-heading"><h2 class="compact-section-title" id="project-resource-heading">整理交付作品</h2><div class="resource-source-switch" role="group" aria-label="资源位置"><button id="local-path-tab" type="button" class="chip" data-resource-mode="local" aria-pressed="true">本机文件夹</button><button id="project-shared-tab" type="button" class="chip" data-resource-mode="shared" aria-pressed="false">共享作品文件夹</button></div></div><div class="resource-toolbar"><div id="project-shared-tools" class="project-shared-tools" hidden><p id="project-shared-selected" role="status" aria-live="polite"></p><div id="project-shared-folders"></div>${p.hasServerResources?'<button id="server-path-tab" type="button" class="text-button" data-resource-mode="server">打开本项目专用目录</button><button id="return-project-shared" type="button" class="text-button" data-resource-mode="shared" hidden>返回共享作品</button>':''}</div><form id="server-path-form" class="path-form" hidden><label for="resource-path">项目资源路径</label><div class="path-input-wrap"><span>${icon('folder')}</span><input id="resource-path" value="${escape(state.resourcePath)}" placeholder="项目资源目录内的相对路径" autocomplete="off"><button class="btn" type="submit">打开路径</button></div><small>仅读取管理员为本项目指定的资源范围。</small></form><div id="local-folder-tools" class="local-folder-tools"><details><summary>按路径定位（可选）</summary><form id="local-path-form" class="path-form local-path-form"><label for="local-resource-path">本机文件夹路径</label><div class="path-input-wrap"><span>${icon('folder')}</span><input id="local-resource-path" value="${escape(state.localPathInput)}" placeholder="已选目录内的子路径，或粘贴完整磁盘路径" autocomplete="off" spellcheck="false" aria-describedby="local-path-hint local-path-feedback"><button class="btn" type="submit">打开路径</button></div><small id="local-path-hint">已授权目录内可直接打开子路径，支持 / 和 \\ 分隔符；完整磁盘路径需系统授权。</small><p id="local-path-feedback" class="local-path-feedback" role="status" aria-live="polite"></p><div id="local-path-guide" class="local-path-guide" hidden><p>Mac：选择文件夹时按 ⌘⇧G，粘贴路径并回车，再点“选择”。<br>Windows：选择文件夹时按 Ctrl+L，粘贴路径并回车，再确认。</p><p>挂载盘需先在系统中连接。实际预览以最终授权选择的目录为准。</p><button class="btn secondary" type="button" data-action="copy-local-path">复制路径</button><button class="btn" type="button" data-action="choose-local-folder">选择文件夹</button></div></form></details><div id="resource-dropzone" class="folder-dropzone" role="region" aria-label="拖入文件夹预览">${icon('folder')}<div><strong>拖入文件夹或图片</strong><small>预览不会上传</small></div></div><button class="btn" type="button" data-action="choose-local-folder">选择文件夹</button><button class="btn secondary" type="button" data-action="choose-local-fallback">兼容选择</button><button class="btn secondary" type="button" data-action="clear-local-folder">断开</button><small id="selected-folder-name"></small><input id="local-folder-input" type="file" webkitdirectory directory multiple hidden aria-label="选择本机文件夹"></div><div class="resource-count"><strong id="resource-count"></strong><small id="resource-selection"></small></div></div><div class="resource-filters"><label class="field"><span>搜索资源</span><input id="resource-search" type="search" placeholder="文件名或子路径" value="${escape(state.resourceQuery)}"></label><label class="field"><span>图片格式</span><select id="resource-format">${[['all','所有格式'],['image/png','PNG'],['image/jpeg','JPG'],['image/webp','WebP'],['image/gif','GIF'],['image/avif','AVIF']].map(([v,l])=>`<option value="${v}" ${state.format===v?'selected':''}>${l}</option>`).join('')}</select></label><label class="field"><span>作品用途</span><select id="resource-usage">${[['all','全部作品'],['unclassified','未分类'],['theme','主题作品'],['listing','展示作品'],['backup','备用作品']].map(([v,l])=>`<option value="${v}" ${state.usage===v?'selected':''}>${l}</option>`).join('')}</select></label></div>${editable()?`<div class="batch-bar"><button class="text-button" data-action="check-page">勾选本页</button><button class="text-button" data-action="uncheck-all">取消勾选</button><label>勾选作品设为 <select id="batch-category">${resourceCategoryOptions('')}</select></label><button class="btn secondary" data-action="batch-apply">应用分类</button></div>`:''}<nav class="resource-breadcrumbs" id="resource-breadcrumbs" aria-label="资源路径导航"></nav><div class="resource-grid" id="resource-list"></div><div id="resource-paging" class="footer-actions resource-paging"></div><div class="resource-actions"><div><p id="project-delivery-status" class="project-delivery-status" role="status" hidden></p><p id="draft-status" role="status" aria-live="polite"></p><small>本机授权与文件引用只在当前页面有效，草稿不包含本机图片内容。</small></div><button id="prepare-delivery" class="btn" data-action="prepare-delivery" aria-describedby="project-delivery-status" disabled>核对交付作品 ${icon('arrow')}</button></div></section>`}

async function showDetail(pid){const summary=state.projects.find(p=>p.id===pid);if(summary?.summaryOnly){showProjectSummary(summary);return}const d=await api(`/api/projects/${pid}`),p=d.project;modal(p.title,`<div class="detail-heading"><span class="badge">${escape(p.statusName)}</span><span class="tag">${escape(p.category)}</span>${p.assigneeName?`<span class="project-assignee">接单人：${escape(p.assigneeName)}</span>`:''}</div><p class="project-requirements">${escape(p.description)}</p><div class="detail-grid detail-grid-meta"><div><small>项目编号</small><strong>OP / ${escape(p.id.slice(0,8))}</strong></div><div><small>创建时间</small><strong>${escape(when(p.createdAt))}</strong></div><div><small>更新时间</small><strong>${escape(when(p.updatedAt))}</strong></div><div><small>来源</small><strong>${escape(p.sourceName)}</strong></div><div><small>主题作品</small><strong>${quantityLabel(p,'theme')}</strong></div><div><small>展示作品</small><strong>${quantityLabel(p,'listing')}</strong></div><div><small>制作窗口</small><strong>${p.external?'由接单平台维护':`${p.leaseHours} 小时`}</strong></div></div>${p.requirements?.fields?.length?`<h3 class="detail-title">需求明细</h3>${requirementsHTML(p)}`:''}<h3 class="detail-title">参考图</h3>${projectMediaHTML(p)}<p class="detail-copy">${escape(validationCopy(p))}${p.external?'承接、取消和进度仅记录在接单平台；只有明确交付时，才会向需求方发送交付图片及交付所需信息。':'作品将提交到当前平台，按项目保存交付版本和反馈。'}</p>${p.status==='DRAFT'&&state.user.role==='admin'?'<label class="confirm-row"><input id="publish-consent" type="checkbox"><span>已确认项目内容和素材的对外展示授权。</span></label>':''}`,`${p.status==='OPEN'?`<button class="btn" data-claim="${p.id}">承接项目</button>`:p.status==='DRAFT'&&state.user.role==='admin'?`<button class="btn" data-publish="${p.id}">发布项目</button>`:p.assigneeId===state.user.id||state.user.role==='admin'?`<button class="btn" data-delivery="${p.id}">打开项目</button>`:''}${state.user.role==='admin'&&['OPEN','DRAFT','COMPLETED','FAILED'].includes(p.status)?`<button class="btn secondary" data-archive="${p.id}">归档</button>`:''}${projectLifecycleActions(p)}`)}
function claim(pid){const p=state.projects.find(p=>p.id===pid);$('info-dialog').close();modal('开始一次新的创作',`<h3>${escape(p.title)}</h3><p class="detail-copy">承接后只在接单平台记录你的账号、制作进度和本次处理窗口。${p.external?'需求方不会收到承接、取消或进度信息；只有你明确点击交付时，才会发送交付图片及交付所需信息。':`请在 ${p.leaseHours} 小时的制作窗口内完成本次处理。`}</p><label class="confirm-row"><input id="claim-consent" type="checkbox"><span>我已了解项目要求和信息使用说明，确认承接。</span></label><p class="form-error" role="alert"></p>`,`<button class="btn" id="confirm-claim" data-confirm-claim="${pid}" disabled>确认承接</button>`,'confirm-dialog')}
function createProject(){modal('新建麻将组图项目',`<form id="project-form" class="form-stack"><label class="field"><span>项目名称</span><input name="title" maxlength="120" required></label><label class="field"><span>项目要求</span><textarea name="description" rows="5" maxlength="10000" required></textarea></label><div class="form-grid"><label class="field"><span>项目类型</span><select name="category"><option>主题组图</option><option>商品展示</option></select></label><label class="field"><span>制作窗口（小时）</span><input name="leaseHours" type="number" min="1" max="168" value="24" required></label><label class="field"><span>主题作品最少张数</span><input name="requiredTheme" type="number" min="0" max="60" value="1" required></label><label class="field"><span>展示作品最少张数</span><input name="requiredListing" type="number" min="0" max="60" value="1" required></label><label class="field"><span>每张最小宽度</span><input name="minWidth" type="number" min="1" max="20000" value="1" required></label><label class="field"><span>每张最小高度</span><input name="minHeight" type="number" min="1" max="20000" value="1" required></label></div><label class="field"><span>服务器资源子目录（可留空）</span><input name="resourcePath" placeholder="已配置资源根目录内的相对路径"><small>只使用本机文件夹时留空；不会读取任意电脑路径。</small></label><label class="confirm-row"><input name="publish" type="checkbox" checked><span>已确认展示范围，创建后发布到项目广场。</span></label><p role="alert" class="form-error"></p><button class="btn" type="submit">保存项目</button></form>`)}
async function readPreviewFile(item){if(state.resourceMode==='local'){const file=state.localFiles.get(item.path);if(!file)throw new Error('本机文件授权已失效，请重新选择目录。');return file}if(state.resourceMode==='shared')return workspaceImageFile({shared:true,previewUrl:item.previewUrl,file:{size:item.size}});const res=await fetch(item.previewUrl,{credentials:'same-origin'});if(!res.ok)throw new Error(`${item.name} 无法读取，请重新打开目录。`);return res.blob()}
async function imageDimensions(url){const image=new Image();image.src=url;await image.decode();return {width:image.naturalWidth,height:image.naturalHeight}}
async function prepareDelivery(){
  const p=activeProject();
  const blocked=projectDeliveryBlock(p,state.user);
  if(blocked){toast(blocked);return}
  if(!editable()||state.busy||(state.resourceMode==='shared'&&projectShared.busy))return;
  state.busy=true;renderResources();
  const actor=state.user?.id,projectId=state.selected,mode=state.resourceMode,hash=location.hash;
  const active=()=>actor===state.user?.id&&projectId===state.selected&&mode===state.resourceMode&&hash===location.hash&&editable();
  try{
    await saveDraft();if(!active())return;
    const images=allResourceImages();
    const choices=images.map(item=>({item,key:state.resourceCategories.get(resourceKey(item))||''}));
    const entries=choices.filter(({key})=>['theme','listing'].includes(deliveryCategory(key))).sort((a,b)=>(state.orders.get(resourceKey(a.item))||0)-(state.orders.get(resourceKey(b.item))||0));
    const groups=p.deliveryGroups||[];
    const checkGroups=items=>{
      const missing=groups.filter(group=>group.required&&!items.some(entry=>entry.key===`${group.category}:${group.key}`));
      if(missing.length)throw Error(`缺少${missing.map(group=>group.label).join('、')}图片，请检查目录或调整分组。`);
      if(items.filter(entry=>deliveryCategory(entry.key)==='theme').length<p.requiredTheme||items.filter(entry=>deliveryCategory(entry.key)==='listing').length<p.requiredListing)throw Error('主题作品或展示作品的数量未达到项目要求。');
    };
    checkGroups(entries);
    if(!entries.length)throw Error('请至少选择一张已分组的图片。');
    if(entries.length>2500)throw Error('文件夹图片过多，请选择更小的目录。');
    const maxBytes=(p.maxUploadMiB||50)*1024*1024,oversized=entries.filter(({item})=>item.size>maxBytes);
    if(oversized.length)throw Error(`有 ${oversized.length} 张原图超出单张 ${p.maxUploadMiB||50} MiB：${oversized.slice(0,6).map(({item})=>item.path).join('、')}${oversized.length>6?' 等':''}。未上传任何图片。`);
    const maxImages=groups.length?groups.reduce((n,g)=>n+g.max,0):120;
    const prepared=[],duplicates=[],hashes=new Map();
    for(const {item,key} of entries){
      if(!active())return;
      const file=await readPreviewFile(item);
      const digest=await fileSHA256(file);
      const same=hashes.get(digest);
      if(same){
        if(same.key!==key)throw Error(`「${same.item.path}」和「${item.path}」内容相同但分组不同，请核对。`);
        duplicates.push({path:item.path,kept:same.item.path});continue;
      }
      const dimensions=await projectDeliveryDimensions(item,file);
      if(dimensions.width<p.minWidth||dimensions.height<p.minHeight)throw Error(`${item.name} 未达到项目要求的图片尺寸。`);
      hashes.set(digest,{item,key});
      prepared.push({...item,...dimensions,file,hash:digest,key,category:deliveryCategory(key),groupKey:key.split(':')[1]||''});
      if(prepared.length>maxImages)throw Error(`当前交付规则最多允许 ${maxImages} 张图片，请检查分组。`);
      const group=groups.find(group=>key===`${group.category}:${group.key}`);
      if(group&&prepared.filter(entry=>entry.key===key).length>group.max)throw Error(`${group.label}最多${group.max}张，请整理目录。`);
    }
    if(!active())return;
    checkGroups(prepared);
    const staging=await planStaging(projectId,prepared);
    if(!active())return;
    state.prepared=prepared;
    state.deliveryReview={staging,duplicates,excluded:choices.filter(({key})=>!key||key==='backup').map(({item,key})=>({path:item.path,reason:key==='backup'?'备用作品':'分组未识别'}))};
    state.submitKey=state.submitKey||crypto.randomUUID();showDeliveryReview();
  }finally{state.busy=false;if(active())renderResources()}
}
async function projectDeliveryDimensions(item,file){
  if(item.width&&item.height)return {width:item.width,height:item.height};
  const url=URL.createObjectURL(file);
  try{return await imageDimensions(url)}finally{URL.revokeObjectURL(url)}
}
function showDeliveryReview(){
  const p=activeProject(),{duplicates,excluded,staging}=state.deliveryReview||{duplicates:[],excluded:[]};
  const groupRows=deliveryChoices().map(([key,label])=>{
    const images=state.prepared.map((item,index)=>({item,index})).filter(({item})=>deliveryKey(item)===key);
    if(!images.length)return '';
    return `<details class="project-delivery-review-group"><summary>${escape(label)} · ${images.length} 张</summary><div class="review-grid">${images.map(({item,index})=>`<article class="review-item"><img loading="lazy" src="${escape(item.previewUrl)}" alt="${escape(item.name)}"><strong>${escape(item.path)}</strong><small>${item.width} × ${item.height} · ${formatBytes(item.size)}</small><div><button type="button" class="text-button" data-reorder="${index}" data-direction="-1">前移</button><button type="button" class="text-button" data-reorder="${index}" data-direction="1">后移</button></div></article>`).join('')}</div></details>`;
  }).join('');
  const skipped=duplicates.length+excluded.length;
  const blocked=p.external&&(p.deliveryGroups?.length||0)>0&&p.structuredFolderDelivery!==true;
  modal('核对本次交付',`<div class="project-delivery-review"><h3>${escape(p.title)} · ${state.prepared.length} 张</h3>
    ${state.resourceMode==='shared'?`<p class="detail-copy">共享文件夹 · ${escape(projectShared.work)}</p>`:state.resourceMode==='local'?`<p class="detail-copy">本机文件夹 · ${escape(state.localRootName)}</p>`:''}
    <p class="detail-copy">${p.external?'确认后，平台会发送下列图片并更新来源任务结果。原图会包含自身的文件元数据。':'确认后，图片将保存为本项目的新交付版本。'}</p>
    ${staging?`<p class="detail-copy">共 ${formatBytes(state.prepared.reduce((n,item)=>n+item.file.size,0))} 原图 · 单张上限 ${p.maxUploadMiB||50} MiB${staging.reusable?` · 可续用已暂存的 ${staging.reusable} 张` :''}</p>`:''}
    ${state.user.role==='admin'&&p.assigneeId!==state.user.id?`<p class="detail-copy">本次由管理员代交付，承接人仍为${escape(p.assigneeName||'项目当前承接人')}。</p>`:''}
    ${groupRows}${skipped?`<details class="project-delivery-review-group"><summary>本次略过 ${skipped} 张${duplicates.length?` · 同组重复 ${duplicates.length} 张`:''}${excluded.length?` · 未分组或备用 ${excluded.length} 张`:''}</summary><ul>${duplicates.map(({path,kept})=>`<li>${escape(path)} · 与 ${escape(kept)} 重复</li>`).join('')}${excluded.map(({path,reason})=>`<li>${escape(path)} · ${escape(reason)}</li>`).join('')}</ul></details>`:''}
    ${blocked?'<p class="notice" role="alert">当前服务尚未加载新版结构化交付，请等待服务更新。</p>':''}
    <p id="submission-status" role="status" aria-live="polite"></p><p class="form-error" role="alert"></p></div>`,
    `<button class="btn secondary" data-close="confirm-dialog">返回整理</button><button class="btn" id="confirm-delivery" data-action="submit-delivery" ${blocked?'disabled':''}>确认正式交付</button>`,'confirm-dialog');
}
function loadTransferredWorkspace(transfer){
  resetLocalFolder();
  state.resourceMode='local';
  state.localRootName=transfer.root||'本机作品';
  state.localPathInput='';
  state.prepared=[];state.submitKey='';
  for(const {path,file} of transfer.entries){
    const previewUrl=URL.createObjectURL(file);
    state.localObjectUrls.add(previewUrl);state.localFiles.set(path,file);
    const ext=file.name.split('.').at(-1).toLowerCase();
    state.localEntries.push({type:'image',name:file.name,path,size:file.size,modifiedAt:new Date(file.lastModified).toISOString(),mimeType:file.type||(/^jpe?g$/.test(ext)?'image/jpeg':`image/${ext}`),previewUrl});
  }
  onResourcesLoaded();
}
function showReplacementReview(submissionId,assetId,detail=state.detail){
  const submission=detail?.submissions?.find(record=>record.id===submissionId);
  const asset=submission?.assets.find(item=>item.id===assetId);
  if(!detail?.project.canSupplementDelivery||submission?.job?.status!=='SENT'||!asset?.canReplace)return;
  const suggested=selectedReplacementFile();
  modal('更新单张作品',`<form id="replace-delivery-form" class="form-stack" data-project="${escape(detail.project.id)}" data-submission="${escape(submissionId)}" data-asset="${escape(assetId)}" data-key="${crypto.randomUUID()}">
    <p>${escape(detail.project.title)} · ${escape(asset.name)}</p>
    ${asset.sourceOnly?`<a class="text-button" href="${escape(deliveryAssetURL(asset,submission))}" target="_blank" rel="noopener noreferrer">查看当前来源原图</a>`:`<img class="large-preview" src="${escape(deliveryAssetURL(asset,submission))}" alt="当前交付图片">`}
    ${suggested?`<p>已选新版原图 ${escape(suggested.name)}</p>`:''}
    <label class="field"><span>${suggested?'改选新版原图':'选择新版原图'}</span><input type="file" name="image" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" ${suggested?'':'required'}></label>
    <p role="status" data-replace-progress></p><p class="form-error" role="alert"></p></form>`,
    '<button type="button" class="btn secondary" data-close="confirm-dialog">取消</button><button type="submit" class="btn" form="replace-delivery-form">确认回传新版</button>','confirm-dialog');
  return true;
}
function selectedReplacementFile(){
  const transfer=workspaceDeliveryTransfer;
  return transfer?.actor===state.user?.id&&location.hash===`#delivery/${encodeURIComponent(state.selected)}//replace`&&transfer.entries.length===1?transfer.entries[0].file:null;
}
async function fileSHA256(file){
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),byte=>byte.toString(16).padStart(2,'0')).join('');
}
function planStaging(project,items,options={}){
  return api(`/api/projects/${encodeURIComponent(project)}/staging-plan`,{method:'POST',body:{entries:items.map(item=>({sha256:item.hash,size:item.file.size})),...options}});
}
async function stageOriginal(project,{file,name,mimeType,hash},query=''){
  const actor=state.user?.id;
  for(let attempt=0;;attempt++){
    if(!actor||state.user?.id!==actor)throw Error('账号已变化，已停止暂存。');
    try{return await api(`/api/projects/${encodeURIComponent(project)}/uploads${query}`,{method:'POST',headers:{'Content-Type':file.type||mimeType,'X-File-Name':encodeURIComponent(name),'X-File-SHA256':hash},body:file});}
    catch(error){
      if(error.code!=='STAGING_BUSY'||attempt>=5)throw error;
      await new Promise(resolve=>setTimeout(resolve,500*2**attempt));
    }
  }
}
async function submitReplacement(form,button){
  if(state.busy)return;
  const file=form.elements.image.files[0]||selectedReplacementFile();
  if(!file)return;
  const {project,submission,asset,key}=form.dataset;
  const url=`/api/projects/${encodeURIComponent(project)}`;
  const query=new URLSearchParams({replaceSubmission:submission,replaceAsset:asset});
  const message=form.querySelector('[data-replace-progress]');
  state.busy=true;if(button)button.disabled=true;
  try{
    message.textContent='正在传入新版原图…';
    const ext=file.name.split('.').at(-1).toLowerCase();
    let stagedId=form.dataset.stagedId;
    if(!stagedId||form.stagedFile!==file){
      const item={file,name:file.name,mimeType:/^jpe?g$/.test(ext)?'image/jpeg':`image/${ext}`,hash:await fileSHA256(file)};
      const plan=await planStaging(project,[item],{reserve:true,replacement:{submissionId:submission,assetId:asset}});
      stagedId=plan.assets[0]?.id||(await stageOriginal(project,item,`?${query}`)).asset.id;
      form.dataset.stagedId=stagedId;form.stagedFile=file;
    }
    await api(`${url}/submissions`,{method:'POST',body:{confirm:true,requestKey:key,replacement:{submissionId:submission,assetId:asset},assets:[{id:stagedId}]}});
    workspaceDeliveryTransfer=null;
    $('confirm-dialog').close();await refreshProjects();if(route()==='feedback')await openProject(project);else await render();
  }catch(error){message.textContent='';formError(form,error.message)}
  finally{state.busy=false;if(button)button.disabled=false}
}
async function submitDelivery(){
  if(state.busy||!state.prepared.length||!$('confirm-dialog')?.open||$('confirm-delivery')?.disabled)return;
  state.busy=true;const button=$('confirm-delivery'),progress=$('submission-status');button.disabled=true;
  const pid=state.selected,actor=state.user?.id,key=state.submitKey,items=state.prepared;
  const assertActive=()=>{if(actor!==state.user?.id||pid!==state.selected||key!==state.submitKey)throw Error('项目或账号已变化，已停止暂存。')};
  try{
    let assets=stagedSubmission?.key===key?stagedSubmission.assets:null;
    if(!assets){
      progress.textContent='正在核对哪些原图已暂存…';
      const plan=await planStaging(pid,items,{reserve:true});assertActive();
      const reusable=new Map(plan.assets.map(item=>[item.sha256,item.id]));assets=[];
      for(const [index,item] of items.entries()){
        assertActive();
        const staged=reusable.get(item.hash);
        progress.textContent=`${staged?'复用暂存':'正在传入'} ${index+1} / ${items.length} · ${item.path}`;
        const assetId=staged||(await stageOriginal(pid,item)).asset.id;
        assets.push({id:assetId,category:item.category,...item.groupKey?{groupKey:item.groupKey}:{}});
      }
      stagedSubmission={key,assets};
    }
    assertActive();progress.textContent='正在保存交付记录…';
    const result=await api(`/api/projects/${encodeURIComponent(pid)}/submissions`,{method:'POST',body:{confirm:true,requestKey:key,assets}});
    assertActive();$('confirm-dialog').close();stagedSubmission=null;state.prepared=[];state.submitKey='';
    await refreshProjects();await render();
    toast(result.project.external?(state.detail?.submissions?.find(s=>s.id===result.submission.id)?.status==='SENT'?'来源已确认任务结果。':'交付已提交，请查看交付记录。'):'作品已提交并保存交付版本。');
  }catch(error){
    if(error.code==='STAGING_MISSING')stagedSubmission=null;
    const notice=$('confirm-dialog')?.querySelector('[role="alert"]');
    if(notice)notice.textContent=`${error.message} 已暂存的原图可继续使用。`;
    button.disabled=false;button.textContent='继续本次交付';
  }finally{state.busy=false}
}
async function watchProjectDelivery(projectId,submissionId){
  const actor=state.user?.id,hash=location.hash,key=JSON.stringify([actor,hash,projectId,submissionId]);
  if(projectDeliveryWatch?.key===key)return;
  const watch={key};projectDeliveryWatch=watch;
  const active=()=>projectDeliveryWatch===watch&&route()==='delivery'&&hash===location.hash&&state.selected===projectId&&state.user?.id===actor;
  try{
    while(active()){
      await new Promise(resolve=>setTimeout(resolve,3500));
      if(!active())return;
      if(document.hidden)continue;
      let detail;
      try{detail=await api(`/api/projects/${encodeURIComponent(projectId)}`)}catch(error){if(error.status===401||error.status===403||error.status===404)return;continue}
      if(!active())return;
      const submission=detail.submissions?.find(record=>record.id===submissionId);
      if(!submission)return;
      state.detail=detail;
      state.projects=state.projects.map(project=>project.id===projectId?detail.project:project);
      if(deliveryJobActive(submission.job)){
        const progress=Array.from(document.querySelectorAll('[data-delivery-progress]')).find(node=>node.dataset.deliveryProgress===submissionId);
        const message=deliveryJobMessage(submission);
        if(progress&&progress.textContent!==message)progress.textContent=message;
        continue;
      }
      await render();
      if(active())toast(submission.status==='SENT'?'来源已确认任务结果。':'交付结果需要查看，请打开本页的交付记录。');
      return;
    }
  }finally{if(projectDeliveryWatch===watch)projectDeliveryWatch=null}
}
function messages(){return heading('消息中心','平台操作和交付提醒。需求方反馈请到反馈中心查看。',state.notifications.some(n=>!n.read_at)?'<button class="text-button" data-action="read-messages">全部标为已读</button>':'')+`<section class="panel">${state.notifications.length?state.notifications.map(n=>`<article class="message"><div class="source-icon">${icon('bell')}</div><div><h3>${escape(n.title)}${!n.read_at?' · 未读':''}</h3><p>${escape(n.body)}</p><small>${when(n.created_at)}</small>${n.project_id?`<button class="text-button" data-delivery="${n.project_id}">查看项目</button>`:''}</div></article>`).join(''):blank('暂无消息','平台通知会显示在这里；需求方的文字反馈和逐图评价集中在反馈中心。')}</section>`}
async function activity(){return activityPage()}

let overviewSource='';
function overviewAttention(projects,sources){
  const projectsHTML=projects.map(p=>{
    const status=p.status==='NEEDS_ATTENTION'?'交付需要核对':p.status==='CHANGES_REQUESTED'?'需要调整':Date.parse(p.leaseUntil)<=Date.now()?'制作期限已到':'24 小时内到期';
    return `<article class="message"><div><h3>${escape(p.title)}</h3><p>${escape(status)} · ${escape(p.assignee||'未分配')} · 更新于 ${escape(when(p.updatedAt))}</p>${p.leaseUntil?`<p>制作期限 ${escape(when(p.leaseUntil))}</p>`:''}<button type="button" class="text-button" data-delivery="${escape(p.id)}">打开项目</button></div></article>`;
  });
  const sourcesHTML=sources.map(s=>`<article class="message"><div><h3>${escape(s.name)}</h3><p>${s.kind==='pending'?'待处理项目':'全部来源信息'}${s.status==='failed'?'读取失败':'未读完'}${s.checkedAt?` · ${escape(when(s.checkedAt))}`:''}${s.nextPage?` · 从第 ${s.nextPage} 页续读`:''}</p><button type="button" class="text-button" data-overview-source="${escape(s.id)}">查看来源状态</button></div></article>`);
  return `<section class="panel"><h2>优先跟进</h2>${[...projectsHTML,...sourcesHTML].join('')||'<p class="detail-copy">当前没有需要跟进的项目或来源读取。</p>'}</section>`;
}
async function overview(){
  const data=await api('/api/admin/overview'),count=status=>data.counts.find(c=>c.status===status)?.count||0;
  const metrics=[['待承接',count('OPEN')],['制作中',count('PROCESSING')+count('CHANGES_REQUESTED')],['待反馈',count('SUBMITTED')],['需要处理',count('NEEDS_ATTENTION')+count('CLAIM_PENDING')]];
  const jobs=data.jobs.map(job=>{
    const status={PENDING:'已保存，待发送',RUNNING:'正在发送',UNCERTAIN:'结果待管理员核对',FAILED:'发送失败，请查看记录后续传'}[job.status]||'查看交付状态';
    return `<article class="message"><div><h3>${escape(job.title||'项目交付')}</h3><p>${escape(status)} · 更新于 ${escape(when(job.updatedAt))}</p>${job.error?`<p>${escape(job.error)}</p>`:''}<button type="button" class="text-button" data-delivery="${escape(job.project_id)}">查看交付记录</button></div></article>`;
  });
  return heading('运营概览','查看项目状态、成员负载和需要跟进的事项。','<div class="footer-actions overview-record-link"><button type="button" class="btn secondary" data-route="activity">查看最近操作</button><button type="button" class="text-button" data-action="refresh">刷新数据</button></div>')+
    `<div class="metrics">${metrics.map(([label,n])=>`<article class="metric"><span>${label}</span><strong>${n}</strong></article>`).join('')}</div>`+
    overviewAttention(data.attention||[],data.sources||[])+
    `<section class="panel"><h2>成员制作安排</h2><div class="table-wrap"><table class="table"><thead><tr><th>成员</th><th>角色</th><th>处理中项目</th></tr></thead><tbody>${data.members.map(m=>`<tr><td>${escape(m.name)}</td><td>${m.role==='admin'?'管理员':'创作成员'}</td><td>${m.activeProjects}</td></tr>`).join('')}</tbody></table></div></section>`+
    (jobs.length?`<section class="panel"><h2>交付跟进</h2>${jobs.join('')}</section>`:'');
}
async function members(){const d=await api('/api/admin/users');return heading('成员管理',state.ssoRequired?'身份由美术工作台统一管理，制作与交付按成员记录。':'开发环境可创建测试成员账号。',state.ssoRequired?'':'<button class="btn" data-action="create-member">新增成员</button>')+`<section class="panel"><div class="notice">${state.ssoRequired?'成员从 ArtAI 集栈首次进入后建立身份映射；入口授权以美术工作台为准，本平台可额外暂停访问。':'当前为本机开发账号模式；正式成员入口必须启用工作台统一身份。'}</div><div class="table-wrap"><table class="table"><thead><tr><th>成员</th><th>登录名</th><th>角色</th><th>状态</th><th>操作</th></tr></thead><tbody>${d.users.map(u=>`<tr><td>${escape(u.name)}</td><td>${escape(u.workbenchUserId||u.username)}</td><td>${u.role==='admin'?'管理员':'创作成员'}</td><td>${u.active?'启用':'停用'}</td><td>${u.id!==state.user.id?`<button type="button" class="btn secondary member-action" data-toggle-user="${escape(u.id)}" data-active="${u.active?'false':'true'}">${u.active?'停用':'启用'}</button>`:'<span class="badge">当前账号</span>'}</td></tr>`).join('')}</tbody></table></div></section>`}
function createMember(){modal('新增成员',`<form id="member-form" class="form-stack"><label class="field"><span>显示名称</span><input name="name" required maxlength="60"></label><label class="field"><span>登录名</span><input name="username" autocomplete="username" required pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{2,39}" minlength="3" maxlength="40"></label><label class="field"><span>初始密码</span><input name="password" type="password" autocomplete="new-password" required minlength="12" maxlength="128"><small>至少 12 位，由成员通过安全渠道取得，登录后可自行修改。</small></label><label class="field"><span>角色</span><select name="role"><option value="member">创作成员</option><option value="admin">管理员</option></select></label><p class="form-error" role="alert"></p><button class="btn" type="submit">创建账号</button></form>`)}
async function sources(){const [d,readiness]=await Promise.all([api('/api/admin/sources'),api('/api/admin/readiness')]);state.sources=d.sources;return heading('接入设置','平台服务端统一接入；成员无需配置凭证。','<button class="btn secondary" data-records-open="observations">管理检查摘要</button><button class="btn secondary" data-action="import-server-source">导入服务端配置</button><button class="btn secondary" data-action="import-source">导入连接配置</button><button class="btn" data-action="create-source">新增渠道</button>')+`<details class="panel"><summary>查看接入与使用状态</summary>${readinessHTML(readiness)}</details>`+`<div class="notice workspace-notice">已接通的来源可直接读取需求。已启用自动展示的渠道，读取成功后进入项目广场；只有确认交付才发送选定作品。</div><div class="stack">${d.sources.length?d.sources.map(s=>`<section class="panel" data-source-panel="${escape(s.id)}"><div class="source-card"><div class="source-icon">${icon('link')}</div><div class="source-copy"><h3>${escape(s.name)}</h3><p>${escape(s.endpoint)}</p><small>凭证已加密保存</small></div><span class="source-status">${s.enabled?'已启用':s.tools.length?'已验证 · 未启用':'待验证'} · ${s.config.autoPublish?'需求直接展示':'需求待审核'}</span></div><div class="footer-actions"><button class="btn secondary" data-source-test="${s.id}">检查连接</button>${s.tools.length?`<button class="btn secondary" data-source-enable="${s.id}" data-enabled="${s.enabled?'false':'true'}">${s.enabled?'停用':'启用'}</button>`:''}${s.enabled?sourceReadControls(s):''}<button class="text-button" data-source-config="${s.id}">查看字段设置</button>${s.tools.length?`<button class="text-button" data-source-schema="${s.id}">查看已核验工具</button>`:''}<button class="text-button" data-source-projects="${s.id}">查看来源项目</button></div>${s.enabled?sourceReadScheduleForm(s):''}<div class="source-observations"><p>已保存 ${s.projects.total} 项 · 待审核 ${s.projects.drafts} 项 · 待承接 ${s.projects.open} 项</p><p>${escape(sourceSyncSummary(s))}</p><p>${escape(sourceFeedbackTimeLabel(s.feedbackSync||{}))} · ${escape(sourceScheduleLabel(s.readSchedule))}</p>${s.observations.filter(o=>!['sync','feedback'].includes(o.kind)).map(o=>`<p>最近检查 · ${when(o.checkedAt)} · ${o.outcome==='failed'?escape(o.detail.message):'工具检查通过'}</p>`).join('')}</div><small>${s.tools.length?(s.capabilities.upload?'支持需求读取与作品接收；展示方式以本渠道设置为准。':'任务连接可用；来源尚未提供文件接收能力，暂不能交付本机图片。'):'尚未连接，不会自动读取或处理任务。'}</small></section>`).join(''):blank('尚未添加合作渠道','请登记已获授权的来源配置，检查连接后读取待处理需求。')}</div>`}
function createSource(){modal('新增合作渠道',`<form id="source-form" class="form-stack"><label class="field"><span>渠道名称</span><input name="name" maxlength="120" required></label><label class="field"><span>远程连接地址</span><input name="endpoint" type="url" placeholder="https://example.com/mcp" required></label><label class="field"><span>连接凭证</span><input name="credential" type="password" autocomplete="off" required><small>只填写当前新签发的凭证；不粘贴整个配置或脚本。</small></label><details><summary>字段映射（按来源实际契约核对）</summary><label class="field"><span>配置 JSON</span><textarea name="config" rows="12" spellcheck="false">${escape(JSON.stringify({listTool:'image_set_task_list',updateTool:'image_set_task_update',uploadTool:'file_upload',itemsPath:'tasks',idPath:'id',titlePath:'title',descriptionPath:'description',feedbackPath:'feedback',ratingsPath:'imageRatings',pageParam:'page',pageSizeParam:'pageSize',pageSize:50,maxPages:20,maxUploadMiB:10},null,2))}</textarea></label></details><div class="notice">保存后仍为停用状态。不会运行配置附带的脚本、指令或本地服务。首次真实连接前请核对合作权限、分页和状态字段。</div><p class="form-error" role="alert"></p><button class="btn" type="submit">保存待验证配置</button></form>`)}
function feedbackForm(submissionId){const s=state.detail.submissions.find(s=>s.id===submissionId);modal('项目反馈',`<form id="feedback-form" class="form-stack" data-submission-id="${s.id}"><p>项目：${escape(state.detail.project.title)} · 第 ${s.version} 版</p><label class="field"><span>结论</span><select name="decision"><option value="revision">需要调整</option><option value="confirmed">确认作品</option></select></label><label class="field"><span>项目反馈</span><textarea name="message" rows="4" maxlength="5000" required></textarea></label><h3>逐图评价（可选）</h3>${s.assets.map(a=>`<div class="rating-form-row" data-rating-asset="${a.id}"><img src="${a.url}" alt="${escape(a.name)}"><div><strong>${escape(a.name)}</strong><label class="field"><span>评价</span><select data-rating><option value="">不评价</option><option value="like">点赞</option><option value="dislike">差评</option></select></label><label class="field"><span>图片说明（可选）</span><input data-rating-note maxlength="1000"></label></div></div>`).join('')}<p class="form-error" role="alert"></p><button class="btn" type="submit">保存并通知成员</button></form>`)}
function accountForm(){modal('账号设置',`<form id="password-form" class="form-stack"><p>${escape(state.user.name)} · ${escape(state.user.username)}</p><label class="field"><span>当前密码</span><input name="currentPassword" type="password" autocomplete="current-password" required></label><label class="field"><span>新密码</span><input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" required></label><label class="field"><span>确认新密码</span><input name="confirmation" type="password" autocomplete="new-password" minlength="12" maxlength="128" required></label><p class="form-error" role="alert"></p><button class="btn" type="submit">更新密码</button></form>`)}
function confirmAction(title,message,fn){modal(title,`<p class="detail-copy">${escape(message)}</p><p class="form-error" role="alert"></p>`,`<button class="btn secondary" data-close="confirm-dialog">取消</button><button class="btn" id="action-confirm">确认</button>`,'confirm-dialog');$('action-confirm').onclick=async()=>{const button=$('action-confirm');button.disabled=true;try{await fn();$('confirm-dialog').close()}catch(e){$('confirm-dialog').querySelector('[role="alert"]').textContent=e.message;button.disabled=false}}}
async function openProject(pid){if(state.selected&&state.selected!==pid){await saveDraft();clearTimeout(draftTimer);resourceRequest++;dropRequest++;resetProjectShared();state.selected='';state.detail=null;resetLocalFolder();state.serverAll.clear();state.resourceCategories.clear();state.orders.clear();state.resourceEntries=[];state.draft=null;state.draftStatus='';state.prepared=[];state.submitKey='';state.resourceMode='local';state.resourcePath='';state.resourceQuery='';state.format='all';state.usage='all'}state.selected=pid;go(`delivery/${pid}`)}
async function render(){if(!state.user){renderAuth();return}const request=++renderRequest,current=route();if(current!=='workspace'&&typeof leaveWorkspace==='function')leaveWorkspace();if(current!=='activity'&&typeof stopActivityLive==='function')stopActivityLive();if(['overview','sources','members','activity'].includes(current)){if(state.user.role!=='admin'){go('market');return}state.mode='admin'}nav();document.title=`${routeNames[current]} · OrderPlatform`;try{
  if(current==='delivery'){
    const pid=location.hash.split('/')[1]||state.selected;if(pid){if(state.selected!==pid){resetProjectShared();state.selected='';state.detail=null;resetLocalFolder();state.serverAll.clear();state.resourceCategories.clear();state.orders.clear();state.resourceEntries=[];state.draft=null;state.prepared=[];state.submitKey='';state.resourceMode='local';state.resourcePath='';state.draftStatus='';state.selected=pid}const detail=await api(`/api/projects/${encodeURIComponent(pid)}`);if(request!==renderRequest)return;state.detail=detail;state.projects=state.projects.map(p=>p.id===pid?detail.project:p);if(state.draft&&state.draft.runId!==detail.project.runId){state.draft=null;state.resourceCategories.clear();state.orders.clear()}if(!state.draft&&editable()){const result=await api(`/api/projects/${pid}/draft`);if(request!==renderRequest)return;state.draft=result.draft?{...result.draft,runId:detail.project.runId}:null;if(result.draft)state.draftStatus='已找到已保存的分类草稿，请重新选择相同目录并核对作品。'}}const folder=typeof deliveryFolderFromHash==='function'?deliveryFolderFromHash(2):'';
    const useShortcut=folder&&state.detail&&projectShared.shortcut!==location.hash&&!projectDeliveryBlock(state.detail.project,state.user)&&!state.busy;
    if(useShortcut){projectShared.shortcut=location.hash;state.resourceMode='shared'}
    const transfer=location.hash.endsWith('//local')&&workspaceDeliveryTransfer?.actor===state.user.id?workspaceDeliveryTransfer:null;
    if(transfer&&!projectDeliveryBlock(state.detail?.project,state.user)){
      workspaceDeliveryTransfer=null;
      loadTransferredWorkspace(transfer);
    }
    $('main-content').innerHTML=delivery();
    if(state.detail&&editable()){if(state.resourceMode==='server')await loadResources();else{renderResources();if(state.resourceMode==='shared')void loadProjectSharedFolders(1,useShortcut?folder:'')}}if(request===renderRequest){void recordPageVisit('delivery',pid);const submission=state.detail?.submissions?.find(record=>deliveryJobActive(record.job));if(submission)void watchProjectDelivery(pid,submission.id)}return;
  }
  let html;if(current==='workspace'){if(typeof stopSharedGallery==='function')stopSharedGallery();$('main-content').innerHTML='<section class="panel shared-loading" role="status">正在读取作品目录，请稍候…</section>';html=await workspacePage();}else if(current==='packages')html=await packageDeliveryPage();else if(current==='market')html=market();else if(current==='mine')html=mine();else if(current==='archived')html=archivedProjects();else if(current==='feedback')html=await feedbackPage(request);else if(current==='overview')html=await overview();else if(current==='members')html=await members();else if(current==='sources')html=await sources();else if(current==='activity')html=await activity();else if(current==='messages'){const result=await api('/api/notifications');state.notifications=result.notifications;html=messages()}
  if(request!==renderRequest||current!==route())return;if(current==='workspace'&&typeof stopSharedGallery==='function')stopSharedGallery();$('main-content').innerHTML=html;if(current==='workspace'&&typeof startSharedGallery==='function')startSharedGallery();if(current==='activity'){activityControls();startActivityLive()}if(current==='market'){filterCards();void refreshMarketReadTime()}if(current==='sources'&&overviewSource){const target=[...document.querySelectorAll('[data-source-panel]')].find(node=>node.dataset.sourcePanel===overviewSource);overviewSource='';target?.scrollIntoView({block:'start'});target?.querySelector('[data-source-sync]')?.focus({preventScroll:true});}void recordPageVisit(current);
}catch(e){if(request===renderRequest&&state.user)$('main-content').innerHTML=blank('暂时无法打开此页面',e.message,`<button class="btn secondary" data-action="refresh">重试</button>`)}}
async function handleClick(event){const target=event.target.closest('button,a'),projectCard=event.target.closest('[data-project-card]');if(!target&&!projectCard)return;
  if(projectCard&&!target){if(!event.target.closest('input,select,textarea,details'))await openProjectCard(projectCard.dataset.projectCard);return}
  if(target.dataset.close){if(state.busy){toast('提交正在处理中，请等待结果。');return}$(target.dataset.close).close();return}
  if(target.dataset.route){if(target.closest('.mobile-more-menu'))$('info-dialog').close();go(target.dataset.route);return}
  if(!state.user){if(target.dataset.action==='reconnect'){if(state.ssoRequired)requestWorkbenchIdentity();else await bootstrap()}return}
  if(target.dataset.filter){state.filter=target.dataset.filter;document.querySelectorAll('[data-filter]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.filter===state.filter)));filterCards();return}
  if(target.dataset.save){const pid=target.dataset.save,saved=!state.saved.has(pid);await api(`/api/projects/${pid}/favorite`,{method:'POST',body:{saved}});saved?state.saved.add(pid):state.saved.delete(pid);filterCards();return}
  if(target.dataset.detail){await showDetail(target.dataset.detail);return}
  if(target.dataset.feedbackCard!==undefined){
    const card=feedbackState.entries?.[Number(target.dataset.feedbackCard)];
    if(card){
      const request=renderRequest,actor=state.user.id,opening=Symbol();feedbackState.opening=opening;target.disabled=true;
      let entry;
      try{({entry}=await api(`/api/feedback/snapshots/${encodeURIComponent(card.id)}`));}finally{target.disabled=false}
      if(route()!=='feedback'||renderRequest!==request||state.user?.id!==actor||feedbackState.opening!==opening)return;
      const project=state.projects.find(item=>item.id===entry.projectId);
      const footer=projectWorkAccess(project,state.user)&&project.status!=='ARCHIVED'
        ?`<button type="button" class="btn" data-feedback-delivery="${escape(project.id)}">打开项目交付</button>`:'';
      modal('来源信息与反馈',feedbackEntryHTML(entry),`<button type="button" class="btn secondary" data-feedback-task-history="${escape(entry.externalTaskId)}">查看该任务的历史快照</button>${footer}`);
    }
    return;
  }
  if(target.dataset.feedbackTaskHistory){$('info-dialog').close();feedbackState.task=target.dataset.feedbackTaskHistory;feedbackState.query='';feedbackState.sourceId='';feedbackState.attention=false;feedbackState.projectId='';feedbackState.history=true;feedbackState.before='';feedbackState.pages=[];await render();return}
  if(target.dataset.feedbackLocateProject){
    const actor=state.user.id,projectId=target.dataset.feedbackLocateProject,submissionId=target.dataset.feedbackLocateSubmission,assetId=target.dataset.feedbackLocateAsset;
    await openProject(projectId);
    for(let attempt=0;attempt<30;attempt++){
      if(state.user?.id!==actor)return;
      const image=document.querySelector(`[data-image-submission="${CSS.escape(submissionId)}"][data-delivery-image="${CSS.escape(assetId)}"]`);
      if(image){image.scrollIntoView({behavior:'smooth',block:'center'});image.focus({preventScroll:true});toast('已定位到对应交付版本的原图。');return}
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    toast('对应交付版本暂不可见，请在交付记录中展开对应版本核对。');return;
  }
  if(target.dataset.feedbackReplaceProject){
    const actor=state.user.id,hash=location.hash;
    const detail=await api(`/api/projects/${encodeURIComponent(target.dataset.feedbackReplaceProject)}`);
    if(state.user?.id!==actor||location.hash!==hash||!$('info-dialog').open)return;
    if(showReplacementReview(target.dataset.feedbackReplaceSubmission,target.dataset.feedbackReplaceAsset,detail))$('info-dialog').close();
    else toast('这张图的交付状态已变化，请刷新反馈或打开交付记录核对。');
    return;
  }
  if(target.dataset.feedbackContinue!==undefined){syncAllSourceFeedback(true);return}
  if(target.dataset.feedbackDelivery){$('info-dialog').close();await openProject(target.dataset.feedbackDelivery);return}
  if(target.dataset.feedbackSync){syncProjectFeedback(target.dataset.feedbackSync);return}
  if(target.dataset.feedbackAllSync!==undefined){syncAllSourceFeedback();return}
  if(target.dataset.feedbackNext){feedbackState.pages.push(feedbackState.before);feedbackState.before=target.dataset.feedbackNext;await render();return}
  if(target.dataset.release){await cancelProjectClaim(target.dataset.release);return}
  if(target.dataset.restore){await restoreArchivedProject(target.dataset.restore);return}
  if(target.dataset.claim){claim(target.dataset.claim);return}
  if(target.dataset.confirmClaim){
    const pid=target.dataset.confirmClaim,actor=state.user.id;target.disabled=true;
    let result;try{result=await api(`/api/projects/${encodeURIComponent(pid)}/claim`,{method:'POST',body:{confirm:$('claim-consent').checked}})}catch(e){await showClaimFailure(e,pid,actor);return}
    if(state.user?.id===actor)finishProjectClaim(result.project);return;
  }
  if(target.dataset.checkLocalClaim){target.disabled=true;await showClaimFailure(new Error('尚未核对'),target.dataset.checkLocalClaim,state.user.id);return}
  if(target.dataset.delivery){$('confirm-dialog').close();$('info-dialog').close();await openProject(target.dataset.delivery);return}
  if(target.dataset.publish){if(!$('publish-consent')?.checked)throw new Error('请先确认项目内容和展示授权。');await api(`/api/projects/${target.dataset.publish}/publish`,{method:'POST',body:{confirm:true}});$('info-dialog').close();await refreshProjects();await render();return}
  if(target.dataset.archive){const pid=target.dataset.archive;confirmAction('归档项目','归档后项目从项目广场和我的项目收起，可在“已归档”查阅；作品及反馈记录保留，此操作仅影响本平台。',async()=>{await api(`/api/projects/${pid}/archive`,{method:'POST',body:{}});$('info-dialog').close();await refreshProjects();await render()});return}
  if(target.dataset.resourceMode){if(!state.busy){await saveDraft();switchResourceMode(target.dataset.resourceMode)}return}
  if(target.dataset.projectSharedPage){if(!state.busy)await loadProjectSharedFolders(Number(target.dataset.projectSharedPage));return}
  if(target.dataset.projectSharedWork){await saveDraft();await selectProjectSharedWork(target.dataset.projectSharedWork);return}
  if(target.dataset.folder!==undefined){state.resourcePage=0;if(state.resourceMode==='server')await loadResources(target.dataset.folder);else{if(state.resourceMode==='shared')projectShared.prefix=target.dataset.folder;else state.localPrefix=target.dataset.folder;renderResources()}return}
  if(target.dataset.localPath!==undefined){state.resourcePage=0;if(state.resourceMode==='shared')projectShared.prefix=target.dataset.localPath;else state.localPrefix=target.dataset.localPath;renderResources();return}
  if(target.dataset.breadcrumbRoot!==undefined){state.resourcePage=0;if(state.resourceMode==='server')await loadResources('');else{if(state.resourceMode==='shared')projectShared.prefix='';else state.localPrefix='';renderResources()}return}
  if(target.dataset.path!==undefined){await loadResources(target.dataset.path);return}
  if(target.dataset.resourcePage!==undefined){state.resourcePage=Math.max(0,Number(target.dataset.resourcePage));renderResources();return}
  if(target.dataset.preview){const e=allResourceImages().find(i=>i.path===target.dataset.preview);if(e)modal(e.name,`<img class="large-preview" src="${escape(e.previewUrl)}" alt="${escape(e.name)}"><p class="detail-copy">${escape(e.path)} · ${formatBytes(e.size)}${e.width?` · ${e.width} × ${e.height}`:''}</p>`);return}
  if(target.dataset.reorder!==undefined){const index=Number(target.dataset.reorder),direction=Number(target.dataset.direction),item=state.prepared[index];let other=index+direction;while(other>=0&&other<state.prepared.length&&deliveryKey(state.prepared[other])!==deliveryKey(item))other+=direction;if(other>=0&&other<state.prepared.length){[state.prepared[index],state.prepared[other]]=[state.prepared[other],state.prepared[index]];state.prepared.forEach((i,n)=>state.orders.set(resourceKey(i),n));state.submitKey=crypto.randomUUID();await saveDraft();showDeliveryReview()}return}
  if(target.dataset.projectFeedbackPage){
    feedbackState.projectId=target.dataset.projectFeedbackPage;feedbackState.task='';feedbackState.query='';feedbackState.sourceId='';feedbackState.attention=false;feedbackState.history=false;feedbackState.before='';feedbackState.pages=[];
    go('feedback');return;
  }
  if(target.dataset.deliveryImage){
    const submission=state.detail?.submissions?.find(s=>s.id===target.dataset.imageSubmission);
    if(submission)openLargeImages(submission.assets.map(a=>({key:a.id,url:deliveryAssetURL(a,submission),name:a.name})),target.dataset.deliveryImage,target);
    return;
  }
  if(target.dataset.replaceSubmission){showReplacementReview(target.dataset.replaceSubmission,target.dataset.replaceAsset);return}
  if(target.dataset.resolve){resolveForm();return}
  if(target.dataset.feedback){feedbackForm(target.dataset.feedback);return}
  if(target.dataset.resumeWindow){
    const pid=target.dataset.resumeWindow;
    confirmAction('继续正式交付','平台会核对来源处理窗口，并继续发送已暂存的这一版作品。',async()=>{
      await api(`/api/projects/${encodeURIComponent(pid)}/retry`,{method:'POST',body:{confirm:true,resumeWindow:true}});
      await render();
    });return;
  }
  if(target.dataset.retry){const pid=target.dataset.retry;confirmAction('继续交付','只继续明确失败的交付，复用已有来源回执，不重复发送已获回执的图片。结果不明的交付仍需先核对。',async()=>{await api(`/api/projects/${pid}/retry`,{method:'POST',body:{confirm:true}});await render()});return}
  if(target.dataset.toggleUser){const uid=target.dataset.toggleUser,active=target.dataset.active==='true';confirmAction(active?'启用成员':'停用成员',active?'该成员恢复登录与处理权限。':'该成员会退出登录，现有项目与制作记录保留。',async()=>{await api(`/api/admin/users/${uid}`,{method:'PATCH',body:{active}});await render()});return}
  if(target.dataset.sourceTest){const sid=target.dataset.sourceTest;confirmAction('检查合作渠道','此操作将向该渠道发起连接验证并读取工具列表，不会承接任务或上传作品。',async()=>{await api(`/api/admin/sources/${sid}/test`,{method:'POST',body:{confirm:true}});await render();toast('连接和工具权限检查完成。')});return}
  if(target.dataset.sourceEnable){const sid=target.dataset.sourceEnable,enabled=target.dataset.enabled==='true';confirmAction(enabled?'启用合作渠道':'停用合作渠道',enabled?'启用后可手动读取任务，提交该来源项目时会发送选定作品。':'停用后停止后续渠道调用；进行中的项目需由管理员跟进。',async()=>{await api(`/api/admin/sources/${sid}`,{method:'PATCH',body:{enabled}});await render()});return}
  if(target.dataset.overviewSource){overviewSource=target.dataset.overviewSource;go('sources');return;}
  if(target.dataset.sourceFeedback){syncAllSourceFeedback(false,target.dataset.sourceFeedback);return}
  if(target.dataset.sourceStopRead){
    const sid=target.dataset.sourceStopRead;
    await api(`/api/admin/sources/${encodeURIComponent(sid)}/read-schedule`,{method:'PATCH',body:{enabled:false}});
    await render();toast('已关闭定时读取，手动读取仍可使用。');return;
  }
  if(target.dataset.sourceSync){const sid=target.dataset.sourceSync,automatic=state.sources.find(s=>s.id===sid)?.config.autoPublish;confirmAction('读取来源需求',automatic?'读取需求与最新反馈，校验后直接显示在项目广场，不自动承接。':'读取需求与最新反馈，本渠道仍设置为待审核展示，不自动承接。',async()=>{const r=await api(`/api/admin/sources/${sid}/sync`,{method:'POST',body:{confirm:true}});await refreshProjects();await render();toast(`已读取 ${r.read} 项，新增 ${r.added} 项，变更 ${r.updated} 项；${automatic?'已按渠道设置展示在项目广场。':'请核对后发布。'}${r.capped?`本轮未读完，下次从第 ${r.nextPage} 页续读。`:'本轮完整读完。'}`)});return}
  if(target.dataset.sourceSchema){const d=await api(`/api/admin/sources/${target.dataset.sourceSchema}/schema`);modal('已核验工具结构',`<p>仅展示最近工具检查保存的结构，不重新连接来源。按实际字段设置查询参数与需求映射。</p><pre class="schema-preview">${escape(JSON.stringify(d.tools,null,2))}</pre>`);return}
  if(target.dataset.sourceProjects){const list=state.projects.filter(p=>p.sourceId===target.dataset.sourceProjects);modal('来源项目',list.length?`<div class="stack">${list.map(p=>`<article><h3>${escape(p.title)}</h3><p>${escape(p.statusName)}</p><button class="text-button" data-detail="${p.id}">核对需求与发布</button></article>`).join('')}</div>`:'<p>尚无来源项目，请先检查连接、启用并读取。</p>');return}
  if(target.dataset.sourceConfig){const s=state.sources.find(s=>s.id===target.dataset.sourceConfig);editSource(s);return}
  const action=target.dataset.action;
  if(target.id==='switch-mode'||action==='switch'){state.mode=state.mode==='admin'?'member':'admin';go(state.mode==='admin'?'overview':'market');return}
  if(action==='logout'){await saveDraft();await api('/api/logout',{method:'POST',body:{}});clearSession();await bootstrap();return}
  if(action==='mobile-more'){
    const links=workspaceNavigation(state.user.role==='admin').slice(5).map(([key,glyph,label])=>`<button class="btn secondary" data-route="${key}" ${route()===key?'aria-current="page"':''}>${icon(glyph)} ${label}</button>`).join('');
    modal('更多页面',`<div class="mobile-more-menu" role="navigation" aria-label="更多页面">${links}</div>`);return;
  }
  if(action==='clear-market-filter'){
    state.query='';state.filter='全部项目';$('project-search').value='';document.querySelectorAll('[data-filter]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.filter===state.filter)));filterCards();return;
  }
  if(action==='account'){if(state.user.identitySource==='workbench')modal('当前工作台身份',`<p>当前成员：${escape(state.user.name)}</p><p>身份与入口授权由美术工作台统一管理，无需设置本平台密码。</p>`);else accountForm();return}
  if(action==='create-project'){createProject();return}
  if(action==='create-member'){createMember();return}
  if(action==='create-source'){createSource();return}if(action==='import-server-source'){modal('导入服务端配置',`<form id="server-source-import-form" class="form-stack"><p class="detail-copy">仅读取平台部署负责人预先放置的连接配置，不读取您电脑上的文件，也不修改本机或成员电脑的 MCP 设置。附带说明与命令不会执行，凭证不返回浏览器。</p><label class="confirm-row"><input name="confirm" type="checkbox" required><span>确认导入并加密保存；保存后仍需检查连接和启用。</span></label><p class="form-error" role="alert"></p><button class="btn" type="submit">确认导入</button></form>`);return}
  if(action==='import-source'){importSource();return}
  if(action==='terminate-project'){terminateForm();return}
  if(action==='refresh-package-status'){await refreshPackageDeliveryStatus(true);return}
  if(action==='refresh'||action==='refresh-detail'){await refreshProjects();await render();return}
  if(action==='reset'){state.query='';state.filter='全部项目';await render();return}
  if(action==='copy-local-path'){await copyLocalPath();return}
  if(action==='choose-local-folder'){void saveDraft().catch(e=>toast(e.message));await chooseLocalFolder();return}
  if(action==='choose-local-fallback'){void saveDraft().catch(e=>toast(e.message));$('local-folder-input').click();return}
  if(action==='clear-local-folder'){await saveDraft();dropRequest++;resetLocalFolder();return}
  if(action==='check-page'){for(const i of filteredResources().filter(e=>e.type==='image').slice(state.resourcePage*60,(state.resourcePage+1)*60))state.checked.add(resourceKey(i));renderResources();return}
  if(action==='uncheck-all'){state.checked.clear();renderResources();return}
  if(action==='batch-apply'){if(!editable())return;const category=$('batch-category').value;for(const i of allResourceImages())if(state.checked.has(resourceKey(i)))state.resourceCategories.set(resourceKey(i),category);queueDraft();renderResources();return}
  if(action==='prepare-delivery'){await prepareDelivery();return}
  if(action==='submit-delivery'){await submitDelivery();return}
  if(action==='preview-staging-cleanup'){
    const actor=state.user.id,preview=await api('/api/admin/delivery-staging/preview',{method:'POST',body:{}});
    if(route()!=='packages'||state.user?.id!==actor)return;
    if(!preview.count){toast('没有符合清理条件的暂存原图。');return}
    confirmAction('清理本机暂存',`确认释放 ${preview.count} 张（${formatBytes(preview.bytes)}）超过 24 小时、无交付引用的本机副本？不删除共享盘原图、回执或历史备份。每次最多核对 200 张。`,async()=>{
      const result=await api('/api/admin/delivery-staging/cleanup',{method:'POST',body:{confirm:true,key:preview.key}});
      await render();toast(`已释放 ${result.released} 张（${formatBytes(result.bytes)}）${result.remaining?`，${result.remaining} 张等待释放`:''}。`);
    });return;
  }
  if(action==='feedback-clear-filters'){feedbackState.task='';feedbackState.query='';feedbackState.sourceId='';feedbackState.attention=false;feedbackState.before='';feedbackState.pages=[];await render();return}
  if(action==='feedback-previous'){feedbackState.before=feedbackState.pages.pop()||'';await render();return}
  if(action==='refresh-feedback-center'){feedbackState.before='';feedbackState.pages=[];await render();return}
  if(action==='read-messages'){await api('/api/notifications/read',{method:'POST',body:{}});await render();return}
  if(action==='release-project'){await cancelProjectClaim(state.selected);return}
  if(action==='guide'){modal('合作流程','<div class="detail-copy"><p>1. 查看项目要求，确认后承接。</p><p>2. 在制作窗口内选择或拖入成品目录。</p><p>3. 按主题作品和展示作品整理图片，核对交付清单后提交。</p><p>4. 在交付记录查看已传作品，在反馈中心查看需求方反馈。</p><p>预览不上传。仅确认交付时才发送选中的图片；合作方项目同时会发送必要处理信息。</p></div>');return}
}
document.addEventListener('click',e=>{void handleClick(e).catch(error=>toast(error.message))});
document.addEventListener('error',event=>{
  const image=event.target;
  if(!image?.matches?.('[data-feedback-thumb]'))return;
  image.hidden=true;
  if(image.nextElementSibling?.matches('.source-preview-unavailable'))image.nextElementSibling.hidden=false;
},true);
document.addEventListener('keydown',e=>{if(e.repeat||!['Enter',' '].includes(e.key)||e.target.closest('button,a,input,select,textarea,details'))return;const card=e.target.closest('[data-project-card]');if(!card)return;e.preventDefault();void openProjectCard(card.dataset.projectCard).catch(error=>toast(error.message))});
document.addEventListener('input',event=>{const target=event.target;if(target.id==='project-search'){state.query=target.value;filterCards()}if(target.id==='resource-search'){state.resourceQuery=target.value;state.resourcePage=0;renderResources()}if(target.id==='local-resource-path'){state.localPathInput=target.value;state.localPathMessage='';state.localPathGuide=false;$('local-path-feedback').textContent='';$('local-path-guide').hidden=true}if(target.id==='claim-consent')$('confirm-claim').disabled=!target.checked;});
document.addEventListener('change',event=>{const target=event.target;if(target.id==='feedback-history'){feedbackState.history=target.checked;feedbackState.before='';feedbackState.pages=[];void render();return}if(target.id==='feedback-attention'){feedbackState.attention=target.checked;feedbackState.before='';feedbackState.pages=[];void render();return}if(target.id==='feedback-project-filter'){feedbackState.projectId=target.value;feedbackState.before='';feedbackState.pages=[];void render();return}if(target.id==='sort'){state.sort=target.value;filterCards()}if(target.id==='local-folder-input'){dropRequest++;if(target.files?.length)void acceptFallbackFolder(target.files).catch(e=>toast(e.message));target.value=''}if(target.dataset.category){if(!editable())return;const entry=allResourceImages().find(i=>i.path===target.dataset.category);if(entry){state.resourceCategories.set(resourceKey(entry),target.value);queueDraft();renderResources()}}if(target.dataset.check){const entry=allResourceImages().find(i=>i.path===target.dataset.check);if(entry){const key=resourceKey(entry);target.checked?state.checked.add(key):state.checked.delete(key);renderResources()}}if(target.id==='resource-format'){state.format=target.value;state.resourcePage=0;renderResources()}if(target.id==='resource-usage'){state.usage=target.value;state.resourcePage=0;renderResources()}});
document.addEventListener('load',e=>{if(e.target instanceof HTMLImageElement&&e.target.dataset.resourceImage)updateImageMeta(e.target)},true);
document.addEventListener('error',e=>{if(e.target instanceof HTMLImageElement&&e.target.dataset.resourceImage){const item=allResourceImages().find(i=>i.path===e.target.dataset.resourceImage);if(item)item.loadError=true;const meta=e.target.closest('.asset-card')?.querySelector('[data-meta]');if(meta)meta.textContent='图片读取失败，请检查源文件；此图无法提交。'}},true);
document.addEventListener('submit',event=>{const form=event.target;event.preventDefault();void (async()=>{
  if(['records-filter-form','records-delete-form','activity-filter-form'].includes(form.id))return;
  if(form.dataset?.sourceSchedule){
    const sid=form.dataset.sourceSchedule,minutes=Number(new FormData(form).get('minutes'));
    confirmAction('设置定时读取',`每 ${minutes} 分钟读取待处理项目与全部来源信息。即使没有打开页面也会读取。新需求沿用当前渠道的自动展示设置，不会承接、上传或更新来源任务。`,async()=>{
      await api(`/api/admin/sources/${encodeURIComponent(sid)}/read-schedule`,{method:'PATCH',body:{enabled:true,minutes}});
      await render();toast(`已设为每 ${minutes} 分钟读取。`);
    });return;
  }
  if(form.id==='feedback-search-form'){const data=new FormData(form);feedbackState.task=String(data.get('task')||'').trim();feedbackState.query=String(data.get('query')||'').trim();feedbackState.sourceId=String(data.get('sourceId')||'');feedbackState.before='';feedbackState.pages=[];await render();return}
  if(form.id==='replace-delivery-form'){await submitReplacement(form,event.submitter);return}
  if(form.id==='local-path-form'){openLocalPath($('local-resource-path').value);return}if(form.id==='server-path-form'){await loadResources($('resource-path').value.trim());return}
  const data=Object.fromEntries(new FormData(form));const button=form.querySelector('button[type="submit"]');if(button)button.disabled=true;try{
    if(form.id==='auth-form'){if(state.setupRequired&&data.password!==data.confirmation)throw new Error('两次输入的密码不一致。');const result=await api(state.setupRequired?'/api/setup':'/api/login',{method:'POST',body:data});state.user=result.user;state.csrf=result.csrf;form.reset();await refreshProjects();await render();return}
    if(form.id==='project-form'){for(const key of ['leaseHours','requiredTheme','requiredListing','minWidth','minHeight'])data[key]=Number(data[key]);data.publish=data.publish==='on';await api('/api/projects',{method:'POST',body:data});$('info-dialog').close();await refreshProjects();go('market');toast('项目已保存。');return}
    if(form.id==='member-form'){await api('/api/admin/users',{method:'POST',body:data});form.reset();$('info-dialog').close();await render();toast('成员账号已创建。');return}
    if(form.id==='password-form'){if(data.password!==data.confirmation)throw new Error('两次输入的新密码不一致。');const result=await api('/api/password',{method:'POST',body:data});state.csrf=result.csrf;form.reset();$('info-dialog').close();toast('密码已更新，其他登录会话已退出。');return}
    if(form.id==='feedback-form'){const ratings=Array.from(form.querySelectorAll('[data-rating-asset]')).filter(row=>row.querySelector('[data-rating]').value).map(row=>({assetId:row.dataset.ratingAsset,rating:row.querySelector('[data-rating]').value,note:row.querySelector('[data-rating-note]').value}));await api(`/api/projects/${state.selected}/feedback`,{method:'POST',body:{submissionId:form.dataset.submissionId,decision:data.decision,message:data.message,ratings}});$('info-dialog').close();await refreshProjects();await render();toast('反馈已保存并通知成员。');return}
    if(form.id==='server-source-import-form'){const result=await api('/api/admin/sources/import-server',{method:'POST',body:{confirm:true}});$('info-dialog').close();await render();toast(result.existing?'该连接已在平台配置中，无需重复导入。':'服务端配置已加密保存，尚未启用或连接。');return}
    if(form.id==='source-import-form'){await api('/api/admin/sources/import',{method:'POST',body:data});form.reset();$('info-dialog').close();await render();toast('连接配置已保存，尚未启用或连接。');return}
    if(form.id==='source-form'||form.id==='source-edit-form'){try{data.config=JSON.parse(data.config)}catch{throw new Error('字段配置不是有效的 JSON。')}const editing=form.id==='source-edit-form';await api(editing?`/api/admin/sources/${form.dataset.sourceId}`:'/api/admin/sources',{method:editing?'PATCH':'POST',body:data});form.reset();$('info-dialog').close();await render();toast('配置已保存，渠道处于待验证状态。');return}
    if(form.id==='resolve-form'){await api(`/api/projects/${state.selected}/resolve`,{method:'POST',body:{...data,confirm:data.confirm==='on'}});$('info-dialog').close();await refreshProjects();await render();toast('核对记录已保存。');return}
    if(form.id==='terminate-form'){await api(`/api/projects/${state.selected}/terminate`,{method:'POST',body:{reason:data.reason,confirm:data.confirm==='on'}});$('info-dialog').close();await refreshProjects();await render();toast('本次制作已终止，原记录已保留。');return}
  }finally{if(button)button.disabled=false}
})().catch(e=>formError(form,e.message))});
window.addEventListener('beforeunload',clearLocalObjectUrls);
window.addEventListener('hashchange',()=>{
  if(state.busy){toast('交付处理中，请等待结果。');return}
  const destination=location.hash;
  if(!['packages','delivery'].includes(route()))workspaceDeliveryTransfer=null;
  ++renderRequest;
  if(route()!=='workspace'&&typeof leaveWorkspace==='function')leaveWorkspace();
  void (async()=>{
    if(route()!=='packages'){await saveDraft();await refreshProjects()}
    else if($('draft-status'))void saveDraft().catch(error=>toast(error.message));
    if(destination!==location.hash)return;
    await render();
    if(destination!==location.hash)return;
    $('main-content').focus({preventScroll:true});window.scrollTo(0,0);
  })().catch(e=>{if(destination===location.hash)toast(e.message)});
});
for(const dialog of document.querySelectorAll('dialog'))dialog.addEventListener('cancel',event=>{if(state.busy)event.preventDefault()});
setInterval(()=>{if(route()==='market')void refreshMarketReadTime();else void refreshVisibleSourceReadTimes()},60000);
void initializeIdentity();

function resolveForm(){modal('登记交付核对结果',`<form id="resolve-form" class="form-stack"><div class="notice">请先到合作方核对该项目、处理标识和本次成果是否已经收到。本操作只登记核对结论，不自动重发作品。</div><label class="field"><span>已核对的结果</span><select name="result"><option value="received">合作方已收到本次成果</option><option value="not-received">合作方明确未收到本次成果</option></select></label><label class="field"><span>核对依据</span><textarea name="evidence" rows="4" maxlength="2000" placeholder="记录核对时间、对方确认结果或可追溯的工单编号，不填写密钥。" required></textarea></label><label class="confirm-row"><input name="confirm" type="checkbox" required><span>我已完成核对，确认登记以上结论。</span></label><p class="form-error" role="alert"></p><button class="btn" type="submit">登记结果</button></form>`)}
function terminateForm(){modal('终止本次制作',`<form id="terminate-form" class="form-stack"><p class="detail-copy">项目将结束本次制作，草稿与交付记录会保留。承接、取消和终止只记录在接单平台，不会通知需求方；只有明确交付时才会发送交付图片及交付所需信息。</p><label class="field"><span>终止说明</span><textarea name="reason" rows="4" maxlength="1000" required></textarea></label><label class="confirm-row"><input name="confirm" type="checkbox" required><span>确认终止本次制作。</span></label><p class="form-error" role="alert"></p><button class="btn" type="submit">确认终止</button></form>`)}
function editSource(source){modal('渠道字段设置',`<p class="detail-copy">仅按来源实际契约配置；requirementFields 可选择成员需要的需求明细，如 [{"label":"风格要求","path":"requirements.style"}]。只展示选定的文本、数字或简单列表，不公开完整任务对象。数量与尺寸使用 requiredThemePath / requiredListingPath / minWidthPath / minHeightPath 映射；未映射不代表来源已确认默认要求。</p><form id="source-edit-form" data-source-id="${escape(source.id)}" class="form-stack"><label class="field"><span>渠道名称</span><input name="name" value="${escape(source.name)}" required maxlength="120"></label><label class="field"><span>连接地址</span><input name="endpoint" type="url" value="${escape(source.endpoint)}" required></label><label class="field"><span>更新凭证（留空保持原值）</span><input name="credential" type="password" autocomplete="off"></label><label class="field"><span>字段映射 JSON</span><textarea name="config" rows="14" spellcheck="false" required>${escape(JSON.stringify(source.config,null,2))}</textarea></label><div class="notice">保存修改后会停用渠道并清除旧工具检查结果，需重新检查连接与启用。有进行中或待核对项目时不能修改。</div><p class="form-error" role="alert"></p><button class="btn" type="submit">保存并重新验证</button></form>`)}
function importSource(){modal('导入连接配置',`<form id="source-import-form" class="form-stack"><label class="field"><span>渠道显示名称（可选）</span><input name="name" maxlength="120"></label><label class="field"><span>HTTP 连接 JSON</span><textarea name="json" rows="12" maxlength="16000" autocomplete="off" spellcheck="false" required placeholder='{"mcpServers":{"渠道名称":{"type":"http","url":"https://example.com/mcp","headers":{"Authorization":"Bearer 新签发凭证"}}}}'></textarea></label><div class="notice">只导入一个远程连接的 JSON 数据，不执行配置附带的命令。凭证加密保存在平台服务端，保存后仍需负责人检查连接并启用。请使用新签发的最小权限凭证。</div><p class="form-error" role="alert"></p><button class="btn" type="submit">保存待验证配置</button></form>`)}
