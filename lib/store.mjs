import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export class Problem extends Error {
  constructor(status, message, code = 'INVALID_REQUEST') { super(message); this.status = status; this.code = code; }
}
export function check(ok, message, status = 400, code) { if (!ok) throw new Problem(status, message, code); }
export const now = () => new Date().toISOString();
export const id = () => randomUUID();
export function text(value, label, max = 300, optional = false) {
  check(typeof value === 'string', `${label}格式不正确。`);
  const s = value.trim(); check((optional || s.length > 0) && s.length <= max, `${label}请填写${optional ? '不超过' : '1 至'} ${max} 个字符。`);
  check(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s), `${label}含不支持的字符。`); return s;
}
export function integer(value, label, min, max) { check(Number.isInteger(value) && value >= min && value <= max, `${label}应为 ${min} 至 ${max} 的整数。`); return value; }
export function safeJSON(value, fallback = {}) { try { return JSON.parse(value); } catch { return fallback; } }

export class Store {
  constructor(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.dir = dir; this.db = new DatabaseSync(path.join(dir, 'platform.sqlite'));
    chmodSync(path.join(dir, 'platform.sqlite'), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','member')), active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), csrf TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS identities (issuer TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, account_name TEXT NOT NULL DEFAULT '', PRIMARY KEY(issuer,subject));
      CREATE TABLE IF NOT EXISTS sso_replays (jti TEXT PRIMARY KEY, expires_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sso_sessions (hash TEXT PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE, issuer TEXT NOT NULL, subject TEXT NOT NULL, entry_id TEXT NOT NULL, host_session TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, name TEXT NOT NULL, endpoint TEXT NOT NULL, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL, tools_json TEXT NOT NULL DEFAULT '[]', last_sync TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_observations (source_id TEXT NOT NULL REFERENCES sources(id), kind TEXT NOT NULL, outcome TEXT NOT NULL, detail_json TEXT NOT NULL, checked_at TEXT NOT NULL, PRIMARY KEY(source_id,kind));
      CREATE TABLE IF NOT EXISTS source_read_schedules (source_id TEXT PRIMARY KEY REFERENCES sources(id), minutes INTEGER NOT NULL, generation TEXT NOT NULL, next_run_at TEXT NOT NULL, feedback_cursor_json TEXT);
      CREATE TABLE IF NOT EXISTS source_pending_reads (source_id TEXT PRIMARY KEY REFERENCES sources(id), config_key TEXT NOT NULL, next_page INTEGER, completed_at TEXT);
      CREATE TABLE IF NOT EXISTS workspace_shared_directory (id INTEGER PRIMARY KEY CHECK(id=1),root_id TEXT NOT NULL,relative_path TEXT NOT NULL,revision TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS folder_deliveries (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), work TEXT NOT NULL,
        digest TEXT NOT NULL, manifest_json TEXT NOT NULL, size INTEGER NOT NULL,
        source_id TEXT REFERENCES sources(id), status TEXT NOT NULL DEFAULT 'PREPARED',
        remote_url TEXT, created_at TEXT NOT NULL, sent_at TEXT,
        UNIQUE(user_id,work,digest)
      );
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL DEFAULT '主题组图', status TEXT NOT NULL DEFAULT 'OPEN', source_id TEXT REFERENCES sources(id), external_id TEXT, assignee_id TEXT REFERENCES users(id), run_id TEXT, progress INTEGER NOT NULL DEFAULT 0, lease_until TEXT, lease_hours INTEGER NOT NULL DEFAULT 24, required_theme INTEGER NOT NULL DEFAULT 1, required_listing INTEGER NOT NULL DEFAULT 1, min_width INTEGER NOT NULL DEFAULT 1, min_height INTEGER NOT NULL DEFAULT 1, resource_path TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(source_id,external_id));
      CREATE TABLE IF NOT EXISTS project_requirements (project_id TEXT PRIMARY KEY REFERENCES projects(id), content_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_archives (project_id TEXT PRIMARY KEY REFERENCES projects(id), previous_status TEXT NOT NULL, archived_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_releases (project_id TEXT PRIMARY KEY REFERENCES projects(id), run_id TEXT NOT NULL, requested_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS delivery_batches(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),source_id TEXT NOT NULL REFERENCES sources(id),title TEXT NOT NULL,status TEXT NOT NULL,project_id TEXT REFERENCES projects(id),run_id TEXT,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS batch_images(id TEXT PRIMARY KEY,batch_id TEXT NOT NULL REFERENCES delivery_batches(id),code TEXT UNIQUE NOT NULL,name TEXT NOT NULL,size INTEGER NOT NULL,mime TEXT NOT NULL,sha256 TEXT NOT NULL,category TEXT NOT NULL,group_key TEXT NOT NULL,position INTEGER NOT NULL,status TEXT NOT NULL,remote_url TEXT,width INTEGER NOT NULL DEFAULT 0,height INTEGER NOT NULL DEFAULT 0,UNIQUE(batch_id,sha256));
      CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL REFERENCES users(id), status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT);
      CREATE TABLE IF NOT EXISTS favorites (user_id TEXT NOT NULL REFERENCES users(id), project_id TEXT NOT NULL REFERENCES projects(id), PRIMARY KEY(user_id,project_id));
      CREATE TABLE IF NOT EXISTS drafts (project_id TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL REFERENCES users(id), run_id TEXT NOT NULL, content_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(project_id,user_id,run_id));
      CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, storage TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(project_id,user_id,sha256));
      CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL REFERENCES users(id), run_id TEXT NOT NULL, version INTEGER NOT NULL, request_key TEXT NOT NULL, manifest_hash TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(project_id,request_key), UNIQUE(project_id,version));
      CREATE TABLE IF NOT EXISTS submission_assets (submission_id TEXT NOT NULL REFERENCES submissions(id), asset_id TEXT NOT NULL REFERENCES assets(id), category TEXT NOT NULL CHECK(category IN ('theme','listing')), position INTEGER NOT NULL, remote_url TEXT, PRIMARY KEY(submission_id,asset_id));
      CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), submission_id TEXT REFERENCES submissions(id), author_id TEXT REFERENCES users(id), decision TEXT NOT NULL, message TEXT NOT NULL, ratings_json TEXT NOT NULL, external_key TEXT UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_feedback (id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id), external_id TEXT NOT NULL, task_title TEXT NOT NULL, task_status TEXT NOT NULL, project_id TEXT REFERENCES projects(id), message TEXT NOT NULL, ratings_json TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}', external_key TEXT UNIQUE NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_feedback_sync (source_id TEXT PRIMARY KEY REFERENCES sources(id), state TEXT NOT NULL, checked_at TEXT NOT NULL, completed_at TEXT);
      CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), project_id TEXT REFERENCES projects(id), title TEXT NOT NULL, body TEXT NOT NULL, read_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT REFERENCES users(id), action TEXT NOT NULL, project_id TEXT, detail TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS activity_events (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT REFERENCES users(id), identity_source TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL, display_name TEXT NOT NULL, kind TEXT NOT NULL, action TEXT NOT NULL, route TEXT NOT NULL, project_id TEXT, project_title TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS activity_actor ON activity_events(actor_id,id);
      CREATE INDEX IF NOT EXISTS activity_time ON activity_events(created_at,id);
      CREATE INDEX IF NOT EXISTS activity_identity_kind ON activity_events(identity_source,kind,id);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, submission_id TEXT UNIQUE NOT NULL REFERENCES submissions(id), status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS delivery_replacements (
        submission_id TEXT PRIMARY KEY REFERENCES submissions(id), original_submission_id TEXT NOT NULL REFERENCES submissions(id),
        original_asset_id TEXT NOT NULL REFERENCES assets(id)
      );
      CREATE TABLE IF NOT EXISTS source_delivery_windows (
        project_id TEXT NOT NULL REFERENCES projects(id), run_id TEXT NOT NULL, confirmed_at TEXT NOT NULL,
        PRIMARY KEY(project_id,run_id)
      );
      CREATE INDEX IF NOT EXISTS project_assignee ON projects(assignee_id,status);
      CREATE INDEX IF NOT EXISTS notification_user ON notifications(user_id,created_at);
      CREATE INDEX IF NOT EXISTS asset_project ON assets(project_id);
      CREATE INDEX IF NOT EXISTS source_feedback_time ON source_feedback(last_seen_at,id);
      CREATE INDEX IF NOT EXISTS source_feedback_first ON source_feedback(first_seen_at,id);
      CREATE INDEX IF NOT EXISTS source_feedback_task ON source_feedback(source_id,external_id,last_seen_at);
      CREATE INDEX IF NOT EXISTS source_feedback_external ON source_feedback(external_id);
      CREATE INDEX IF NOT EXISTS asset_source_url ON submission_assets(remote_url) WHERE remote_url IS NOT NULL;
      CREATE INDEX IF NOT EXISTS batch_image_source_url ON batch_images(remote_url) WHERE remote_url IS NOT NULL;
      PRAGMA user_version=1;`);
    // 兼容已有数据库；不删历史记录或按姓名重新映射账号。
    if(!this.all('PRAGMA table_info(assets)').some(c=>c.name==='local_copy'))this.db.exec("ALTER TABLE assets ADD COLUMN local_copy TEXT NOT NULL DEFAULT 'PRESENT'");
    if(!this.all('PRAGMA table_info(assets)').some(c=>c.name==='staged_at'))this.db.exec('ALTER TABLE assets ADD COLUMN staged_at TEXT');
    this.db.exec("CREATE INDEX IF NOT EXISTS asset_pending_release ON assets(id) WHERE local_copy='RELEASING'");
    if(!this.all('PRAGMA table_info(submission_assets)').some(c=>c.name==='group_key'))this.db.exec("ALTER TABLE submission_assets ADD COLUMN group_key TEXT NOT NULL DEFAULT ''");
    const jobColumns=this.all('PRAGMA table_info(jobs)').map(column=>column.name);
    if(!jobColumns.includes('authorized_by'))this.db.exec('ALTER TABLE jobs ADD COLUMN authorized_by TEXT REFERENCES users(id)');
    if(!jobColumns.includes('authorized_session_hash'))this.db.exec('ALTER TABLE jobs ADD COLUMN authorized_session_hash TEXT');
    if(!this.all('PRAGMA table_info(identities)').some(c=>c.name==='account_name'))this.db.exec("ALTER TABLE identities ADD COLUMN account_name TEXT NOT NULL DEFAULT ''");
    if(this.all('PRAGMA index_list(identities)').some(index=>index.origin==='u'))this.atomic(()=>{
      this.db.exec(`CREATE TABLE identities_v2 (
        issuer TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, account_name TEXT NOT NULL DEFAULT '', PRIMARY KEY(issuer,subject));
        INSERT INTO identities_v2 SELECT issuer,subject,user_id,created_at,updated_at,account_name FROM identities;
        DROP TABLE identities;
        ALTER TABLE identities_v2 RENAME TO identities;`);
    });
    this.db.exec(`CREATE INDEX IF NOT EXISTS identity_member ON identities(user_id,issuer);
      CREATE TABLE IF NOT EXISTS merged_members (
        legacy_id TEXT PRIMARY KEY REFERENCES users(id), member_id TEXT NOT NULL REFERENCES users(id), CHECK(legacy_id<>member_id));
      CREATE INDEX IF NOT EXISTS merged_member_owner ON merged_members(member_id);
      CREATE VIEW IF NOT EXISTS member_identities AS
        SELECT issuer,subject,user_id,account_name FROM identities i
        WHERE (i.issuer,i.subject)=(SELECT issuer,subject FROM identities WHERE user_id=i.user_id ORDER BY updated_at DESC,issuer,subject LIMIT 1);`);
    if(!this.all('PRAGMA table_info(activity_events)').some(c=>c.name==='account_name'))this.db.exec("ALTER TABLE activity_events ADD COLUMN account_name TEXT NOT NULL DEFAULT ''");
    if(!this.all('PRAGMA table_info(activity_events)').some(c=>c.name==='audit_id'))this.db.exec('ALTER TABLE activity_events ADD COLUMN audit_id INTEGER REFERENCES audit(id) ON DELETE SET NULL');
    this.db.exec('CREATE INDEX IF NOT EXISTS activity_audit ON activity_events(audit_id)');
    if(!this.all('PRAGMA table_info(source_feedback)').some(c=>c.name==='details_json'))this.db.exec("ALTER TABLE source_feedback ADD COLUMN details_json TEXT NOT NULL DEFAULT '{}'");
    if(!this.all('PRAGMA table_info(delivery_batches)').some(c=>c.name==='delivery_mode'))this.db.exec("ALTER TABLE delivery_batches ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT ''");
    if(!this.all('PRAGMA table_info(batch_images)').some(c=>c.name==='relative_path'))this.db.exec("ALTER TABLE batch_images ADD COLUMN relative_path TEXT NOT NULL DEFAULT ''");
    if(!this.all('PRAGMA table_info(folder_deliveries)').some(c=>c.name==='failure_note'))this.db.exec("ALTER TABLE folder_deliveries ADD COLUMN failure_note TEXT NOT NULL DEFAULT ''");
    this.db.exec('CREATE INDEX IF NOT EXISTS folder_delivery_work_status ON folder_deliveries(work,status,digest)');
    if(!this.all('PRAGMA table_info(activity_events)').some(c=>c.name==='latest_view'))this.atomic(()=>{
      // 旧浏览只标记每个账号的最后一条供列表展示，不删除或改写历史内容。
      this.db.exec(`ALTER TABLE activity_events ADD COLUMN latest_view INTEGER NOT NULL DEFAULT 0;
        UPDATE activity_events SET latest_view=1 WHERE id IN
          (SELECT max(id) FROM activity_events WHERE kind='view' AND audit_id IS NULL GROUP BY actor_id);`);
    });
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS activity_latest_view ON activity_events(coalesce(actor_id,'')) WHERE kind='view' AND audit_id IS NULL AND latest_view=1");
    // 将旧版已绑定的外部反馈迁移到来源反馈总览，保留原记录并允许后续出现未绑定任务反馈。
    this.db.exec(`INSERT OR IGNORE INTO source_feedback(id,source_id,external_id,task_title,task_status,project_id,message,ratings_json,details_json,external_key,first_seen_at,last_seen_at)
      SELECT f.id,p.source_id,p.external_id,p.title,p.status,p.id,f.message,f.ratings_json,'{}',f.external_key,f.created_at,f.created_at
      FROM feedback f JOIN projects p ON p.id=f.project_id
      WHERE f.decision='external' AND p.source_id IS NOT NULL AND f.external_key IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM source_feedback sf WHERE sf.source_id=p.source_id AND sf.external_id=p.external_id)`);
    this.run('DELETE FROM sessions WHERE expires_at <= ?', now());
    this.run('DELETE FROM sso_replays WHERE expires_at <= ?', now());
    this.run("UPDATE jobs SET status='UNCERTAIN',error='服务曾在提交期间中断，请先核对合作方是否收到结果，不要重复回传。',updated_at=? WHERE status='RUNNING'", now());
    this.run("UPDATE attempts SET status='UNCERTAIN',ended_at=? WHERE id IN (SELECT run_id FROM projects WHERE status='CLAIM_PENDING')",now());
    this.run("UPDATE projects SET status='NEEDS_ATTENTION',updated_at=? WHERE status='CLAIM_PENDING'", now());
    this.run("UPDATE projects SET status='NEEDS_ATTENTION',updated_at=? WHERE id IN (SELECT s.project_id FROM jobs j JOIN submissions s ON s.id=j.submission_id WHERE j.status='UNCERTAIN')", now());
    this.run("UPDATE batch_images SET status='UNCERTAIN' WHERE status='UPLOADING'");
    this.run("UPDATE batch_images SET status='DELIVERED' WHERE status='UPLOADED' AND batch_id IN (SELECT id FROM delivery_batches WHERE status='SENT')");
    this.run("UPDATE delivery_batches SET status='UNCERTAIN' WHERE status='SENDING'");
    this.run("UPDATE folder_deliveries SET status='UNCERTAIN' WHERE status='SENDING'");
    this.run("UPDATE projects SET status='NEEDS_ATTENTION' WHERE status='SUBMITTING' AND id IN (SELECT project_id FROM delivery_batches WHERE status='UNCERTAIN')");
  }
  get(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  atomic(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const result = fn(); this.db.exec('COMMIT'); return result; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  mergeWorkbenchAccounts(developmentIssuer,stableIssuer) {
    this.atomic(()=>{
      const pairs=this.all(`SELECT d.user_id AS development_id,s.user_id AS stable_id
        FROM identities d JOIN identities s ON s.subject=d.subject
        WHERE d.issuer=? AND s.issuer=? AND d.user_id<>s.user_id`,developmentIssuer,stableIssuer);
      for(const pair of pairs){
        const owners=this.all('SELECT id,active FROM users WHERE id IN (?,?) ORDER BY created_at,id',pair.development_id,pair.stable_id);
        const [member,legacy]=owners;
        this.run('INSERT INTO merged_members VALUES(?,?)',legacy.id,member.id);
        this.run('UPDATE merged_members SET member_id=? WHERE member_id=?',member.id,legacy.id);
        this.run('UPDATE users SET active=? WHERE id=?',member.active&&legacy.active?1:0,member.id);
        this.run('UPDATE users SET active=0 WHERE id=?',legacy.id);
        // 保留历史文件、草稿及旧包的精确行标识，避免覆盖同图片或同处理窗口的记录。
        for(const [table,column] of [
          ['identities','user_id'],['sessions','user_id'],['projects','assignee_id'],['attempts','user_id'],
          ['delivery_batches','user_id'],['submissions','user_id'],['feedback','author_id'],['notifications','user_id'],
          ['audit','actor_id'],['jobs','authorized_by']
        ])this.run(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`,member.id,legacy.id);
        this.run('INSERT OR IGNORE INTO favorites(user_id,project_id) SELECT ?,project_id FROM favorites WHERE user_id=?',member.id,legacy.id);
        this.run(`UPDATE activity_events SET latest_view=0 WHERE actor_id IN (?,?) AND kind='view' AND audit_id IS NULL AND latest_view=1
          AND id<>(SELECT id FROM activity_events WHERE actor_id IN (?,?) AND kind='view' AND audit_id IS NULL AND latest_view=1 ORDER BY created_at DESC,id DESC LIMIT 1)`,member.id,legacy.id,member.id,legacy.id);
        this.run('UPDATE activity_events SET actor_id=? WHERE actor_id=?',member.id,legacy.id);
        if(!member.active||!legacy.active)this.run('DELETE FROM sessions WHERE user_id=?',member.id);
      }
    });
  }
  recordActivity(actor,{kind,action,route='',project=null,auditId=null,createdAt=now()}) {
    // 身份与名称从服务端已建立的映射取快照，绝不接受页面自报账号或时间。
    const identity=actor?.identityIssuer?'identities':'member_identities';
    const identityCondition=actor?.identityIssuer?' AND i.issuer=? AND i.subject=?':'';
    const user=actor?.id?this.get(`SELECT u.id,u.username,u.name,i.issuer,i.subject,i.account_name FROM users u LEFT JOIN ${identity} i ON i.user_id=u.id${identityCondition} WHERE u.id=?`,...(actor.identityIssuer?[actor.identityIssuer,actor.workbenchUserId,actor.id]:[actor.id])):null;
    const target=project?this.get('SELECT title FROM projects WHERE id=?',project):null;
    const values=[user?.id||null,user?.subject?'workbench':user?'local':'system',user?.issuer||'',user?.subject||user?.username||'',user?.name||'系统',kind,action,route,project||null,target?.title||'',createdAt,user?.subject?user.account_name:user?.username||'',auditId];
    const latestView=kind==='view'&&auditId===null;
    // 同一稳定账号跨页面、标签页只更新一个浏览槽位；身份进入与业务操作仍追加。
    if(latestView&&this.run("UPDATE activity_events SET actor_id=?,identity_source=?,issuer=?,subject=?,display_name=?,kind=?,action=?,route=?,project_id=?,project_title=?,created_at=?,account_name=?,audit_id=? WHERE actor_id IS ? AND kind='view' AND audit_id IS NULL AND latest_view=1",...values,user?.id||null).changes)return;
    this.run('INSERT INTO activity_events(actor_id,identity_source,issuer,subject,display_name,kind,action,route,project_id,project_title,created_at,account_name,audit_id,latest_view) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',...values,latestView?1:0);
  }
  audit(actor, action, project, detail = '') {
    const createdAt=now(),row=this.run('INSERT INTO audit(actor_id,action,project_id,detail,created_at) VALUES(?,?,?,?,?)', actor?.id || null, action, project || null, detail, createdAt);
    this.recordActivity(actor,{kind:['工作台身份进入','登录'].includes(action)?'access':'operation',action:action==='承接项目'?'发起承接':action,project,auditId:Number(row.lastInsertRowid),createdAt});
  }
  notify(userId, projectId, title, body = '') { this.run('INSERT INTO notifications VALUES(?,?,?,?,?,?,?)', id(), userId, projectId, title, body, null, now()); }
  close() { this.db.close(); }
}
