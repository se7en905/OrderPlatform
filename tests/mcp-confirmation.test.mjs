import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirmed } from '../lib/mcp.mjs';

test('来源显式成功可在外层或data中，但任何矛盾和失败信号都不能被包装层掩盖',()=>{
 assert.equal(confirmed({success:true,data:{taskId:'p',runId:'r'}},'PROCESSING',{taskId:'p',runId:'r'}),true);
 assert.equal(confirmed({data:{success:true,status:'PROCESSING'}},'PROCESSING'),true);
 for(const response of [{success:false,data:{success:true,status:'PROCESSING'}},{success:true,data:{success:false}},{success:true,data:{status:'FAILED'}},{status:'FAILED',data:{status:'PROCESSING'}},{code:200,data:{taskId:'p'}},{data:{runId:'r'}},null,[]])assert.equal(confirmed(response,'PROCESSING'),false);
 assert.equal(confirmed({success:true,data:{runId:'other'}},'PROCESSING',{runId:'r'}),false);
 assert.equal(confirmed({status:'PROCESSING',taskId:'other'},'PROCESSING',{taskId:'p'}),false);
});
