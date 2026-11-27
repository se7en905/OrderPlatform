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
      CREATE TABLE IF NOT EXISTS identities (issuer TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(issuer,subject), UNIQUE(user_id));
      CREATE TABLE IF NOT EXISTS sso_replays (jti TEXT PRIMARY KEY, expires_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sso_sessions (hash TEXT PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE, issuer TEXT NOT NULL, subject TEXT NOT NULL, entry_id TEXT NOT NULL, host_session TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, name TEXT NOT NULL, endpoint TEXT NOT NULL, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL, tools_json TEXT NOT NULL DEFAULT '[]', last_sync TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_observations (source_id TEXT NOT NULL REFERENCES sources(id), kind TEXT NOT NULL, outcome TEXT NOT NULL, detail_json TEXT NOT NULL, checked_at TEXT NOT NULL, PRIMARY KEY(source_id,kind));
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL DEFAULT '主题组图', status TEXT NOT NULL DEFAULT 'OPEN', source_id TEXT REFERENCES sources(id), external_id TEXT, assignee_id TEXT REFERENCES users(id), run_id TEXT, progress INTEGER NOT NULL DEFAULT 0, lease_until TEXT, lease_hours INTEGER NOT NULL DEFAULT 24, required_theme INTEGER NOT NULL DEFAULT 1, required_listing INTEGER NOT NULL DEFAULT 1, min_width INTEGER NOT NULL DEFAULT 1, min_height INTEGER NOT NULL DEFAULT 1, resource_path TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(source_id,external_id));
      CREATE TABLE IF NOT EXISTS project_requirements (project_id TEXT PRIMARY KEY REFERENCES projects(id), content_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL REFERENCES users(id), status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT);
      CREATE TABLE IF NOT EXISTS favorites (user_id TEXT NOT NULL REFERENCES users(id), project_id TEXT NOT NULL REFERENCES projects(id), PRIMARY KEY(user_id,project_id));
      CREATE TABLE IF NOT EXISTS drafts (project_id TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL REFERENCES users(id), run_id TEXT NOT NULL, content_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(project_id,user_id,run_id));
      CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, storage TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(project_id,user_id,sha256));
      CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL REFERENCES users(id), run_id TEXT NOT NULL, version INTEGER NOT NULL, request_key TEXT NOT NULL, manifest_hash TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(project_id,request_key), UNIQUE(project_id,version));
      CREATE TABLE IF NOT EXISTS submission_assets (submission_id TEXT NOT NULL REFERENCES submissions(id), asset_id TEXT NOT NULL REFERENCES assets(id), category TEXT NOT NULL CHECK(category IN ('theme','listing')), position INTEGER NOT NULL, remote_url TEXT, PRIMARY KEY(submission_id,asset_id));
      CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), submission_id TEXT REFERENCES submissions(id), author_id TEXT REFERENCES users(id), decision TEXT NOT NULL, message TEXT NOT NULL, ratings_json TEXT NOT NULL, external_key TEXT UNIQUE, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), project_id TEXT REFERENCES projects(id), title TEXT NOT NULL, body TEXT NOT NULL, read_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT REFERENCES users(id), action TEXT NOT NULL, project_id TEXT, detail TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS activity_events (id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT REFERENCES users(id), identity_source TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL, display_name TEXT NOT NULL, kind TEXT NOT NULL, action TEXT NOT NULL, route TEXT NOT NULL, project_id TEXT, project_title TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS activity_actor ON activity_events(actor_id,id);
      CREATE INDEX IF NOT EXISTS activity_time ON activity_events(created_at,id);
      CREATE INDEX IF NOT EXISTS activity_identity_kind ON activity_events(identity_source,kind,id);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, submission_id TEXT UNIQUE NOT NULL REFERENCES submissions(id), status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS project_assignee ON projects(assignee_id,status);
      CREATE INDEX IF NOT EXISTS notification_user ON notifications(user_id,created_at);
      CREATE INDEX IF NOT EXISTS asset_project ON assets(project_id);
      PRAGMA user_version=1;`);
    // 兼容已有数据库；不删历史记录或按姓名重新映射账号。
    if(!this.all('PRAGMA table_info(identities)').some(c=>c.name==='account_name'))this.db.exec("ALTER TABLE identities ADD COLUMN account_name TEXT NOT NULL DEFAULT ''");
    if(!this.all('PRAGMA table_info(activity_events)').some(c=>c.name==='account_name'))this.db.exec("ALTER TABLE activity_events ADD COLUMN account_name TEXT NOT NULL DEFAULT ''");
    this.run('DELETE FROM sessions WHERE expires_at <= ?', now());
    this.run('DELETE FROM sso_replays WHERE expires_at <= ?', now());
    this.run("UPDATE jobs SET status='UNCERTAIN',error='服务曾在提交期间中断，请先核对合作方是否收到结果，不要重复回传。',updated_at=? WHERE status='RUNNING'", now());
    this.run("UPDATE projects SET status='NEEDS_ATTENTION',updated_at=? WHERE status='CLAIM_PENDING'", now());
    this.run("UPDATE projects SET status='NEEDS_ATTENTION',updated_at=? WHERE id IN (SELECT s.project_id FROM jobs j JOIN submissions s ON s.id=j.submission_id WHERE j.status='UNCERTAIN')", now());
  }
  get(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  atomic(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const result = fn(); this.db.exec('COMMIT'); return result; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  recordActivity(actor,{kind,action,route='',project=null}) {
    // 身份与名称从服务端已建立的映射取快照，绝不接受页面自报账号或时间。
    const user=actor?.id?this.get('SELECT u.id,u.username,u.name,i.issuer,i.subject,i.account_name FROM users u LEFT JOIN identities i ON i.user_id=u.id WHERE u.id=?',actor.id):null;
    const target=project?this.get('SELECT title FROM projects WHERE id=?',project):null;
    this.run('INSERT INTO activity_events(actor_id,identity_source,issuer,subject,display_name,kind,action,route,project_id,project_title,created_at,account_name) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',user?.id||null,user?.subject?'workbench':user?'local':'system',user?.issuer||'',user?.subject||user?.username||'',user?.name||'系统',kind,action,route,project||null,target?.title||'',now(),user?.subject?user.account_name:user?.username||'');
  }
  audit(actor, action, project, detail = '') {
    this.run('INSERT INTO audit(actor_id,action,project_id,detail,created_at) VALUES(?,?,?,?,?)', actor?.id || null, action, project || null, detail, now());
    this.recordActivity(actor,{kind:['工作台身份进入','登录'].includes(action)?'access':'operation',action:action==='承接项目'?'发起承接':action,project});
  }
  notify(userId, projectId, title, body = '') { this.run('INSERT INTO notifications VALUES(?,?,?,?,?,?,?)', id(), userId, projectId, title, body, null, now()); }
  close() { this.db.close(); }
}
