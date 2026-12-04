import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {promises as dns} from 'node:dns';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import https from 'node:https';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {MCP} from '../lib/mcp.mjs';
import {planZip} from '../lib/zip.mjs';

test('整包使用生产 HTTPS 客户端发送完整 JSON 和 ZIP，接收 SSE 回执与协议错误', async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'orderplatform-archive-transport-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const keyPath=path.join(dir,'key.pem'),certPath=path.join(dir,'cert.pem');
  await promisify(execFile)('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=IP:127.0.0.1','-keyout',keyPath,'-out',certPath]);
  const [key,cert]=await Promise.all([readFile(keyPath),readFile(certPath)]);
  const endpoint=new URL('https://archive.example.test/mcp');
  const entries=[{path:'演示作品/',size:0,directory:true},{path:'演示作品/图.bin',size:28*1024*1024+1}];
  const zip=planZip(entries);
  const validation=async()=>{};
  async function* fileContents(entry){
    const block=Buffer.alloc(256*1024-1,123);
    for(let offset=0;offset<entry.size;offset+=block.length)yield block.subarray(0,Math.min(block.length,entry.size-offset));
  }
  const file={size:zip.size,open:()=>zip.open(fileContents,validation)};
  const expected=createHash('sha256');
  for await(const chunk of file.open())expected.update(chunk);
  const expectedHash=expected.digest('hex');
  let resultMode='receipt',uploads=0,serverError;
  const server=https.createServer({key,cert},async(req,res)=>{
    try{
      assert.equal(req.url,endpoint.pathname);
      assert.equal(req.headers.authorization,'Bearer test-only');
      const body=[];
      for await(const chunk of req)body.push(chunk);
      const bytes=Buffer.concat(body);
      const message=JSON.parse(bytes);
      if(message.method==='initialize'){
        res.writeHead(200,{'Content-Type':'application/json','Mcp-Session-Id':'test-session'});
        res.end(JSON.stringify({jsonrpc:'2.0',id:message.id,result:{protocolVersion:'2025-11-25'}}));
        return;
      }
      assert.equal(req.headers['mcp-session-id'],'test-session');
      if(message.method==='notifications/initialized'){res.writeHead(202).end();return}
      uploads++;
      assert.equal(message.method,'tools/call');
      assert.equal(message.params.name,'file_upload');
      assert.equal(Number(req.headers['content-length']),bytes.length);
      const args=message.params.arguments;
      assert.equal(args.fileName,'演示作品.zip');
      assert.equal(args.contentType,'application/zip');
      const archive=Buffer.from(args.contentBase64,'base64');
      assert.equal(archive.length,file.size);
      assert.equal(createHash('sha256').update(archive).digest('hex'),expectedHash);
      const answer=resultMode==='receipt'?{result:{structuredContent:{url:'https://archive.example.test/receipt.zip'}}}
        :{error:{code:-32602,message:'模拟来源错误细节'}};
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.end(`data: ${JSON.stringify({jsonrpc:'2.0',id:message.id,...answer})}\n\n`);
    }catch(error){serverError=error;res.writeHead(500).end()}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()}));
  const realRequest=https.request;
  const addresses=[{address:'93.184.216.34',family:4}];
  t.mock.method(dns,'lookup',async hostname=>{assert.equal(hostname,endpoint.hostname);return addresses});
  t.mock.method(https,'request',(url,options,callback)=>{
    assert.equal(url.href,endpoint.href);
    options.lookup(url.hostname,{all:true},(error,result)=>{assert.ifError(error);assert.deepEqual(result,addresses)});
    const {lookup,...requestOptions}=options;
    return realRequest(new URL(endpoint.pathname,`https://127.0.0.1:${server.address().port}`),
      {...requestOptions,ca:cert,rejectUnauthorized:true,agent:false},callback);
  });
  const client=new MCP({open:()=> 'test-only'});
  const source={id:'fixture',endpoint:endpoint.href,config_json:'{}',secret:'fixture',tools_json:JSON.stringify([
    {name:'file_upload',inputSchema:{required:['fileName','contentType','contentBase64']}}
  ])};
  const send=()=>client.call(source,'file_upload',{fileName:'演示作品.zip',contentType:'application/zip',contentBase64:''},file);
  assert.deepEqual(await send(),{url:'https://archive.example.test/receipt.zip'});
  resultMode='error';
  await assert.rejects(send(),error=>error.rpcStage==='来源工具调用'&&error.rpcCode===-32602);
  assert.ifError(serverError);
  assert.equal(uploads,2);
});
