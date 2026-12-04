import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';
const source=await readFile(new URL('../log-management.js',import.meta.url),'utf8');
function fixture(){
 const listeners=new Map(),calls=[],elements=new Map(),modals=[];
 for(const id of ['info-dialog','confirm-dialog','records-final-delete','records-delete-form','records-error'])elements.set(id,{open:true,disabled:false,addEventListener(){},close(){this.open=false}});
 const context=createContext({Date,Error,Set,Map,JSON,URLSearchParams,state:{user:{role:'admin'}},document:{addEventListener(type,fn){const a=listeners.get(type)||[];a.push(fn);listeners.set(type,a)},querySelectorAll:()=>[]},$:id=>elements.get(id),escape:String,when:String,modal:(...args)=>modals.push(args),api:async(url,options)=>{calls.push({url,options});return {total:3}},toast:()=>{},render:async()=>{},activityState:{page:1},activityControls:()=>{}});
 runInContext(source+'\nglobalThis.bridge={showRecordDeletePreview,recordsState};',context);return {b:context.bridge,listeners,calls,e:elements,modals};
}
const preview=()=>({confirmationToken:'isolated-token',expiresAt:new Date(Date.now()+60000).toISOString(),counts:{activity:3,audit:0,observations:0},total:3,selected:3,hiddenViews:2,filter:{scope:'logs',identity:'all',kind:'view'},samples:[],mode:'filter',actorLabel:'隔离测试账号'});
test('删除二次弹窗没有输入框，按钮可直接确认，仍提交一次性令牌且阻止重复发送',async()=>{
 const f=fixture();f.b.showRecordDeletePreview(preview(),'activity');const [,body,footer]=f.modals[0];assert.doesNotMatch(body,/<input|records-confirmation/);assert.match(body,/无需填写内容/);assert.match(body,/2 条旧浏览记录/);assert.match(footer,/>确认删除</);assert.doesNotMatch(footer,/disabled/);
 const submit=f.listeners.get('submit')[0],event={target:{id:'records-delete-form'},preventDefault(){}};submit(event);submit(event);await new Promise(resolve=>setImmediate(resolve));assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.body.confirm,true);assert.equal(f.calls[0].options.body.confirmationToken,'isolated-token');assert.equal(f.calls[0].options.body.confirmation,undefined);
});
test('取消、已失效或没有预览快照时不能提交删除',async()=>{
 const f=fixture(),p=preview();p.expiresAt=new Date(Date.now()-1000).toISOString();f.b.showRecordDeletePreview(p,'activity');f.listeners.get('submit')[0]({target:{id:'records-delete-form'},preventDefault(){}});await new Promise(resolve=>setImmediate(resolve));assert.equal(f.calls.length,0);assert.match(f.e.get('records-error').textContent,/失效/);
 f.b.recordsState.preview=null;f.listeners.get('submit')[0]({target:{id:'records-delete-form'},preventDefault(){}});await new Promise(resolve=>setImmediate(resolve));assert.equal(f.calls.length,0);
});
