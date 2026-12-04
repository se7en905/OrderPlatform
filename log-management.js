/* 管理员记录清理：预览与执行分开，不自动删除任何真实记录。 */
const recordsState={filter:{scope:'logs',q:'',identity:'all',kind:'all',from:'',to:''},page:1,rows:[],selected:new Set(),hasMore:false,request:0,busy:false,preview:null};
const recordsRefKey=ref=>JSON.stringify(ref);
const recordsRequestFilter=()=>Object.fromEntries(Object.entries(recordsState.filter).map(([k,v])=>[k,['from','to'].includes(k)&&v?new Date(v).toISOString():v]));
const recordsOptions=(options,value)=>options.map(([v,label])=>`<option value="${v}" ${v===value?'selected':''}>${label}</option>`).join('');
function recordsError(error){const box=$('records-error');if(box)box.textContent=error.message;else toast(error.message)}
function recordsControls(){
  const busy=recordsState.busy;
  for(const button of document.querySelectorAll('[data-records-preview]'))button.disabled=busy||!recordsState.rows.length&&!recordsState.hiddenViews||button.dataset.recordsPreview==='selected'&&!recordsState.selected.size;
  const count=$('records-selected-count');if(count)count.textContent=`已选 ${recordsState.selected.size} 条`;
}
async function openRecordManager(scope='logs'){
  if(state.user?.role!=='admin')return;
  recordsState.filter={scope,q:'',identity:'all',kind:'all',from:'',to:''};recordsState.page=1;recordsState.selected.clear();recordsState.preview=null;
  await loadRecordManager();
}
async function loadRecordManager(){
  const request=++recordsState.request;recordsState.busy=true;
  modal('记录管理','<div class="records-manager"><p role="status">正在读取记录…</p></div>');
  try{
    const params=new URLSearchParams({...recordsRequestFilter(),page:String(recordsState.page)}),data=await api(`/api/admin/records?${params}`);
    if(request!==recordsState.request||!$('info-dialog').open)return;
    recordsState.rows=data.records;recordsState.hiddenViews=data.hiddenViews||0;recordsState.hasMore=data.hasMore;recordsState.selected.clear();recordsState.preview=null;renderRecordManager();
  }catch(error){
    if(request===recordsState.request&&$('info-dialog').open)modal('记录管理',`<div class="records-manager"><p class="form-error" role="alert">${escape(error.message)}</p><button class="btn secondary" data-records-open="${recordsState.filter.scope}">重新读取</button></div>`);
    throw error;
  }finally{recordsState.busy=false;recordsControls()}
}
function renderRecordManager(){
  const f=recordsState.filter,observations=f.scope==='observations';
  modal('记录管理',`<div class="records-manager"><p class="notice">仅清理本平台的访问、操作记录及来源检查／读取摘要。项目、作品编号、交付回执、反馈和历史备份不受影响；不会向合作渠道发送请求。</p>
    <form id="records-filter-form" class="records-filters">
      <label class="field"><span>记录范围</span><select name="scope">${recordsOptions([['logs','访问与操作记录'],['observations','来源检查／读取摘要']],f.scope)}</select></label>
      <label class="field"><span>${observations?'来源 / 摘要关键词':'账号 / 操作 / 项目'}</span><input name="q" maxlength="100" value="${escape(f.q)}"></label>
      ${observations?'':`<label class="field"><span>身份来源</span><select name="identity">${recordsOptions([['all','全部来源'],['workbench','美术工作台'],['local','本机开发账号'],['system','系统']],f.identity)}</select></label><label class="field"><span>类型</span><select name="kind">${recordsOptions([['all','全部类型'],['access','身份进入'],['view','页面访问'],['operation','业务操作']],f.kind)}</select></label>`}
      <label class="field"><span>开始时间</span><input name="from" type="datetime-local" value="${escape(f.from)}"></label><label class="field"><span>结束时间</span><input name="to" type="datetime-local" value="${escape(f.to)}"></label><button type="submit" class="btn secondary">应用筛选</button>
    </form><p class="detail-copy">时间按当前浏览器时区显示。已关联的两处日志副本会一并预览；早期未关联的操作日志单独列出，不猜测对应关系。每次最多清理 5000 条数据库记录。</p>
    <div class="table-wrap"><table class="table records-table"><thead><tr><th><input type="checkbox" id="records-check-page" aria-label="选择本页全部记录" ${!recordsState.rows.length?'disabled':''}></th><th>时间</th><th>${observations?'来源':'操作账号'}</th><th>内容</th><th>${observations?'结果':'关联项目'}</th></tr></thead><tbody>${recordsState.rows.map((r,i)=>`<tr><td><input type="checkbox" data-records-check="${i}" aria-label="选择第 ${i+1} 条记录"></td><td>${when(r.createdAt)}</td><td>${escape(r.account)}${r.accountName?`<small>${escape(r.accountName)}</small>`:''}</td><td>${escape(r.action)}<small>${r.type==='audit'?'早期未关联操作日志':r.type==='observation'?'来源摘要':'访问及操作记录'}</small></td><td>${escape(observations?(r.outcome==='failed'?'未完成':'成功'):r.projectTitle||'—')}</td></tr>`).join('')}</tbody></table></div>
    ${!recordsState.rows.length?'<p class="empty">暂无符合条件的记录。</p>':''}<p id="records-error" class="form-error" role="alert"></p>
    <div class="footer-actions records-pagination"><span>第 ${recordsState.page} 页 · 本页 ${recordsState.rows.length} 条 · <span id="records-selected-count">已选 0 条</span></span><button class="btn secondary" data-records-page="-1" ${recordsState.page===1?'disabled':''}>上一页</button><button class="btn secondary" data-records-page="1" ${!recordsState.hasMore?'disabled':''}>下一页</button></div></div>`,
    '<button class="btn secondary" data-close="info-dialog">关闭</button><button class="btn secondary" data-records-preview="selected" disabled>预览删除所选</button><button class="btn records-danger" data-records-preview="filter">预览删除筛选范围</button>');
  recordsControls();
}
async function previewRecordDelete(mode){
  if(recordsState.busy)return;recordsState.busy=true;recordsControls();
  try{
    const selection=recordsState.rows.filter(r=>recordsState.selected.has(recordsRefKey(r.ref))).map(r=>r.ref);
    if(mode==='selected'&&!selection.length)throw Error('请先选择记录。');
    const result=await api('/api/admin/records/preview',{method:'POST',body:{filter:recordsRequestFilter(),...(mode==='selected'?{selection}:{})}});
    // 只在仍然打开的管理窗口展示确认；关闭窗口不会继续执行。
    if(!$('info-dialog').open||!$('records-filter-form'))return;
    showRecordDeletePreview(result,'manager');
  }finally{recordsState.busy=false;recordsControls()}
}
function showRecordDeletePreview(result,context='manager'){
  recordsState.preview=result;recordsState.context=context;
    modal('核对删除范围',`<div class="records-delete-preview"><p class="notice">${result.mode==='filter'?'当前筛选范围的所有页':'本次选中记录'}已生成快照，后续新记录不在删除范围。此处只是预览，尚未删除。</p>
      <dl class="records-counts"><div><dt>访问及操作记录</dt><dd>${result.counts.activity} 条</dd></div><div><dt>原始操作日志</dt><dd>${result.counts.audit} 条</dd></div><div><dt>来源检查／读取摘要</dt><dd>${result.counts.observations} 条</dd></div><div><dt>实际删除合计</dt><dd>${result.total} 条</dd></div></dl>
      <p class="detail-copy">操作账号：${escape(result.actorLabel||'全部账号')}；范围：${result.filter.scope==='observations'?'来源检查／读取摘要':'访问与操作记录'}；关键词：${escape(result.filter.q||'不限')}；身份：${escape(({all:'全部',workbench:'美术工作台',local:'本机开发账号',system:'系统'})[result.filter.identity])}；类型：${escape(({all:'全部',access:'身份进入',view:'页面访问',operation:'业务操作'})[result.filter.kind])}；时间：${result.filter.from?when(result.filter.from):'不限'} 至 ${result.filter.to?when(result.filter.to):'不限'}。</p><p class="detail-copy">已选 ${result.selected} 项，合计包含关联日志副本。${result.legacyUnlinked?'早期未关联日志已按本次选择计入。':''}确认于 ${when(result.expiresAt)} 失效（2 分钟）。</p>
      <ul class="records-samples">${result.samples.map(r=>`<li>${escape(r.account)} · ${escape(r.action)} · ${when(r.createdAt)}</li>`).join('')}</ul>
      <p>删除后当前平台不再提供这些明细。历史备份及外部系统记录仍保留，不代表磁盘安全擦除；将新增一条仅含执行者、时间和条数的清理记录。</p><p><strong>不删除项目、作品编号、交付回执、反馈、账号或来源配置。</strong></p>
      ${result.hiddenViews?`<p class="detail-copy">包含当前范围内已折叠的 ${result.hiddenViews} 条旧浏览记录，已计入上方合计。</p>`:''}
      <form id="records-delete-form"><p>请核对以上账号、时间范围与条数，确认后将永久删除，无需填写内容。</p><p id="records-error" class="form-error" role="alert"></p></form></div>`,
      '<button type="button" class="btn secondary" data-records-back>取消并返回</button><button type="submit" form="records-delete-form" id="records-final-delete" class="btn records-danger">确认删除</button>','confirm-dialog');
}
document.addEventListener('click',event=>{
  const button=event.target.closest('button');if(!button)return;
  const run=async()=>{
    if(button.hasAttribute('data-records-open'))await openRecordManager(button.dataset.recordsOpen||'logs');
    if(button.hasAttribute('data-records-page')&&!recordsState.busy){recordsState.page+=Number(button.dataset.recordsPage);await loadRecordManager()}
    if(button.hasAttribute('data-records-preview'))await previewRecordDelete(button.dataset.recordsPreview);
    if(button.hasAttribute('data-records-back')&&!recordsState.busy){$('confirm-dialog').close();recordsState.preview=null;if(recordsState.context==='activity')await refreshActivityRecords();else await loadRecordManager()}
  };void run().catch(recordsError);
});
document.addEventListener('change',event=>{
  if(event.target.id==='records-check-page')for(const input of document.querySelectorAll('[data-records-check]')){input.checked=event.target.checked;input.dispatchEvent(new Event('change',{bubbles:true}))}
  if(event.target.hasAttribute('data-records-check')){const row=recordsState.rows[Number(event.target.dataset.recordsCheck)];if(!row)return;const key=recordsRefKey(row.ref);event.target.checked?recordsState.selected.add(key):recordsState.selected.delete(key);recordsControls()}
  if(event.target.matches('#records-filter-form select[name="scope"]')){const scope=event.target.value;recordsState.filter={scope,q:'',identity:'all',kind:'all',from:'',to:''};recordsState.page=1;void loadRecordManager().catch(recordsError)}
});
document.addEventListener('click',event=>{if(recordsState.busy&&$('records-delete-form')&&event.target.closest('[data-close],[data-records-back]')){event.preventDefault();event.stopImmediatePropagation()}},true);
for(const dialogId of ['confirm-dialog','info-dialog'])$(dialogId).addEventListener('cancel',event=>{if(recordsState.busy&&$('records-delete-form'))event.preventDefault()});
document.addEventListener('submit',event=>{
  const form=event.target;if(!['records-filter-form','records-delete-form'].includes(form.id))return;event.preventDefault();
  const run=async()=>{
    if(recordsState.busy)return;
    if(form.id==='records-filter-form'){
      const data=Object.fromEntries(new FormData(form));recordsState.filter={scope:'logs',q:'',identity:'all',kind:'all',from:'',to:'',...data};recordsState.page=1;await loadRecordManager();return;
    }
    const preview=recordsState.preview;
    if(!preview)throw Error('请先重新预览删除范围。');
    if(Date.now()>=Date.parse(preview.expiresAt))throw Error('确认已失效，请取消后重新预览。');
    recordsState.busy=true;$('records-final-delete').disabled=true;
    try{
      const result=await api('/api/admin/records/delete',{method:'POST',body:{confirmationToken:preview.confirmationToken,confirm:true}});
      recordsState.preview=null;$('confirm-dialog').close();if(recordsState.context!=='activity')$('info-dialog').close();else activityState.page=1;recordsState.page=1;
      toast(`已永久删除 ${result.total} 条记录；项目、作品和历史备份未变。`);await render();
    }catch(error){
      // 网络结果不明也不自动重发；一次性确认令牌由服务端控制。
      recordsState.preview=null;throw Error(`${error.message} 请刷新记录核对；不要重复提交本次确认。`);
    }finally{recordsState.busy=false;if(recordsState.context==='activity')activityControls()}
  };void run().catch(recordsError);
});
