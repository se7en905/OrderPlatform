import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';

const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
const delivery=app.slice(app.indexOf('const deliveryJobActive='),app.indexOf('function createProject('));
const access=app.slice(app.indexOf('function projectWorkAccess('),app.indexOf('function filteredResources('));

function view(status){
 const p={id:'one',title:'示例项目',assigneeId:'artist',assigneeName:'成员',runId:'run',status,external:true,canSupplementDelivery:true,canOperateProjectWork:true,deliveryGroups:[{category:'theme',key:'wind',label:'风牌'}]};
 const version=(id,v)=>({id,version:v,status:'SENT',run_id:'run',job:{status:'SENT',uploaded:1},assets:[{id:'work',name:'风牌.png',category:'theme',groupKey:'wind',width:1200,height:900,canReplace:1}]});
 const state={detail:{project:p,submissions:[version('current',2),version('previous',1)],feedback:[{decision:'external',message:'不在项目页重复的来源反馈'}]},user:{id:'artist',role:'member'}};
 const ctx=createContext({state,activeProject:()=>p,escape:String,when:()=>'',projectLifecycleActions:()=>'',projectMedia:()=>[],requirementsHTML:()=>'<p>已映射需求字段</p>',validationCopy:()=>'',icon:()=>'',resourceCategoryOptions:()=>'',heading:()=>''});
 runInContext(access+delivery,ctx);return ctx.delivery();
}

test('已交付项目仅呈现查阅内容，交付缩略图绑定原版本，在反馈中心查阅来源评价',()=>{
 const html=view('SUBMITTED');
 assert.match(html,/需求详情.*已映射需求字段/s);
 assert.match(html,/去反馈中心/);
 assert.doesNotMatch(html,/本机文件夹|共享作品文件夹|交付校验要求|不在项目页重复/);
 assert.match(html,/delivery-version" open><summary><strong>第 2 版/);
 assert.match(html,/delivery-version" ><summary><strong>第 1 版/);
 assert.match(html,/风牌 <small>1 张/);
 assert.match(html,/submissionId=current&preview=1/);
 assert.match(html,/更新这张图/);
});

test('制作中和需要调整仍可整理新交付，其余状态不呈现文件选择器',()=>{
 for(const status of ['PROCESSING','CHANGES_REQUESTED']){
  const html=view(status);
  assert.match(html,/<section class="panel resource-panel" aria-labelledby="project-resource-heading"><div class="resource-panel-heading"><h2[^>]*id="project-resource-heading">整理交付作品<\/h2>.*本机文件夹.*共享作品文件夹/s);
 }
 for(const status of ['SUBMITTING','NEEDS_ATTENTION','COMPLETED','ARCHIVED'])assert.doesNotMatch(view(status),/本机文件夹|共享作品文件夹/);
});
