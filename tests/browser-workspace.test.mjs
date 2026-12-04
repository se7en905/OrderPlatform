import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const script=await readFile(new URL('../workspace.js',import.meta.url),'utf8');
function fixture(){let made=0;const revoked=[],events=new Map(),messages=[];const context=createContext({state:{user:{id:'isolated-member'},projects:[]},URL:{createObjectURL:()=>`blob:test-${++made}`,revokeObjectURL:url=>revoked.push(url)},crypto:webcrypto,document:{addEventListener:(type,fn)=>{const values=events.get(type)||[];values.push(fn);events.set(type,values)}},route:()=> 'workspace',heading:()=>'',blank:()=>'',escape:value=>String(value??'').replaceAll('<','&lt;'),formatBytes:String,when:String,api:()=>{throw Error('本机预览不能请求服务端')},toast:m=>messages.push(m),$:()=>({innerHTML:''})});runInContext(script+'\npaintWorkspace=()=>{};globalThis.bridge={workspaceState,workspaceAccept,workspaceGrid,workspaceHash,resetWorkspace,workspaceCode,sourceMediaHTML};',context);return {b:context.bridge,events,revoked,messages,made:()=>made}}
const file=(name,relative=name)=>({name,webkitRelativePath:relative,type:'image/png',size:10,arrayBuffer:async()=>new Uint8Array([1,2,3]).buffer});
test('独立作品区无需项目即可选择文件夹，完整分页预览仅创建当前页地址，退出释放内存',async()=>{
 const f=fixture();await f.b.workspaceAccept(Array.from({length:100},(_,i)=>file(`${i}.png`,`成品/子目录/${i}.png`)));assert.equal(f.b.workspaceState.entries.length,100);assert.equal(f.made(),0);
 const html=f.b.workspaceGrid();assert.equal((html.match(/workspace-thumb/g)||[]).length,48);assert.equal(f.made(),48);f.b.workspaceState.page=1;f.b.workspaceGrid();assert.equal(f.revoked.length,48);assert.equal(f.b.workspaceState.entries.length,100);
 const entry=f.b.workspaceState.entries[0],hash=await f.b.workspaceHash(entry);f.b.workspaceState.batch={files:[{sha256:hash,code:'OP-TEST-001'}]};assert.equal(f.b.workspaceCode(entry),'OP-TEST-001');
 f.b.resetWorkspace();assert.equal(f.b.workspaceState.entries.length,0);assert.equal(f.revoked.length,96);
});
test('拖入旧目录接口读取所有批次，未找到路径或完整磁盘路径不破坏原预览',async()=>{
 const f=fixture(),items=Array.from({length:130},(_,i)=>({isFile:true,name:`${i}.png`,file:ok=>ok(file(`${i}.png`))}));let page=0;
 const folder={isDirectory:true,name:'成品',createReader:()=>({readEntries:ok=>ok(page++===0?items.slice(0,100):page===2?items.slice(100):[])})};
 await f.b.workspaceAccept({items:[{webkitGetAsEntry:()=>folder}]});assert.equal(f.b.workspaceState.entries.length,130);assert.equal(page,3);
 await assert.rejects(f.b.workspaceAccept([file('ignored.psd')]),/没有可预览/);assert.equal(f.b.workspaceState.entries.length,130);
 assert.equal(f.b.sourceMediaHTML({requirements:{media:[{label:'参考<图',url:'https://images.example.test/ref.png'}]}}).includes('referrerpolicy="no-referrer"'),true);
});
