'use strict';

function deliveryFolderFromHash(index){
  try{return decodeURIComponent(location.hash.split('/')[index]||'')}catch{return ''}
}
function deliveryReceiptStatus(record){
  const job=record.job;
  if(job?.status==='SENT')return job.total>0&&job.uploaded===job.total?'来源已确认任务结果':'已登记交付核对结果';
  if(job?.status==='RUNNING')return deliveryJobMessage({job,assets:{length:job.total}});
  if(job?.status==='PENDING')return '已保存，待发送';
  if(job?.status==='FAILED')return record.canContinue?'回传失败 · 可继续交付':'回传失败 · 请核对当前状态';
  if(job?.status==='UNCERTAIN'||record.status==='NEEDS_ATTENTION')return '结果待管理员核对';
  return record.canStart?'待交付':statusNames[record.status]||'查看项目';
}
function taskDeliveryCard(record,folder,local){
  const {job}=record;
  const replace=local?.entries.length===1&&record.canReplace&&!record.canStart;
  const selection=replace?'//replace':record.canStart?(local?'//local':folder?'/'+encodeURIComponent(folder):''):'';
  const href=`#delivery/${encodeURIComponent(record.id)}${selection}`;
  const label=replace?'选原图并更新':record.canContinue?'继续交付':record.canReview?'核对结果':record.canStart?'整理交付':job?'查看交付':'打开项目';
  const status=deliveryReceiptStatus(record);
  return `<article class="delivery-list-row"><div class="delivery-list-name"><strong>${escape(record.title)}</strong>
    <small>${escape(record.sourceName)}${record.assigneeName?' · '+escape(record.assigneeName):''}</small></div><div class="delivery-list-state">
    <span class="package-state-tag${job?.status==='SENT'?' is-sent':''}">${escape(status)}</span>
    ${record.previousConfirmedVersion&&job?.status!=='SENT'?`<span class="package-state-tag is-sent">第 ${record.previousConfirmedVersion} 版已交付</span>`:''}
    ${job?.status==='UNCERTAIN'&&!record.canReview?'<small>请联系管理员核对，不要重复交付。</small>':''}
    ${job?`<small>第 ${job.version} 版 · 已上传 ${job.uploaded} / ${job.total} 张 · ${job.status==='SENT'?'结果登记时间':'状态更新时间'} ${escape(when(job.updatedAt))}</small>`:''}</div>
    <a class="btn secondary" href="${escape(href)}">${label}</a></article>`;
}
function taskDeliveryBucket(record){
  if(['PENDING','RUNNING'].includes(record.job?.status)||record.status==='SUBMITTING')return 'active';
  if(['FAILED','UNCERTAIN'].includes(record.job?.status)||record.status==='NEEDS_ATTENTION'||(!record.canStart&&record.job?.status!=='SENT'))return 'attention';
  return record.canStart?'ready':'sent';
}
function taskDeliveryList(records,folder,local){
  const section=(title,list)=>list.length?`<section class="panel delivery-list" aria-label="${title}"><div class="compact-section-header"><h2>${title}</h2><small>${list.length} 个项目</small></div>${list.map(record=>taskDeliveryCard(record,folder,local)).join('')}</section>`:'';
  if(!records.length)return blank('暂无可查看的交付任务','从项目广场承接来源任务后，即可在这里交付。','<a class="btn secondary" href="#market">进入项目广场</a>');
  if(folder||local)return section('选择交付任务',records);
  const groups={ready:[],active:[],attention:[],sent:[]};
  for(const record of records)groups[taskDeliveryBucket(record)].push(record);
  return `<div class="project-detail-stack">${[['attention','需处理'],['active','交付中'],['ready','待交付'],['sent','已交付']].map(([key,title])=>section(title,groups[key])).join('')}</div>`;
}
function deliveryStagingHTML(data){
  const labels={uncertain:'结果待核对',retry:'可继续交付',referenced:'交付中或有交付引用',unsubmitted:'尚未形成交付',eligible:'可清理的未提交暂存',releasing:'等待释放'};
  const rows=data?.breakdown||[];
  return `<details class="panel"><summary>交付暂存管理</summary>${data===null?'<p>暂时无法读取暂存状态。</p>':rows.length?`<ul>${rows.map(row=>`<li>${escape(labels[row.kind])} · ${row.count} 张 · ${formatBytes(row.bytes)}</li>`).join('')}</ul>`:'<p>当前没有需要保留的来源交付原图。</p>'}
    <p class="detail-copy">只允许清理超过 24 小时且从未关联交付记录的本机暂存。不会删除共享盘和成员电脑的原图、回执或旧备份。</p>
    ${rows.some(row=>row.kind==='eligible')?'<button type="button" class="btn secondary" data-action="preview-staging-cleanup">核对可清理文件</button>':''}</details>`;
}
function packageSelection(){
  const folder=deliveryFolderFromHash(1);
  const local=location.hash==='#packages//local'&&workspaceDeliveryTransfer?.actor===state.user.id?workspaceDeliveryTransfer:null;
  return {folder,local};
}
function packageVisibleList(deliveries,{folder,local}){
  return folder||local?deliveries.filter(record=>record.canStart||local?.entries.length===1&&record.canReplace):deliveries;
}
async function packageDeliveryPage(){
  const {folder,local}=packageSelection(),admin=state.user.role==='admin'&&!folder&&!local;
  const [{deliveries},staging]=await Promise.all([api('/api/deliveries'),admin?api('/api/admin/delivery-staging').catch(()=>null):null]);
  const list=packageVisibleList(deliveries,{folder,local});
  return heading('交付区','按来源任务交付原图，或查看已交付作品。',
    '<button type="button" class="text-button" data-action="refresh-package-status">刷新交付状态</button>')+
    (admin?deliveryStagingHTML(staging):'')+
    (folder||local?`<p class="notice">${local?`已选 ${local.entries.length} 张本机图片`:`已选共享作品「${escape(folder)}」`}。请选择对应的来源任务。</p>`:'')+
    `<p id="package-status-note" role="status" class="detail-copy" hidden></p><div id="package-delivery-list">${taskDeliveryList(list,folder,local)}</div>`;
}

let packageRefreshRequest=null;
const packageListHTML=new WeakMap();
async function refreshPackageDeliveryStatus(manual=false){
  const root=$('package-delivery-list'),note=$('package-status-note'),actor=state.user?.id,hash=location.hash;
  const active=()=>actor&&state.user?.id===actor&&route()==='packages'&&location.hash===hash&&$('package-delivery-list')===root;
  if(!root||!active()||packageRefreshRequest===root||document.hidden||document.querySelector('dialog[open]'))return;
  packageRefreshRequest=root;
  try{
    const {deliveries}=await api('/api/deliveries');
    if(!active()||document.hidden||document.querySelector('dialog[open]'))return;
    const {folder,local}=packageSelection(),html=taskDeliveryList(packageVisibleList(deliveries,{folder,local}),folder,local);
    if(packageListHTML.get(root)!==html&&root.innerHTML!==html){
      const focus=root.contains(document.activeElement)?document.activeElement.getAttribute('href'):null;
      const y=window.scrollY;root.innerHTML=html;
      if(focus){const next=[...root.querySelectorAll('a')].find(link=>link.getAttribute('href')===focus);(next||$('main-content')).focus({preventScroll:true})}
      window.scrollTo({top:y,behavior:'instant'});
    }
    packageListHTML.set(root,html);
    note.hidden=!manual;note.textContent=manual?'已刷新平台交付状态。':'';
  }catch{
    if(active()){note.hidden=false;note.textContent='暂时无法刷新交付状态，仍显示上次查到的记录。'}
  }finally{if(packageRefreshRequest===root)packageRefreshRequest=null}
}
setInterval(()=>void refreshPackageDeliveryStatus(),6000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refreshPackageDeliveryStatus()});
