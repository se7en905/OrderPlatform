import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';
import { deliveryGroups } from '../lib/delivery-groups.mjs';

const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
const helpers=app.slice(app.indexOf('const deliveryCategory='),app.indexOf('let toastTimer'));
const deliveryBlock=app.slice(app.indexOf('function projectWorkAccess('),app.indexOf('function filteredResources('));
const preparation=app.slice(app.indexOf('async function prepareDelivery('),app.indexOf('async function projectDeliveryDimensions('));
const staging=app.slice(app.indexOf('async function fileSHA256('),app.indexOf('async function submitReplacement('));
test('前端麻将交付保持细分类别，缺少必需类别时在上传前阻止，通用来源仍为两类',async()=>{
  const project={assigneeId:'worker',status:'PROCESSING',deliveryGroups:deliveryGroups({deliveryContract:'mahjong-v1'}),requiredTheme:7,requiredListing:2,minWidth:1,minHeight:1,maxUploadMiB:50};
  const entries=project.deliveryGroups.filter(g=>g.required).map((g,i)=>({path:`${i}.png`,name:`${i}.png`,previewUrl:`blob:isolated-${i}`,size:100,group:g}));
  entries.push({...entries[0],path:'0-同组副本.png'});
  const state={selected:'test',user:{id:'worker'},resourceCategories:new Map(entries.map(e=>[e.path,`${e.group.category}:${e.group.key}`])),orders:new Map(),prepared:[],busy:false};let reviewed=0;
  const context=createContext({state,location:{hash:'#delivery/test'},crypto:{randomUUID:()=> 'isolated-key',subtle:{digest:async(_algorithm,bytes)=>bytes}},activeProject:()=>project,allResourceImages:()=>entries,editable:()=>true,saveDraft:async()=>{},resourceKey:e=>e.path,renderResources(){},projectDeliveryDimensions:async()=>({width:100,height:100}),readPreviewFile:async item=>({size:item.size,arrayBuffer:async()=>new Uint8Array([parseInt(item.path,10)]).buffer}),formatBytes:String,escape:String,toast(){},showDeliveryReview(){reviewed++},api(url,{body}){assert.equal(url,'/api/projects/test/staging-plan');assert.equal(body.reserve,undefined);assert.equal(body.entries.length,9);return {reusable:2}}});
  runInContext(helpers+'\n'+deliveryBlock+'\n'+staging+'\n'+preparation+'\nglobalThis.bridge={prepareDelivery,deliveryChoices,resourceCategoryOptions};',context);
  assert.match(context.bridge.resourceCategoryOptions('theme:wind'),/theme:wind" selected/);
  await context.bridge.prepareDelivery();assert.equal(reviewed,1);assert.equal(state.prepared.length,9);assert.equal(state.prepared[0].category,'theme');assert.equal(state.prepared[0].groupKey,'wind');
  assert.equal(state.deliveryReview.duplicates[0].path,'0-同组副本.png');
  assert.equal(state.deliveryReview.staging.reusable,2);
  entries[0].size=51*1024*1024;await assert.rejects(context.bridge.prepareDelivery(),/0\.png.*未上传任何图片/);entries[0].size=100;
  state.resourceCategories.set(entries.at(-1).path,'theme:dragon');await assert.rejects(context.bridge.prepareDelivery(),/内容相同但分组不同/);
  state.resourceCategories.set(entries[0].path,'theme:dragon');await assert.rejects(context.bridge.prepareDelivery(),/缺少风牌/);assert.equal(reviewed,1);
  project.deliveryGroups=[];assert.equal(JSON.stringify(context.bridge.deliveryChoices()),JSON.stringify([['theme','主题作品'],['listing','展示作品']]));
});

test('正式交付置灰时说明账号、项目状态、制作窗口或来源限制',()=>{
  const context=createContext({});runInContext(deliveryBlock,context);
  const worker={id:'worker'},p={assigneeId:worker.id,assigneeName:'承接成员',status:'PROCESSING'};
  assert.match(context.projectDeliveryBlock(p,{id:'other',role:'member'}),/当前账号仅可查看.*承接成员/);
  assert.equal(context.projectDeliveryBlock({...p,canOperateProjectWork:true},{id:'admin',role:'admin'}),'');
  assert.match(context.projectDeliveryBlock({...p,canOperateProjectWork:true},{id:'other',role:'member'}),/当前账号仅可查看/);
  assert.match(context.projectDeliveryBlock({...p,status:'SUBMITTING'},worker),/正在交付/);
  assert.match(context.projectDeliveryBlock({...p,status:'NEEDS_ATTENTION'},worker),/需要核对/);
  assert.match(context.projectDeliveryBlock({...p,leaseUntil:'2000-01-01'},worker),/已到期/);
  assert.match(context.projectDeliveryBlock({...p,deliveryAvailable:false},worker),/暂未配置/);
  assert.equal(context.projectDeliveryBlock(p,worker),'');
});

test('项目交付依据回执就地显示已传张数，直到来源确认才重新渲染',async()=>{
  const timers=[],messages=[],toastMessages=[];
  let reads=0,renders=0;
  const progress={dataset:{deliveryProgress:'version-1'},get textContent(){return messages.at(-1)},set textContent(value){messages.push(value)}};
  const response=[
    {status:'QUEUED',job:{status:'RUNNING',uploaded:1}},
    {status:'QUEUED',job:{status:'RUNNING',uploaded:2}},
    {status:'SENT',job:{status:'SENT',uploaded:2}},
  ];
  const context=createContext({
    state:{user:{id:'worker'},selected:'test',projects:[{id:'test'}]},
    location:{hash:'#delivery/test'},route:()=> 'delivery',
    document:{hidden:false,querySelectorAll:()=>[progress]},
    setTimeout:callback=>timers.push(callback),
    api:async()=>({project:{id:'test'},submissions:[{id:'version-1',assets:[{},{}],...response[reads++]}]}),
    render:async()=>{renders++},toast:message=>toastMessages.push(message),
  });
  runInContext('let projectDeliveryWatch;'+app.slice(app.indexOf('const deliveryJobActive='),app.indexOf('function historyHTML('))+app.slice(app.indexOf('async function watchProjectDelivery('),app.indexOf('function messages(')),context);
  const watch=context.watchProjectDelivery('test','version-1');
  await context.watchProjectDelivery('test','version-1');
  assert.equal(timers.length,1);
  for(let i=0;i<2;i++){
    timers.shift()();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(renders,0);
  }
  assert.match(messages[0],/已上传 1 \/ 2 张/);
  assert.match(messages[1],/2 \/ 2 张，正在确认来源任务结果/);
  timers.shift()();await watch;
  assert.equal(reads,3);assert.equal(renders,1);assert.deepEqual(toastMessages,['来源已确认任务结果。']);
});
