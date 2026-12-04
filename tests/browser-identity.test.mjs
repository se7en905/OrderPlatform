import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';
import { randomUUID } from 'node:crypto';

// 执行真实前端握手片段，不连接真实工作台、不创建业务身份，也不需要来源凭证。
const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
const source=app.slice(app.indexOf('const workbenchIdentity='),app.indexOf('// 页面展示不是鉴权依据'));
assert.ok(source.includes('ORDERPLATFORM_AUTHENTICATED'));
const config={ssoRequired:true,parentOrigins:['https://art-a.example.test','https://art-b.example.test'],entryId:'ais_test_entry'};
function fixture({embedded=true,keepCookie=true,exchange}={}){
  const events=new Map(),posts=[],calls=[],timers=new Map(),state={user:null,authError:'',ssoRequired:false};let timerId=0;
  const parent={postMessage:(data,origin)=>posts.push({data,origin})};
  const window={parent,addEventListener:(type,fn)=>events.set(type,fn)};if(!embedded)window.parent=window;
  const context=createContext({window,state,crypto:{randomUUID},clearSession(){state.user=null},renderAuth(){},
    setTimeout(fn){timers.set(++timerId,fn);return timerId},clearTimeout(id){timers.delete(id)},
    api:async(route,options)=>{calls.push({route,options});if(route==='/api/auth/config')return config;if(route==='/api/sso/exchange'){if(exchange)return exchange();return {ok:true}}throw Error('意外请求')},
    bootstrap:async()=>{if(keepCookie)state.user={id:'isolated-browser-user'}},
    $:()=>({innerHTML:''}),blank:()=>'',
  });
  runInContext(source+'\nglobalThis.bridge={initializeIdentity,requestWorkbenchIdentity,workbenchIdentity};',context);
  const bridge=context.bridge;
  const message=(changes={})=>({source:parent,origin:config.parentOrigins[0],data:{type:'ORDERPLATFORM_TICKET',entryId:config.entryId,nonce:bridge.workbenchIdentity.nonce,ticket:'isolated-test-ticket'},...changes});
  const dispatch=async event=>{events.get('message')(event);await new Promise(resolve=>setImmediate(resolve))};
  return {bridge,state,posts,calls,timers,message,dispatch,parent};
}
test('前端握手只向精确父来源发送同轮nonce，独立打开不伪造身份',async()=>{
  const f=fixture();await f.bridge.initializeIdentity();assert.equal(f.posts.length,2);
  assert.deepEqual(f.posts.map(p=>p.origin),config.parentOrigins);assert.equal(f.posts[0].data.nonce,f.posts[1].data.nonce);assert.equal(f.posts[0].data.type,'ORDERPLATFORM_READY');
  const standalone=fixture({embedded:false,keepCookie:false});await standalone.bridge.initializeIdentity();assert.equal(standalone.posts.length,0);assert.equal(standalone.state.user,null);
});
test('前端拒绝伪造来源、窗口、入口、旧nonce和无效票据类型，真实同轮票据只能消费一次',async()=>{
  const f=fixture();await f.bridge.initializeIdentity();const good=f.message();
  for(const event of [f.message({origin:'https://evil.example.test'}),f.message({source:{}}),f.message({data:{...good.data,entryId:'other'}}),f.message({data:{...good.data,nonce:'old-nonce'}}),f.message({data:{...good.data,type:'other'}}),f.message({data:{...good.data,ticket:{secret:'not-a-ticket'}}}),f.message({data:{...good.data,ticket:'x'.repeat(12001)}})])await f.dispatch(event);
  assert.equal(f.calls.filter(c=>c.route==='/api/sso/exchange').length,0);
  await f.dispatch(good);await f.dispatch(good);assert.equal(f.calls.filter(c=>c.route==='/api/sso/exchange').length,1);
  assert.equal(f.calls.find(c=>c.route==='/api/sso/exchange').options.body.parentOrigin,good.origin);
  const ack=f.posts.filter(p=>p.data.type==='ORDERPLATFORM_AUTHENTICATED');assert.equal(ack.length,1);assert.equal(ack[0].origin,good.origin);assert.equal(ack[0].data.nonce,good.data.nonce);
});
test('连续重连使旧nonce失效；换票进行中重复点击不另开握手或清除本轮状态',async()=>{
  let finish;const f=fixture({exchange:()=>new Promise(resolve=>{finish=resolve})});await f.bridge.initializeIdentity();const old=f.message();f.bridge.requestWorkbenchIdentity();const current=f.message();assert.notEqual(current.data.nonce,old.data.nonce);
  await f.dispatch(old);assert.equal(f.calls.filter(c=>c.route==='/api/sso/exchange').length,0);
  await f.dispatch(current);assert.equal(f.bridge.workbenchIdentity.pending,true);const count=f.posts.length;
  f.bridge.requestWorkbenchIdentity();assert.equal(f.posts.length,count);assert.equal(f.bridge.workbenchIdentity.nonce,'');
  finish({ok:true});await new Promise(resolve=>setImmediate(resolve));assert.equal(f.bridge.workbenchIdentity.pending,false);assert.equal(f.posts.filter(p=>p.data.type==='ORDERPLATFORM_AUTHENTICATED').length,1);
});
test('没有工作台票据、Cookie未保留或换票失败均不发送认证成功，且保留重连能力',async()=>{
  const waiting=fixture();await waiting.bridge.initializeIdentity();for(const fn of waiting.timers.values())fn();assert.match(waiting.state.authError,/尚未收到/);assert.equal(waiting.posts.filter(p=>p.data.type==='ORDERPLATFORM_AUTHENTICATED').length,0);
  const noCookie=fixture({keepCookie:false});await noCookie.bridge.initializeIdentity();await noCookie.dispatch(noCookie.message());assert.match(noCookie.state.authError,/浏览器未保留/);assert.equal(noCookie.posts.filter(p=>p.data.type==='ORDERPLATFORM_AUTHENTICATED').length,0);
  const failed=fixture({exchange:()=>{throw Error('身份核验暂不可用')}});await failed.bridge.initializeIdentity();await failed.dispatch(failed.message());assert.match(failed.state.authError,/身份核验暂不可用/);assert.equal(failed.bridge.workbenchIdentity.pending,false);assert.equal(failed.posts.filter(p=>p.data.type==='ORDERPLATFORM_AUTHENTICATED').length,0);failed.bridge.requestWorkbenchIdentity();assert.ok(failed.bridge.workbenchIdentity.nonce);
});
