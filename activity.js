/* 访问记录：本页直接筛选与删除，自动同步不重新记录页面访问。 */
const activityLive={timer:null,debounce:null,controller:null,sequence:0,dirty:false};
const activityIdentityNames={workbench:'美术工作台',local:'本机开发账号',system:'系统',all:'全部来源'};
const activityKindNames={access:'身份进入',view:'页面访问',operation:'业务操作',all:'全部类型'};
const activityIsVisible=()=>!!state.user&&state.user.role==='admin'&&route()==='activity'&&!document.hidden;
function activityWireFilter(f=activityState.filter){
  const filter={scope:'logs',actorId:f.actorId||'all',identity:f.identity||'all',kind:f.kind||'all',q:f.q||'',from:'',to:''};
  for(const key of ['from','to'])if(f[key]){
    const date=new Date(f[key]);if(!Number.isFinite(date.getTime()))throw Error('请填写完整有效的时间。');
    // 日期控件未选择秒时，结束时间包含所选分钟，避免漏掉该分钟内的记录。
    if(key==='to'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(f[key]))date.setSeconds(59,999);
    filter[key]=date.toISOString();
  }
  if(filter.from&&filter.to&&filter.from>filter.to)throw Error('开始时间不能晚于结束时间。');return filter;
}
const activityFilterKey=()=>JSON.stringify({filter:activityWireFilter(),page:activityState.page});
function stopActivityLive(){clearTimeout(activityLive.timer);clearTimeout(activityLive.debounce);activityLive.controller?.abort();activityLive.controller=null;++activityLive.sequence}
function resetActivityView(){stopActivityLive();activityLive.dirty=false;Object.assign(activityState,{filter:{actorId:'all',q:'',identity:'',kind:'all',from:'',to:''},page:1,accounts:[],accountsAt:0,result:null,appliedKey:'',loading:false})}
function activityError(message='') {const e=$('activity-error');if(e)e.textContent=message}
function activityControls(){
  const button=$('activity-delete');if(!button)return;
  let applied=false;try{applied=activityState.appliedKey===activityFilterKey()}catch{}
  button.disabled=activityLive.dirty||!applied||activityState.loading||!!recordsState.busy||(!activityState.result?.records.length&&!activityState.result?.hiddenViews);
}
function activityAccountOptions(){
  const selected=activityState.filter.actorId||'all';
  return `<option value="all">全部账号</option>`+(selected!=='all'&&!activityState.accounts.some(a=>a.id===selected)?`<option value="${escape(selected)}" selected>所选账号（暂无记录）</option>`:'')+activityState.accounts.map(a=>`<option value="${escape(a.id)}" ${a.id===selected?'selected':''}>${escape(a.name)}${a.accountName?`（${escape(a.accountName)}）`:''} · ${escape(activityIdentityNames[a.identity])}${activityState.accounts.some(other=>other.id!==a.id&&other.name===a.name&&other.accountName===a.accountName)?` · ${escape(a.id.slice(0,8))}`:''}</option>`).join('');
}
function activityRows(rows){
  return rows.map(r=>`<tr><td>${when(r.createdAt)}</td><td><strong>${escape(r.account)}</strong>${r.accountName?`<small>账号：${escape(r.accountName)}</small>`:''}<small>ID：${escape(r.subject||'系统')}</small>${r.issuer?`<small>身份域：${escape(r.issuer)}</small>`:''}</td><td>${escape(activityIdentityNames[r.identity])}</td><td><small>${escape(activityKindNames[r.kind])}${r.type==='audit'?' · 早期操作日志':''}</small><strong class="activity-action">${escape(r.action)}</strong></td><td class="activity-detail">${r.detail&&r.detail!==r.action?escape(r.detail):'<span class="activity-no-detail">—</span>'}</td><td>${escape(r.projectTitle||'—')}</td></tr>`).join('');
}
function paintActivityRecords(){
  if(!activityIsVisible()||activityLive.dirty||!$('activity-records'))return;
  const result=activityState.result;if(!result)return;
  const html=activityRows(result.records),tbody=$('activity-records');if(tbody.innerHTML!==html)tbody.innerHTML=html;
  $('activity-empty').hidden=!!result.records.length;
  $('activity-pagination-label').textContent=`第 ${activityState.page} 页 · 本页 ${result.records.length} 条`;
  const history=$('activity-history-note');if(history){history.hidden=!result.hiddenViews;history.textContent=activityHistoryNote(result)}
  $('activity-previous').disabled=activityState.page===1;$('activity-next').disabled=!result.hasMore;
  $('activity-sync-status').textContent=`自动同步 · 最近更新 ${when(new Date().toISOString())}`;
  const select=$('activity-account');if(document.activeElement!==select){const options=activityAccountOptions();if(select.innerHTML!==options)select.innerHTML=options;select.value=activityState.filter.actorId||'all'}
  activityError();activityControls();
}
function activityHistoryNote(result){return `当前条件另有 ${result.hiddenViews||0} 条旧浏览记录已折叠，不重复展示；按范围删除时会一并计数预览，尚未自动清理。`}
async function fetchActivityRecords(){
  const filter=activityWireFilter(),page=activityState.page,key=activityFilterKey(),userId=state.user?.id;
  activityLive.controller?.abort();const controller=new AbortController(),sequence=++activityLive.sequence;activityLive.controller=controller;
  activityState.loading=true;activityControls();
  try{
    const params=new URLSearchParams({...filter,page:String(page)}),reloadAccounts=Date.now()-activityState.accountsAt>60000;
    const [result,accounts]=await Promise.all([api(`/api/admin/records?${params}`,{signal:controller.signal}),reloadAccounts?api('/api/admin/records/accounts',{signal:controller.signal}):null]);
    if(sequence!==activityLive.sequence||userId!==state.user?.id||route()!=='activity'||key!==activityFilterKey())return false;
    if(accounts){activityState.accounts=accounts.accounts;activityState.accountsAt=Date.now()}
    activityState.result=result;activityState.appliedKey=key;return true;
  }finally{if(sequence===activityLive.sequence){activityState.loading=false;activityLive.controller=null;activityControls()}}
}
function scheduleActivityLive(){
  clearTimeout(activityLive.timer);
  if(!activityIsVisible()||!$('activity-records'))return;
  activityLive.timer=setTimeout(async()=>{
    try{if(activityIsVisible()&&!activityLive.dirty&&!activityState.loading&&!recordsState.busy&&!document.querySelector('dialog[open]'))await refreshActivityRecords()}
    finally{scheduleActivityLive()}
  },5000);
}
function startActivityLive(){scheduleActivityLive()}
async function refreshActivityRecords(){
  if(!activityIsVisible()||activityLive.dirty||!$('activity-records'))return;
  try{if(await fetchActivityRecords())paintActivityRecords()}
  catch(error){if(error.name!=='AbortError'&&activityIsVisible()){
    activityState.appliedKey='';activityControls();activityError(error.message);
    const status=$('activity-sync-status');if(status)status.textContent='同步暂不可用，正在自动重试；当前内容并非最新。';
    // 后端仍逐次鉴权；失去管理权限或身份服务断线时不继续显示上一轮明细。
    if([401,403,503].includes(error.status)&&$('activity-records')){$('activity-records').innerHTML='';activityState.result=null}
  }}
}
function readActivityForm(){
  const form=$('activity-filter-form');if(!form)throw Error('当前页面已变化，请重新打开访问记录。');
  if(!form.checkValidity())throw Error('请填写完整有效的时间。');
  const filter={actorId:'all',q:'',identity:'',kind:'all',from:'',to:'',...Object.fromEntries(new FormData(form))};activityWireFilter(filter);return filter;
}
async function applyActivityFilter(){
  clearTimeout(activityLive.debounce);activityState.appliedKey='';activityControls();
  try{activityState.filter=readActivityForm();activityLive.dirty=false;activityState.page=1;activityError();await refreshActivityRecords()}
  catch(error){activityLive.dirty=true;activityError(error.message)}
}
async function activityPage(){
  stopActivityLive();activityLive.dirty=false;await fetchActivityRecords();const f=activityState.filter,filter=activityWireFilter(),result=activityState.result;
  if(!result)return '';
  const option=(value,label,selected)=>`<option value="${value}" ${selected===value?'selected':''}>${label}</option>`;
  return heading('最近操作','集中查看成员操作、进入记录和页面访问。')+`<div class="notice workspace-notice">账号与时间由服务端确认；仅管理员可查看与删除记录。项目、作品编号、交付回执、反馈和历史备份不会删除。</div>
    <section class="panel"><form id="activity-filter-form" class="activity-filters">
      <label class="field"><span>操作账号</span><select name="actorId" id="activity-account">${activityAccountOptions()}</select></label>
      <label class="field"><span>身份来源</span><select name="identity">${Object.entries(activityIdentityNames).map(([v,l])=>option(v,l,filter.identity)).join('')}</select></label>
      <label class="field"><span>记录类型</span><select name="kind">${Object.entries(activityKindNames).map(([v,l])=>option(v,l,filter.kind)).join('')}</select></label>
      <label class="field"><span>开始时间</span><input name="from" type="datetime-local" value="${escape(f.from)}"></label>
      <label class="field"><span>结束时间</span><input name="to" type="datetime-local" value="${escape(f.to)}"></label>
      <button class="btn records-danger" type="button" id="activity-delete" data-activity-delete>删除</button><button class="btn secondary" type="button" data-activity-reset>重置</button>
      <p id="activity-error" class="form-error" role="alert"></p></form>
      <div class="activity-live-meta"><p class="detail-copy">纯浏览每个账号只保留最新一条，实际业务操作逐条记录。选择即筛选；删除覆盖当前条件的所有页，二次确认即可，无需填写。时间按浏览器时区显示，身份进入不代表仍在线。</p><small id="activity-sync-status" role="status">自动同步 · 每 5 秒更新</small></div>
      <p class="detail-copy" id="activity-history-note" ${result.hiddenViews?'':'hidden'}>${activityHistoryNote(result)}</p>
      <div class="table-wrap"><table class="table activity-table"><thead><tr><th>时间</th><th>操作账号</th><th>身份来源</th><th>类型与操作</th><th>操作说明</th><th>关联项目</th></tr></thead><tbody id="activity-records">${activityRows(result.records)}</tbody></table></div>
      <div id="activity-empty" ${result.records.length?'hidden':''}>${blank('暂无符合条件的记录','可切换账号、类型或时间范围；新记录会自动显示。')}</div>
      <div class="footer-actions activity-pagination"><span id="activity-pagination-label">第 ${activityState.page} 页 · 本页 ${result.records.length} 条</span><button class="btn secondary" id="activity-previous" data-activity-page="-1" ${activityState.page===1?'disabled':''}>上一页</button><button class="btn secondary" id="activity-next" data-activity-page="1" ${!result.hasMore?'disabled':''}>下一页</button></div></section>`;
}
async function previewActivityDelete(){
  if(recordsState.busy||activityState.loading)return;
  const filter=activityWireFilter(readActivityForm());
  if(activityState.appliedKey!==JSON.stringify({filter,page:activityState.page}))throw Error('筛选条件正在更新，请等待列表完成更新后删除。');
  if(!activityState.result?.records.length&&!activityState.result?.hiddenViews)throw Error('当前范围没有可删除的记录。');
  const key=activityFilterKey(),userId=state.user?.id;recordsState.busy=true;activityControls();
  try{
    const result=await api('/api/admin/records/preview',{method:'POST',body:{filter}});
    if(!activityIsVisible()||userId!==state.user?.id||key!==activityFilterKey()||JSON.stringify(filter)!==JSON.stringify(activityWireFilter(readActivityForm())))throw Error('筛选条件或页面已变化，请重新核对后删除。');
    showRecordDeletePreview(result,'activity');
  }finally{recordsState.busy=false;activityControls()}
}
document.addEventListener('change',event=>{if(event.target.closest('#activity-filter-form'))void applyActivityFilter()});
document.addEventListener('input',event=>{
  if(!event.target.matches('#activity-filter-form input'))return;
  activityLive.dirty=true;activityState.appliedKey='';activityControls();clearTimeout(activityLive.debounce);activityLive.controller?.abort();++activityLive.sequence;activityState.loading=false;
  activityLive.debounce=setTimeout(()=>void applyActivityFilter(),300);
});
document.addEventListener('submit',event=>{if(event.target.id==='activity-filter-form'){event.preventDefault();void applyActivityFilter()}});
document.addEventListener('click',event=>{
  const button=event.target.closest('button');if(!button)return;
  const run=async()=>{
    if(button.hasAttribute('data-activity-delete'))await previewActivityDelete();
    if(button.hasAttribute('data-activity-reset')){resetActivityView();await render()}
    if(button.hasAttribute('data-activity-page')&&!activityState.loading){activityState.page=Math.max(1,activityState.page+Number(button.dataset.activityPage));activityState.appliedKey='';activityControls();await refreshActivityRecords()}
  };void run().catch(error=>activityError(error.message));
});
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopActivityLive();else if(activityIsVisible()){if(!document.querySelector('dialog[open]'))void refreshActivityRecords();scheduleActivityLive()}});
window.addEventListener('focus',()=>{if(activityIsVisible()&&!activityState.loading&&!document.querySelector('dialog[open]'))void refreshActivityRecords()});
window.addEventListener('hashchange',()=>{if(route()!=='activity')stopActivityLive()});
window.addEventListener('beforeunload',stopActivityLive);
