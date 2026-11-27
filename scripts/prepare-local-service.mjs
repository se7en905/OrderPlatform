import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const logDir=path.join(root,'.data/logs'),out=path.join(root,'work/local-deployment/cn.orderplatform.local.plist');
await fs.mkdir(logDir,{recursive:true,mode:0o700});await fs.mkdir(path.dirname(out),{recursive:true});
const args=[process.execPath,`--env-file-if-exists=${path.join(root,'.data/local.env')}`,path.join(root,'scripts/serve-local.mjs')];
const plist=`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>cn.orderplatform.local</string>
<key>ProgramArguments</key><array>${args.map(v=>`<string>${escape(v)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${escape(root)}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>60</integer>
<key>ExitTimeOut</key><integer>190</integer>
<key>ProcessType</key><string>Background</string>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${escape(path.join(logDir,'local.stdout.log'))}</string>
<key>StandardErrorPath</key><string>${escape(path.join(logDir,'local.stderr.log'))}</string>
</dict></plist>\n`;
await fs.writeFile(out,plist,{mode:0o600});console.log(`已生成本项目后台服务描述，尚未安装：${out}`);
