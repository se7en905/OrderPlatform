import { createServer } from 'node:http';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlatform } from '../lib/platform.mjs';
import { passwordHash } from '../lib/security.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const base = fileURLToPath(new URL('../work/preview/', import.meta.url));
const port = 4395;
let app;
const server = createServer((req, res) => {
  if (app) return app.handler(req, res);
  res.writeHead(503).end('预览正在启动');
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', resolve);
});
try {
  await mkdir(base, { recursive:true, mode:0o700 });
  const dir = await mkdtemp(path.join(base, 'demo-'));
  const resourceRoot = path.join(dir, 'resources');
  await mkdir(resourceRoot, { mode: 0o700 });
  const runtime = { ssoRequired: false, publicOrigin: '', parentOrigins: [] };
  const demo = await createPlatform({
    projectRoot: root, dataDir: dir, resourceRoot, runtime, getPort: () => port,
    transport: async () => { throw new Error('演示环境不连接外部来源。'); },
  });
  const { store } = demo;
  const password = await passwordHash('OrderPreview2026!');
  const stamp = new Date().toISOString();
  store.atomic(() => {
    store.run('INSERT INTO users VALUES(?,?,?,?,?,?,?)','preview-admin','preview-admin','演示管理员',password,'admin',1,stamp);
    store.run('INSERT INTO users VALUES(?,?,?,?,?,?,?)','preview-member','preview-member','演示成员',password,'member',1,stamp);
    for (const issuer of ['art-workbench-development','art-workbench-stable']) {
      store.run('INSERT INTO identities(issuer,subject,user_id,created_at,updated_at,account_name) VALUES(?,?,?,?,?,?)',issuer,'demo-workbench-user','preview-member',stamp,stamp,'演示成员');
      store.audit({id:'preview-member',identityIssuer:issuer,workbenchUserId:'demo-workbench-user'},'工作台身份进入',null,'演示记录');
    }
    store.run('INSERT INTO sources(id,name,endpoint,secret,enabled,config_json,last_sync,created_at) VALUES(?,?,?,?,?,?,?,?)','demo-source','演示来源','https://preview.invalid/mcp','',1,'{}',stamp,stamp);
    const samples = [
      ['demo-1','演示 · 西部牛仔主题','OPEN',null,null,'PENDING',''],
      ['demo-2','演示 · 海边派对','PROCESSING','preview-member','demo-run','PROCESSING','主题方向清晰，可以继续制作。'],
      ['demo-3','演示 · 音乐主题','COMPLETED','preview-member','demo-delivered','SUCCEEDED','建议统一展示图背景色。'],
      ['demo-4','演示 · 运动主题','OPEN',null,null,'PENDING',''],
    ];
    for (const [project, title, status, owner, run, externalStatus, feedback] of samples) {
      store.run('INSERT INTO projects(id,title,description,status,source_id,external_id,assignee_id,run_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',project,title,'这是本机预览使用的演示需求。',status,'demo-source',project,owner,run,stamp,stamp);
      store.run('INSERT INTO source_feedback(id,source_id,external_id,task_title,task_status,project_id,message,ratings_json,details_json,external_key,first_seen_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',`${project}-feedback`,'demo-source',project,title,externalStatus,project,feedback,'[]','{}',`${project}-snapshot`,stamp,stamp);
    }
    store.run('INSERT INTO source_feedback_sync(source_id,state,checked_at,completed_at) VALUES(?,?,?,?)','demo-source','complete',stamp,stamp);
    store.audit({id:'preview-member'},'承接项目','demo-2','演示记录');
  });
  app = demo;
  console.log(`接单平台演示预览已启动 http://127.0.0.1:${port}/`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => { app.close(); process.exit(0); }));
} catch (error) {
  server.close();
  throw error;
}
