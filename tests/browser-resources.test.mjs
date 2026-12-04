import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';

const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
const source=app.slice(app.indexOf('    function resourceKey('),app.indexOf('    function finishResourceDrag('));
function fixture(){
  const state={selected:'isolated-project',resourceMode:'local',resourceEntries:[],serverAll:new Map(),localEntries:[],localFiles:new Map(),localObjectUrls:new Set(),checked:new Set(),resourceCategories:new Map(),localDirectories:new Set(['']),localPrefix:''};
  let objectId=0,selected=0;const urls=[],revoked=[],messages=[];
  const window={self:{},top:{},showDirectoryPicker:()=>{throw Error('iframe 不应调用原生目录句柄接口')}};
  const context=createContext({state,window,URL:{createObjectURL:file=>{urls.push(file.name);return `blob:isolated-${++objectId}`},revokeObjectURL:url=>revoked.push(url)},
    performance:{now:()=>0},setTimeout:fn=>fn(),renderResources(){},onResourcesLoaded(){},saveDraft:async()=>{},toast:text=>messages.push(text),$:()=>({click:()=>selected++}),
    fetch(){throw Error('预览不得上传')},api(){throw Error('预览不得请求平台')},
  });
  runInContext('let localScan=0,dropRequest=0,resourceRequest=0;\n'+source+'\nglobalThis.resources={acceptFallbackFolder,openLocalPath,scanLocalDirectory,droppedEntryHandle,chooseLocalFolder};',context);
  return {state,resources:context.resources,urls,revoked,messages,window,selected:()=>selected};
}
const file=(name,webkitRelativePath=name,size=100)=>({name,webkitRelativePath,size,lastModified:1700000000000,type:'image/png'});
test('本机文件夹选择后直接生成完整本地预览，目录分类可用且不会上传',async()=>{
  const f=fixture();await f.resources.acceptFallbackFolder([file('横图.png','成品/主题图/横图.png'),file('竖图.jpg','成品/展示图/竖图.jpg'),file('原稿.psd','成品/原稿.psd'),file('隐藏.png','成品/.缓存/隐藏.png')]);
  assert.equal(f.state.localRootName,'成品');assert.deepEqual(Array.from(f.state.localEntries,e=>e.path),['展示图/竖图.jpg','主题图/横图.png']);assert.equal(f.urls.length,2);assert.ok(f.state.localDirectories.has('主题图'));assert.ok(f.messages.at(-1).includes('没有上传'));
});
test('Mac与Windows相对路径定位一致；错误路径、越界路径和完整磁盘路径不破坏现有预览',async()=>{
  const f=fixture();await f.resources.acceptFallbackFolder([file('图.png','成品/主题图/春日/图.png')]);f.resources.openLocalPath('主题图\\春日');assert.equal(f.state.localPrefix,'主题图/春日');
  for(const invalid of ['不存在','../其他目录','/Users/test/成品','C:\\作品\\成品','\\\\server\\share\\成品','file:///Users/test/成品']){f.resources.openLocalPath(invalid);assert.equal(f.state.localPrefix,'主题图/春日');assert.equal(f.state.localEntries.length,1)}
  f.resources.openLocalPath('.');assert.equal(f.state.localPrefix,'');
});
test('旧目录拖放接口必须读取所有批次直到空批次，超过100张也不漏读',async()=>{
  const f=fixture();const names=Array.from({length:125},(_,i)=>`图${i}.png`);let batch=0;
  const entry={name:'拖入文件夹',isFile:false,createReader:()=>({readEntries(resolve){batch++;resolve((batch===1?names.slice(0,100):batch===2?names.slice(100):[]).map(name=>({name,isFile:true,file:resolve=>resolve(file(name))})))}})};
  await f.resources.scanLocalDirectory(f.resources.droppedEntryHandle(entry));assert.equal(batch,3);assert.equal(f.state.localEntries.length,125);assert.equal(f.state.localFiles.size,125);
});
test('跨来源iframe使用兼容文件夹选择，取消原生选择保留原预览，超限图片不创建预览地址',async()=>{
  const f=fixture();await f.resources.chooseLocalFolder();assert.equal(f.selected(),1);assert.equal(f.state.localWaiting,false);
  await f.resources.acceptFallbackFolder([file('正常.png','成品/正常.png'),file('超限.png','成品/超限.png',51*1024*1024)]);assert.equal(f.state.localEntries.length,1);assert.equal(f.urls.length,1);
  f.window.self=f.window.top;f.window.showDirectoryPicker=async()=>{const e=Error('用户取消');e.name='AbortError';throw e};await f.resources.chooseLocalFolder();assert.equal(f.state.localEntries.length,1);assert.equal(f.revoked.length,0);
});
