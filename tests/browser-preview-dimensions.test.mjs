import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';
const script=await readFile(new URL('../workspace.js',import.meta.url),'utf8');
function fixture(){
 const events=new Map(),badge={hidden:true,textContent:'',removeAttribute(key){delete this[key]}},card={querySelector:()=>badge};
 const img={naturalWidth:2400,naturalHeight:1600,attrs:{src:'blob:isolated'},matches:s=>s==='[data-preview-image]',closest:()=>card,hasAttribute:k=>Object.hasOwn(img.attrs,k),getAttribute:k=>img.attrs[k]||null};
 const context=createContext({state:{user:{id:'isolated-member'},projects:[]},document:{addEventListener(type,fn){const callbacks=events.get(type)||[];callbacks.push(fn);events.set(type,callbacks)}},URL:{createObjectURL:()=> 'blob:isolated',revokeObjectURL(){}},escape:String,formatBytes:String,blank:()=>'',api(){throw Error('显示尺寸不应发起接口请求')}});
 runInContext(script+'\nglobalThis.b={updatePreviewDimensions,resetPreviewDimensions,previewDimensionsHTML,workspaceGrid,workspaceState};',context);
 return {b:context.b,img,badge,emit(type){for(const fn of events.get(type)||[])fn({target:img})}};
}
test('本机与普通预览在加载成功后显示原图像素尺寸，不使用缩略图显示宽高',()=>{
 const f=fixture();f.img.width=200;f.img.height=100;f.emit('load');assert.equal(f.badge.textContent,'2400 × 1600 px');assert.equal(f.badge.hidden,false);assert.match(f.badge.title,/宽 2400 像素，高 1600 像素/);
 f.emit('error');assert.equal(f.badge.hidden,true);assert.equal(f.badge.textContent,'');assert.equal(f.badge.title,undefined);
});
test('未读取、读取失败或无效尺寸不显示0值或旧尺寸，宽图竖图均按真实宽高显示',()=>{
 const f=fixture();delete f.img.attrs.src;f.emit('load');assert.equal(f.badge.hidden,true);
 f.img.attrs.src='blob:isolated';for(const [w,h] of [[0,100],[100,0],[NaN,100],[Infinity,100]]){f.img.naturalWidth=w;f.img.naturalHeight=h;f.emit('load');assert.equal(f.badge.hidden,true)}
 f.img.naturalWidth=1000;f.img.naturalHeight=3000;f.emit('load');assert.equal(f.badge.textContent,'1000 × 3000 px');f.b.resetPreviewDimensions(f.img);assert.equal(f.badge.hidden,true);
});
test('本机和整理交付卡片将尺寸位保留在文件名右侧，初始隐藏且不增加预览请求',()=>{
 const f=fixture();f.b.workspaceState.entries=[{path:'作品/图.png',file:{name:'图.png',size:10}}];const html=f.b.workspaceGrid();assert.match(html,/data-preview-card/);assert.match(html,/data-preview-image/);assert.match(html,/<p class="preview-caption"[^>]*><span>图.png<\/span><small class="preview-dimensions" data-preview-dimensions hidden>/);
 assert.doesNotMatch(html,/2400|1600/);assert.equal((html.match(/<img /g)||[]).length,1);
});
