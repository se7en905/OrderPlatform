import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';

const source=await readFile(new URL('../activity.js',import.meta.url),'utf8');
const escape=s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
const row=(actorId='owner')=>({actorId,type:'activity',id:1,createdAt:'2026-11-27T00:00:00.000Z',account:actorId,accountName:actorId,subject:actorId,identity:'workbench',kind:'operation',projectTitle:'示例项目',issuer:'test',action:'保存作品分类',detail:'主题图 · 主题封面.png'});
function fixture(){
  const elements=new Map(),events=new Map(),windowEvents=new Map(),tasks=new Map(),calls=[],shown=[];let timer=0,currentRoute='activity',modal=false,renderCount=0,customAPI=null;
  for(const id of ['activity-filter-form','activity-records','activity-error','activity-delete','activity-account','activity-sync-status','activity-empty','activity-pagination-label','activity-previous','activity-next'])elements.set(id,{id,innerHTML:'',textContent:'',value:'all',disabled:false,hidden:false});
  const form=elements.get('activity-filter-form');form.values={actorId:'all',identity:'all',kind:'all',from:'',to:''};form.valid=true;form.checkValidity=()=>form.valid;
  const activityState={filter:{actorId:'all',q:'',identity:'',kind:'all',from:'',to:''},page:1,accounts:[],accountsAt:0,result:null,appliedKey:'',loading:false};
  const document={hidden:false,activeElement:null,addEventListener:(name,fn)=>{if(!events.has(name))events.set(name,[]);events.get(name).push(fn)},querySelector:()=>modal?{}:null};
  const api=async(url,options)=>{calls.push({url,options});if(customAPI){const result=customAPI(url,options);if(result!==undefined)return result}if(url.endsWith('/accounts'))return {accounts:[{id:'owner',name:'管理员',accountName:'admin',identity:'workbench'},{id:'artist',name:'成员',accountName:'artist',identity:'workbench'}]};if(url.endsWith('/preview'))return {filter:options.body.filter,total:1};const actor=new URL(url,'http://test').searchParams.get('actorId');return {records:[row(actor==='all'?'owner':actor)],hasMore:false}};
  const context=createContext({AbortController,URLSearchParams,Date,Error,console,state:{user:{id:'owner',role:'admin'},ssoRequired:true},activityState,recordsState:{busy:false},$:id=>elements.get(id),document,window:{addEventListener:(key,fn)=>windowEvents.set(key,fn)},route:()=>currentRoute,api,escape,when:String,heading:(title,sub,extra='')=>`<h1>${title}</h1>${sub}${extra}`,blank:(title,sub)=>`${title}${sub}`,showRecordDeletePreview:(r,mode)=>shown.push({r,mode}),render:async()=>{renderCount++},FormData:class{constructor(f){return Object.entries(f.values)}},setTimeout:(fn,ms)=>{const id=++timer;tasks.set(id,{fn,ms});return id},clearTimeout:id=>tasks.delete(id)});
  runInContext(source+'\nglobalThis.bridge={activityPage,activityWireFilter,applyActivityFilter,fetchActivityRecords,paintActivityRecords,refreshActivityRecords,scheduleActivityLive,stopActivityLive,previewActivityDelete,activityLive,activityControls,activityAccountOptions};',context);
  return {b:context.bridge,s:activityState,e:elements,form,document,events,windowEvents,tasks,calls,shown,renderCount:()=>renderCount,setRoute:v=>currentRoute=v,setModal:v=>modal=v,setAPI:v=>customAPI=v};
}
test('访问记录本页只有账号选择、删除和重置，不再要求管理弹窗、手动筛选或刷新',async()=>{
  const f=fixture(),html=await f.b.activityPage();assert.match(html,/<h1>最近操作<\/h1>/);assert.match(html,/操作账号/);assert.match(html,/操作说明/);assert.match(html,/主题图 · 主题封面\.png/);assert.match(html,/保存作品分类/);assert.match(html,/关联项目/);assert.match(html,/id="activity-delete"[^>]*>删除/);assert.doesNotMatch(html,/>管理记录<|>刷新记录<|type="submit">筛选/);assert.match(html,/自动同步/);
  f.form.values.actorId='artist';await f.b.applyActivityFilter();const query=new URL(f.calls.filter(c=>c.url.startsWith('/api/admin/records?')).at(-1).url,'http://test').searchParams;
  assert.equal(query.get('actorId'),'artist');assert.equal(f.s.result.records[0].actorId,'artist');assert.equal(f.e.get('activity-delete').disabled,false);
  f.form.values.from='2026-11-26T10:00';f.form.values.to='2026-11-26T10:59';await f.b.applyActivityFilter();
  const filter=f.b.activityWireFilter();assert.equal(new Date(filter.to).getSeconds(),59);assert.equal(new Date(filter.to).getMilliseconds(),999);
  assert.ok(f.events.has('change'));assert.ok(f.events.has('input'));assert.equal(f.renderCount(),0);
});
test('可见页面自动同步、只更新列表且不新增浏览留痕；隐藏、离开、确认窗口或未完成输入时暂停',async()=>{
  const f=fixture();await f.b.activityPage();const controls=f.e.get('activity-account');f.document.activeElement=controls;
  f.b.scheduleActivityLive();const task=[...f.tasks.values()].find(t=>t.ms===5000),before=f.calls.length;await task.fn();assert.ok(f.calls.length>before);assert.equal(f.renderCount(),0);assert.equal(f.document.activeElement,controls);assert.ok(f.calls.every(c=>!c.url.includes('/activity/visit')));
  for(const mode of ['hidden','modal','dirty','route']){
    const n=f.calls.length;if(mode==='hidden')f.document.hidden=true;if(mode==='modal')f.setModal(true);if(mode==='dirty')f.b.activityLive.dirty=true;if(mode==='route')f.setRoute('market');
    await task.fn();assert.equal(f.calls.length,n,mode);f.document.hidden=false;f.setModal(false);f.b.activityLive.dirty=false;f.setRoute('activity');
  }
  f.b.stopActivityLive();assert.equal(f.tasks.size,0);
});
test('旧请求晚返回不会覆盖最新账号条件；无效时间不清空列表且禁用删除',async()=>{
  const f=fixture();await f.b.activityPage();let release;f.setAPI(url=>url.includes('actorId=slow')?new Promise(resolve=>release=resolve):undefined);
  f.s.filter.actorId='slow';const slow=f.b.fetchActivityRecords();f.s.filter.actorId='artist';await f.b.fetchActivityRecords();release({records:[row('slow')],hasMore:false});await slow;assert.equal(f.s.result.records[0].actorId,'artist');
  f.e.get('activity-records').innerHTML='原有列表';f.form.valid=false;await f.b.applyActivityFilter();assert.equal(f.e.get('activity-records').innerHTML,'原有列表');assert.equal(f.e.get('activity-delete').disabled,true);assert.match(f.e.get('activity-error').textContent,/完整有效/);
  const n=f.calls.length;await f.b.refreshActivityRecords();assert.equal(f.calls.length,n);
});
test('删除直接使用页面当前账号及时间范围预览；条件未应用或预览中被修改时不得扩大范围',async()=>{
  const f=fixture();await f.b.activityPage();f.form.values.actorId='artist';f.form.values.from='2026-11-26T00:00';f.form.values.to='2026-11-26T23:59';await f.b.applyActivityFilter();
  await f.b.previewActivityDelete();const p=f.calls.find(c=>c.url.endsWith('/preview'));assert.equal(p.options.body.filter.actorId,'artist');assert.equal(f.shown.length,1);assert.equal(f.shown[0].mode,'activity');assert.ok(f.calls.every(c=>!c.url.endsWith('/delete')));
  f.form.values.actorId='owner';await assert.rejects(f.b.previewActivityDelete(),/筛选条件正在更新/);assert.equal(f.shown.length,1);
  await f.b.applyActivityFilter();let release;f.setAPI(url=>url.endsWith('/preview')?new Promise(resolve=>release=resolve):undefined);
  const pending=f.b.previewActivityDelete();f.form.values.actorId='artist';release({total:1});await assert.rejects(pending,/筛选条件或页面已变化/);assert.equal(f.shown.length,1);
  f.s.filter.actorId='removed-account';f.s.accounts=[];assert.match(f.b.activityAccountOptions(),/value="removed-account" selected/);
});
test('只有已折叠的旧浏览匹配时间范围时仍可预览清理，不通过重新显示旧记录制造噪声',async()=>{
 const f=fixture();f.setAPI(url=>url.startsWith('/api/admin/records?')?{records:[],hiddenViews:3,hasMore:false}:undefined);
 const html=await f.b.activityPage();assert.match(html,/3 条旧浏览记录/);assert.equal(f.e.get('activity-delete').disabled,false);
 await f.b.previewActivityDelete();assert.equal(f.shown.length,1);assert.ok(f.calls.every(c=>!c.url.endsWith('/delete')));
});
