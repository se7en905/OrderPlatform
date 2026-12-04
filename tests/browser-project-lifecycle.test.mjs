import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';

const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
function fixture(){
 const state={user:{id:'me',role:'member'},mode:'member',filter:'全部项目',query:'',sort:'default',saved:new Set(),projects:[]};
 const nodes=new Map(),modals=[],calls=[];
 const context=createContext({state,renderRequest:0,icon:()=>'',escape:v=>String(v??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;'),when:v=>v||'—',
  heading:(title,sub,actions='')=>`<h1>${title}</h1><p>${sub}</p>${actions}`,blank:(title,sub)=>`<section>${title} ${sub}</section>`,
  $:id=>{if(!nodes.has(id))nodes.set(id,{});return nodes.get(id)},modal:(...args)=>modals.push(args),api:async url=>{calls.push(url);throw Error('公开摘要不应读取制作详情')}});
 runInContext(app.slice(app.indexOf('function art('),app.indexOf('    function resourceKey('))+'\n'+app.split('\n').find(line=>line.startsWith('async function showDetail(')),context);
 const project=(id,status,extra={})=>({id,title:`测试-${id}`,category:'主题组图',status,statusName:status,createdAt:'2026-11-01',updatedAt:'2026-11-01',requiredTheme:1,requiredListing:1,...extra});
 state.projects=[project('open','OPEN'),project('claimed','PROCESSING',{summaryOnly:true,assigneeName:'同事<甲>',updatedAt:'2026-11-03'}),project('own','PROCESSING',{assigneeId:'me',assigneeName:'本人'}),project('archive-own','ARCHIVED',{assigneeId:'me'}),project('archive-other','ARCHIVED',{assigneeId:'other'}),project('draft','DRAFT')];
 return {state,nodes,modals,calls,ui:context};
}
test('接入设置保留两种手动读取并各自显示时间，管理员可选择固定间隔',()=>{
 const f=fixture();
 const source={id:'channel',lastSync:'前次项目读取',feedbackSync:{completedAt:'前次全部读取',state:'partial'},readSchedule:{enabled:true,minutes:60,nextAt:'后续时段'}};
 const controls=f.ui.sourceReadControls(source,false),schedule=f.ui.sourceReadScheduleForm(source);
 assert.match(controls,/读取待处理项目.*上次成功读入：前次项目读取/s);
 assert.match(controls,/读取全部来源信息.*上次完整读取：前次全部读取 · 未读完/s);
 assert.match(schedule,/value="60" selected/);assert.match(schedule,/关闭定时读取/);assert.match(schedule,/下次定时读取：后续时段/);
 assert.match(f.ui.fullReadTimeLabel([{completedAt:'前次全部读取'}]),/上次完整读取：前次全部读取/);
 assert.match(f.ui.fullReadTimeLabel([{completedAt:'前次全部读取'},{}]),/尚未读完全部来源/);
});
test('项目广场对所有成员仅显示最近一次项目读取时间，入口不再重复',async()=>{
 const f=fixture(),label={};f.nodes.set('market-read-time',label);
 f.ui.document={hidden:false};f.ui.route=()=> 'market';
 f.ui.api=async url=>{assert.equal(url,'/api/projects/read-time');return {lastReadAt:'2026-12-02T15:00:00.000Z'}};
 for(const role of ['member','admin']){
   f.state.user.role=role;
   const html=f.ui.market();assert.match(html,/id="market-read-time"/);assert.doesNotMatch(html,/读取需求 \/ 接入设置|data-route="sources"/);
 }
 await f.ui.refreshMarketReadTime();assert.equal(label.textContent,'上次成功读入：2026-12-02T15:00:00.000Z');
});
test('广场保留已承接卡片并转义接单人，搜索与排序不丢摘要，归档和草稿按范围隐藏',()=>{
 const f=fixture();f.ui.filterCards();let html=f.nodes.get('project-grid').innerHTML;
 assert.match(html,/测试-claimed/);assert.match(html,/接单人：同事&lt;甲>/);assert.doesNotMatch(html,/测试-archive|测试-draft/);
 assert.ok(html.indexOf('测试-claimed')<html.indexOf('测试-open'));
 f.state.query='同事';f.ui.filterCards();html=f.nodes.get('project-grid').innerHTML;assert.match(html,/测试-claimed/);assert.doesNotMatch(html,/测试-open/);
 f.state.query='';f.state.sort='quantity';f.ui.filterCards();assert.doesNotMatch(f.nodes.get('project-grid').innerHTML,/NaN|undefined/);
});
test('我的项目收起归档项，已归档页面管理员看全部、成员看本人且保留详情入口',()=>{
 const f=fixture();assert.match(f.ui.mine(),/测试-own/);assert.doesNotMatch(f.ui.mine(),/测试-archive|测试-claimed/);
 let html=f.ui.archivedProjects();assert.match(html,/测试-archive-own/);assert.doesNotMatch(html,/测试-archive-other/);assert.match(html,/data-project-card/);
 f.state.user.role='admin';html=f.ui.archivedProjects();assert.match(html,/测试-archive-own/);assert.match(html,/测试-archive-other/);
 f.state.projects=[];assert.match(f.ui.archivedProjects(),/暂无归档项目/);
});
test('公开摘要弹窗不读受限制作接口，不提供承接、归档或交付操作',async()=>{
 const f=fixture();await f.ui.showDetail('claimed');assert.equal(f.calls.length,0);assert.equal(f.modals.length,1);
 const body=f.modals[0][1];assert.match(body,/接单人/);assert.match(body,/不能重复承接/);assert.doesNotMatch(body,/data-claim|data-archive|data-delivery/);
});
test('本人和可查详情的管理员直接打开已承接项目，其他账号仍查公开摘要',async()=>{
 const f=fixture(),opened=[];f.ui.openProject=async id=>opened.push(id);
 assert.match(f.ui.mine(),/data-project-card="own"/);assert.doesNotMatch(f.ui.mine(),/data-detail/);
 await f.ui.openProjectCard('own');assert.deepEqual(opened,['own']);assert.equal(f.modals.length,0);
 await f.ui.openProjectCard('claimed');assert.equal(f.modals.length,1);assert.equal(f.calls.length,0);
 f.state.user.role='admin';f.state.projects.find(p=>p.id==='claimed').summaryOnly=false;f.state.projects.find(p=>p.id==='claimed').assigneeId='other';
 await f.ui.openProjectCard('claimed');assert.deepEqual(opened,['own','claimed']);assert.equal(f.modals.length,1);
 assert.equal(f.ui.canOpenProjectFromCard(f.state.projects.find(p=>p.id==='archive-own')),false);
});
test('往返入口只提供给相应操作者；等待来源释放时不显示再次取消，旧归档缺少快照禁用恢复',()=>{
 const f=fixture();
 assert.match(f.ui.projectLifecycleActions({id:'own',assigneeId:'me',status:'PROCESSING',external:true}),/data-release="own"/);
 f.state.user.role='admin';assert.match(f.ui.projectLifecycleActions({id:'other',assigneeId:'other',status:'PROCESSING'}),/data-release="other"/);
 f.state.user.role='member';
 assert.equal(f.ui.projectLifecycleActions({id:'other',assigneeId:'other',status:'PROCESSING'}),'');
 assert.doesNotMatch(f.ui.projectLifecycleActions({status:'RELEASE_PENDING'}),/data-release|data-claim/);
 assert.match(f.ui.projectLifecycleActions({status:'RELEASE_PENDING'}),/等待来源释放/);
 assert.equal(f.ui.projectLifecycleActions({id:'old',status:'ARCHIVED',archivePreviousStatus:'OPEN'}),'');
 f.state.user.role='admin';assert.match(f.ui.projectLifecycleActions({id:'old',status:'ARCHIVED',archivePreviousStatus:'OPEN'}),/data-restore="old"/);
 assert.doesNotMatch(f.ui.projectLifecycleActions({id:'old',status:'ARCHIVED',archivePreviousStatus:'OPEN'}),/disabled/);
 assert.match(f.ui.projectLifecycleActions({id:'legacy',status:'ARCHIVED'}),/disabled/);
});
test('外部承接只由平台维护，制作中项目直接提供取消入口',async()=>{
 const f=fixture(),p=f.state.projects.find(p=>p.id==='own');p.status='PROCESSING';p.claimNeedsReview=false;
 assert.match(f.ui.projectLifecycleActions(p),/data-release="own"/);
 assert.doesNotMatch(f.ui.projectLifecycleActions(p),/data-check-claim/);
});
test('反馈中心转义来源文字，只有逐图评价也展示，刷新页面只调用本地查询接口',async()=>{
 const f=fixture();f.ui.feedbackState={projectId:'',before:'',pages:[]};f.ui.URLSearchParams=URLSearchParams;f.ui.statusNames={};
 const entry={projectId:'p',projectTitle:'测试反馈项目',sourceName:'来源',receivedAt:'2026-11-28',message:'<script>不能执行</script>',ratings:[{rating:'dislike',note:'<img onerror=攻击>',imageCode:null}]};
 let html=f.ui.feedbackEntryHTML(entry);assert.doesNotMatch(html,/<script>|<img onerror|<table/);assert.match(html,/差评/);assert.match(html,/feedback-rating-grid/);
 html=f.ui.feedbackEntryHTML({...entry,message:''});assert.doesNotMatch(html,/整体反馈/);assert.match(html,/逐图评价/);
 f.ui.api=async url=>{f.calls.push(url);return {projects:[],feedback:[entry],hasMore:false,nextBefore:null}};
 html=await f.ui.feedbackPage();assert.match(html,/反馈中心/);assert.match(html,/读取需求方反馈/);assert.match(html,/data-feedback-card="0"/);assert.match(html,/1 条需关注/);assert.match(html,/显示历史快照/);assert.doesNotMatch(html,/<table/);assert.deepEqual(f.calls,['/api/feedback?view=cards']);
});

test('完整来源信息保留无评价项、真实主题、空值和大写评价，危险链接不执行',()=>{
 const f=fixture();f.ui.URL=URL;
 const entry={projectTitle:'无来源任务',taskTitle:'圣诞',unbound:true,externalTaskId:'7355126304206848',sourceName:'来源',externalStatus:'SUCCEEDED',receivedAt:'2026-11-30',message:'效果很好',ratings:[{rating:'DISLIKE',category:'wind',note:'尺寸差一点',imageUrl:'javascript:alert(1)'}],details:{theme:'圣诞',extra:{count:0,enabled:false,list:Array.from({length:205},(_,i)=>String(i)),html:'<script>bad</script>'}}};
 let html=f.ui.feedbackEntryHTML(entry);assert.match(html,/<h2>圣诞<\/h2>/);assert.match(html,/无来源任务/);assert.match(html,/差评/);assert.match(html,/风牌/);assert.match(html,/尺寸差一点/);assert.match(html,/>204</);assert.match(html,/>false</);assert.doesNotMatch(html,/data-delivery|src="javascript:|<script>/);
 html=f.ui.feedbackEntryHTML({...entry,message:'',ratings:[]});assert.match(html,/当前没有文字反馈或逐图评价/);assert.match(html,/完整业务信息/);
});

test('反馈详情把 PNG 地址展示为按需 WebP 缩略图并保留原图入口，签名地址原样保留',()=>{
 const f=fixture();f.ui.URL=URL;
 const url='https://ai-guohe-new.oss-cn-hangzhou.aliyuncs.com/sample.png';
 const html=f.ui.sourceDetailsHTML({imageRatings:[{imageUrl:url}],listingImages:{effect:[url]}});
 assert.match(html,/loading="lazy"/);assert.match(html,/x-oss-process=image%2Fresize%2Cm_lfit%2Cw_320%2Ch_320%2Fformat%2Cwebp/);
 assert.ok(html.includes(`data-source-zoom="${url}"`));assert.match(html,/查看原图/);
 assert.equal(f.ui.feedbackThumbnailURL(url+'?signature=unique'),url+'?signature=unique');
});
