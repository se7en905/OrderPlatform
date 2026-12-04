import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';
import {deliveryGroups} from '../lib/delivery-groups.mjs';

const script=await readFile(new URL('../workspace.js',import.meta.url),'utf8');
const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
const groups=deliveryGroups({deliveryContract:'mahjong-v1'}),choices=groups.map(g=>[g.category+':'+g.key,g.label]);
function fixture(){
  const events=new Map(),requests=[],state={user:{id:'isolated-member'},projects:[]};
  const context=createContext({state,document:{addEventListener(type,fn){const callbacks=events.get(type)||[];callbacks.push(fn);events.set(type,callbacks)}},URL:{createObjectURL:()=> 'blob:isolated',revokeObjectURL(){}},route:()=> 'workspace',escape:v=>String(v??''),formatBytes:String,blank:()=>'',heading:()=>'',when:String,toast(){},$:()=>({value:'',innerHTML:''}),api:url=>{requests.push(url);throw Error('自动分类不能发送请求')}});
  runInContext(script+'\npaintWorkspace=()=>{};globalThis.b={inferDeliveryImageGroup,workspaceState,workspacePreviews,workspaceApplyAutoGroups,workspaceSetGroup,workspaceSwitchView,workspaceClassificationHTML,workspaceFiltered,workspaceAccept};',context);
  const b=context.b;b.workspaceState.sources=[{id:'mahjong',name:'测试来源',groups},{id:'generic',name:'通用来源',groups:[]}];b.workspaceState.sourceId='mahjong';
  return {b,context,state,requests,events,emit(type,target){for(const callback of events.get(type)||[])callback({target})},infer:path=>b.inferDeliveryImageGroup(path,choices)};
}

test('按真实层级与Windows分隔符识别十类目录，编号前缀和明确别名不要求重复手填',()=>{
  const f=fixture();for(const g of groups)assert.equal(f.infer(`作品/01_${g.label}/子目录/1.png`).value,g.category+':'+g.key);
  assert.equal(f.infer('作品\\listing图片\\纯色底图\\11.png').value,'listing:solid_background');
  assert.equal(f.infer('作品/themeImages/wind/图.png').value,'theme:wind');
  assert.equal(f.infer('风牌/图.png').value,'theme:wind');assert.equal(f.infer('作品/索子/1.png').value,'theme:bamboo');
});

test('风龙混合与花牌Joker混合目录按明确标准文件名区分，无依据的普通文件名保持待核对',()=>{
  const f=fixture();for(const name of ['E','N','S','W','字母E','字母N'])assert.equal(f.infer(`作品/风牌+龙牌/${name}.png`).value,'theme:wind');
  for(const name of ['R','G','RED','GREEN','SOAP','SOAP字标'])assert.equal(f.infer(`作品/风牌+龙牌/${name}.png`).value,'theme:dragon');
  for(const name of ['F1','F8','FLOWER','flower','FLOWER-F1','FLOWER-01-FLOWER'])assert.equal(f.infer(`作品/FL+joker/${name}.png`).value,'theme:flower');
  for(const name of ['JOKER-A','JokerA','JOKER-B-JOKER'])assert.equal(f.infer(`作品/FL+joker/${name}.png`).value,'theme:joker');
  assert.equal(f.infer('作品/风牌+龙牌/1.png').value,'');assert.equal(f.infer('作品/FL+joker/1.png').value,'');assert.equal(f.infer('作品/E.png').value,'');assert.equal(f.infer('作品/F1.png').value,'');
});

test('明确的展示目录优先于牌型文件名；未知展示大类不猜子类，冲突不默默择一',()=>{
  const f=fixture();for(const name of ['FL+joker','万牌红龙','桌垫配件图','Met1'])assert.equal(f.infer(`作品/listing图片/效果图/${name}.png`).value,'listing:lifestyle');
  assert.equal(f.infer('作品/listing图片/main-9种狗.png').value,'');
  assert.equal(f.infer('作品/风牌/筒牌/1.png').status,'conflict');assert.equal(f.infer('作品/风牌+未知/1.png').value,'');
  assert.equal(f.infer('作品/风景/1.png').value,'');assert.equal(f.infer('作品/桌垫效果/1.png').value,'');
  assert.equal(f.infer('作品/Met1.png').value,'theme:table_mat');assert.equal(f.infer('作品/主题-桌垫.png').value,'theme:table_mat');
});

test('只填写来源允许的类别，不因来源缺项猜到别类；通用来源只填大类',()=>{
  const f=fixture(),infer=f.b.inferDeliveryImageGroup;
  assert.equal(infer('作品/龙牌/1.png',[['theme:wind','风牌']]).status,'unsupported');
  assert.equal(infer('作品/风牌+龙牌/E.png',[['listing:lifestyle','效果图']]).value,'');
  assert.equal(infer('作品/风牌+龙牌/1.png',[['theme','主题作品'],['listing','展示作品']]).value,'theme');
  assert.equal(infer('作品/listing图片/main.png',[['theme','主题作品'],['listing','展示作品']]).value,'listing');
  assert.equal(infer('作品/自定义类/1.png',[['theme:special','自定义类']]).value,'theme:special');
});

test('自动整理不勾选、不发请求、不建编号；手动修改和手动留空不会被重绘或来源切换覆盖',()=>{
  const f=fixture(),w=f.b.workspaceState;w.entries=[{path:'作品/风牌/E.png',file:{name:'E.png'}},{path:'作品/风牌+龙牌/1.png',file:{name:'1.png'}}];f.b.workspaceApplyAutoGroups();assert.equal(w.groups.get(w.entries[0].path),'theme:wind');assert.equal(w.groups.has(w.entries[1].path),false);assert.equal(w.checked.size,0);assert.equal(w.batch,null);assert.equal(f.requests.length,0);
  f.b.workspaceSetGroup(w.entries[0].path,'theme:dragon');f.b.workspaceApplyAutoGroups();assert.equal(w.groups.get(w.entries[0].path),'theme:dragon');
  f.b.workspaceSetGroup(w.entries[0].path,'');f.b.workspaceApplyAutoGroups();assert.equal(w.groups.get(w.entries[0].path),'');
  w.sourceId='generic';f.b.workspaceApplyAutoGroups();assert.equal(w.groups.get(w.entries[0].path),'');assert.equal(w.groups.get(w.entries[1].path),'theme');
  const html=f.b.workspaceClassificationHTML();assert.match(html,/已自动识别 1 张/);assert.match(html,/待核对 1 张/);assert.match(html,/只看待核对/);w.onlyPending=true;assert.equal(f.b.workspaceFiltered().length,1);
});

test('本机导入自动识别并预填文件夹批次名，个人与共享的修正和待核对视图互相隔离',async()=>{
  const f=fixture(),w=f.b.workspaceState;await f.b.workspaceAccept([{name:'E.png',webkitRelativePath:'本机作品/风牌/E.png',size:10}]);assert.equal(w.title,'本机作品');assert.equal(w.groups.get('本机作品/风牌/E.png'),'theme:wind');assert.equal(w.groupHints.get('本机作品/风牌/E.png').kind,'auto');
  assert.match(f.b.workspaceClassificationHTML(),/已自动识别 1 张/);
  f.emit('input',{id:'workspace-title',value:'负责人自定义名称'});f.b.workspaceSwitchView('shared',false);f.b.workspaceSwitchView('personal',false);assert.equal(w.title,'负责人自定义名称');assert.equal(w.groups.get('本机作品/风牌/E.png'),'theme:wind');assert.equal(f.requests.length,0);
});

test('共享作品打开后自动填入细类，仅访问元数据接口，不读像素、不建编号、不调用外部',async()=>{
  const f=fixture(),shared=await readFile(new URL('../shared-workspace.js',import.meta.url),'utf8'),calls=[];
  f.context.api=async url=>{calls.push(url);if(!url.startsWith('/api/workspace/shared/images?'))throw Error('未批准的写入');return {work:'作品',images:[{path:'作品/风牌+龙牌/字母E.png',file:{name:'字母E.png'}},{path:'作品/listing图片/效果图/桌垫配件图.png',file:{name:'桌垫配件图.png'}}]}};
  runInContext(shared+'\nsharedWorkspace.config={revision:"isolated"};globalThis.openShared=openSharedWork;',f.context);await f.context.openShared('作品','organize');
  const w=f.b.workspaceState;assert.equal(w.groups.get('作品/风牌+龙牌/字母E.png'),'theme:wind');assert.equal(w.groups.get('作品/listing图片/效果图/桌垫配件图.png'),'listing:lifestyle');assert.equal(w.checked.size,0);assert.equal(w.batch,null);assert.equal(calls.length,1);
  w.checked.add('作品/风牌+龙牌/字母E.png');assert.match(f.b.workspaceClassificationHTML(),/已勾选图片尚缺：龙牌/);
});

test('项目交付的本机与受控服务器资源复用同一规则，保留既有手动/草稿类别与未选择状态',()=>{
  const f=fixture();const start=app.indexOf('function autoClassifyProjectResources(){'),end=app.indexOf('function onResourcesLoaded()',start);assert.ok(start>=0&&end>start);
  const entries=[{path:'E.png'},{path:'N.png'},{path:'不明确.png'}],state={resourceMode:'local',localRootName:'风牌',resourceCategories:new Map([['N.png','backup']]),checked:new Set()};
  Object.assign(f.context,{state,activeProject:()=>({deliveryGroups:groups}),allResourceImages:()=>entries,resourceKey:e=>e.path,editable:()=>true});runInContext(app.slice(start,end)+'\nautoClassifyProjectResources();',f.context);
  assert.equal(state.resourceCategories.get('E.png'),'theme:wind');assert.equal(state.resourceCategories.get('N.png'),'backup');assert.equal(state.checked.size,0);
  state.resourceMode='server';state.resourceCategories.clear();entries[0].path='资源/效果图/万牌红龙.png';runInContext('autoClassifyProjectResources()',f.context);assert.equal(state.resourceCategories.get(entries[0].path),'listing:lifestyle');assert.equal(state.resourceCategories.has('N.png'),false);
});
