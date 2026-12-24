import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { account_space } from './account_space.mjs';
import { t } from './i18n.mjs';

const location = home => join(home, 'reading', 'reading.sqlite3');
const notes = home => join(account_space(home).workspace, 'reading', 'notes');
const note = (home, id) => join(notes(home), 'R' + id + '.md');
const urls = /https?:\/\/[^\s<>"'，。！？、）】]+/giu;
const sensitive_url = /(?:xsec_token|access_token|xsec_source|cookie|signature)=/i;
const clean = value => String(value ?? '').replace(urls, '').replace(/(?:xsec_token|access_token)=[^\s&]+/gi, '').trim();
const clean_note = value => String(value ?? '')
  .replace(urls, link => (sensitive_url.test(link) || /^https?:\/\/(?:www\.)?xhslink\.com\//i.test(link) ? '' : link))
  .replace(/(?:xsec_token|access_token)=[^\s&]+/gi, '')
  .replace(/[ \t]+$/gm, '')
  .trim();
const invalid = () => new Error(t('阅读条目或版本无效，请重新查询。'));

function database(home, fn, create = false) {
  if (create) mkdirSync(join(home, 'reading'), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(location(home), { timeout: 3000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    if (create) db.exec(`CREATE TABLE IF NOT EXISTS reading_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, post_id TEXT NOT NULL, url TEXT NOT NULL,
      title TEXT DEFAULT '', summary TEXT DEFAULT '', status TEXT DEFAULT 'pending', sources TEXT NOT NULL,
      version INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, next_retry_at INTEGER DEFAULT 0,
      reported_at INTEGER, review_due_at INTEGER, created_at INTEGER NOT NULL, done_at INTEGER,
      UNIQUE(platform,post_id))`);
    const result = fn(db);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

export function reading_count(home) {
  if (!home || !existsSync(location(home))) return 0;
  try { return database(home, db => db.prepare('SELECT count(*) n FROM reading_items').get().n); }
  catch { return 0; } // An inaccessible optional library must not prevent room delivery.
}

function identity(url) {
  const { hostname, pathname, search } = new URL(url);
  const host = hostname.replace(/^www\./, '');
  if (host === 'xiaohongshu.com') {
    const id = pathname.match(/^\/(?:explore|discovery\/item|user\/profile\/[^/]+)\/([\w-]+)/)?.[1];
    if (id) return ['xhs', id];
  }
  const tweet = pathname.match(/\/status\/(\d+)/);
  if (tweet && ['x.com', 'twitter.com'].includes(host)) return ['x', tweet[1]];
  return [host, pathname + search];
}

function combine(previous, extra) {
  const entries = new Map();
  for (const item of [...previous, ...extra]) entries.set(item.key, item);
  return JSON.stringify([...entries.values()]);
}

export function receive_reading(home, item, now = Date.now()) {
  if (item.quoted?.length || item.files?.length) return null;
  const text = item.text || '';
  const links = [...new Set(text.match(urls) || [])].filter(link => URL.canParse(link));
  if (!links.length && item.reading_card) return t('没拿到帖子链接，请补发链接。');
  if (!links.length && (!text.trim() || text.length > 120 || !existsSync(location(home)))) return null;
  const chat = JSON.stringify([item.account_id, item.chat_id]);
  const key = JSON.stringify([chat, item.message_id ?? randomUUID()]);
  const at = item.sent_at > 0 ? item.sent_at : now;
  const message = { chat, key, at, text: clean(text), share: !!links.length };
  return database(home, db => {
    const rows = db.prepare(`SELECT r.id, s.value FROM reading_items r, json_each(r.sources) s
      WHERE json_extract(s.value,'$.chat')=? AND (json_extract(s.value,'$.key')=? OR
      (json_extract(s.value,'$.share')=1 AND json_extract(s.value,'$.at') BETWEEN ? AND ?))`)
      .all(chat, key, at - 15000, at);
    if (rows.some(row => JSON.parse(row.value).key === key)) return '';
    if (!links.length) {
      if (!rows.length) return null;
      if (new Set(rows.map(row => row.id)).size !== 1) return t('刚才收到了多篇，请带上帖子链接再发一次附言。');
      db.prepare(`UPDATE reading_items SET sources=json_insert(sources,'$[#]',json(?)), version=version+1,
        attempts=0,next_retry_at=0,status='pending' WHERE id=?`).run(JSON.stringify(message), rows[0].id);
    }
    for (const link of links) {
      const [platform, post] = identity(link);
      const row = db.prepare('SELECT * FROM reading_items WHERE platform=? AND post_id=?').get(platform, post);
      if (!row) db.prepare('INSERT INTO reading_items(platform,post_id,url,sources,created_at) VALUES(?,?,?,?,?)')
        .run(platform, post, link, JSON.stringify([message]), now);
      else {
        const sources = JSON.parse(row.sources);
        const reset = row.status === 'failed' || (message.text && !sources.some(s => s.text === message.text));
        db.prepare(`UPDATE reading_items SET sources=?,url=?` + (reset ?
          ",version=version+1,status='pending',attempts=0,next_retry_at=0" : '') + ' WHERE id=?')
          .run(combine(sources, [message]), link, row.id);
      }
    }
    return '';
  }, true);
}

function present(home, row, full = false) {
  const { id, title, summary, status, version, attempts, next_retry_at, review_due_at } = row;
  const comments = JSON.parse(row.sources).map(s => s.text).filter(Boolean);
  return { id: 'R' + id, title, summary, status, version, attempts, next_retry_at, review_due_at, comments,
    ...(full && existsSync(note(home,id)) ? { markdown: clean_note(readFileSync(note(home,id),'utf8')) } : {}) };
}

export function reading_allowed(access) {
  return !!access?.reading_enabled && !access.external && access.transport !== 'external' && !access.group &&
    access.window !== 'group' && !access.moss_window && !access.moss_source_window && !access.restricted_group_report &&
    !access.service_room && !access.conservative && access.protection !== 'conservative' && access.protection?.level !== 'conservative';
}

const due = "status='pending' AND next_retry_at<=?";
export function reading_batch(home, now = new Date()) {
  if (!existsSync(location(home))) return null;
  const midnight = new Date(now).setHours(0,0,0,0);
  return database(home, db => {
    if (db.prepare('SELECT 1 FROM reading_items WHERE reported_at>=?').get(midnight)) return null;
    const pending = db.prepare('SELECT id FROM reading_items WHERE ' + due + ' ORDER BY id').all(+now);
    const fresh = db.prepare("SELECT id FROM reading_items WHERE status!='pending' AND done_at IS NOT NULL AND (reported_at IS NULL OR reported_at<done_at) ORDER BY done_at").all();
    let review = [];
    if (now.getDay() === 0) {
      review = db.prepare(`SELECT id FROM reading_items WHERE status IN ('done','partial') AND reported_at>=done_at
        AND ((review_due_at>0 AND review_due_at<=?) OR (review_due_at IS NULL AND done_at<?))
        ORDER BY review_due_at IS NULL, review_due_at,done_at LIMIT 2`).all(+now, +now - 3*86400000);
    }
    if (!pending.length && !fresh.length && !review.length) return null;
    const ids = list => list.map(r => 'R'+r.id);
    return { pending: ids(pending), fresh: ids(fresh), review: ids(review) };
  });
}

export function reading_cli(home, args, access, now = Date.now()) {
  const [op, target, param, payload] = args;
  if (!reading_allowed(access) || (!['view','search'].includes(op) && !access.steward &&
      !(access.window === 'private' && ['review','dismiss','retry'].includes(op)))) throw new Error(t('此窗口执行无权使用该命令。'));
  if (op === 'fetch') return fetch_topic(home,target,param);
  if (op === 'batch') return reading_batch(home, new Date(now));
  if (!existsSync(location(home))) return [];
  return database(home, db => {
    const get = id => db.prepare('SELECT * FROM reading_items WHERE id=?').get(id);
    if (op === 'search') {
      const words = args.slice(1).join(' ').trim().toLowerCase().split(/\s+/);
      if (!words[0]) throw invalid();
      const hits = [];
      for (const r of db.prepare('SELECT * FROM reading_items ORDER BY id DESC').iterate()) {
        const { markdown, ...item } = present(home, r, true);
        const text = [item.id,item.title,item.summary,...item.comments,markdown].join(' ').toLowerCase();
        if (words.every(w => text.includes(w))) hits.push(item);
        if (hits.length === 10) break;
      }
      return hits;
    }
    if (op === 'pending') return db.prepare('SELECT * FROM reading_items WHERE '+due+' ORDER BY id').all(now).map(r => present(home,r));
    const number = value => {
      if (!/^R?[1-9]\d*$/i.test(value)) throw invalid();
      return Number(value.replace(/^R/i,''));
    };
    if (op === 'reported') {
      for (const value of args.slice(1)) {
        const id = number(value);
        if (!get(id)) throw invalid();
        db.prepare(`UPDATE reading_items SET review_due_at=CASE WHEN reported_at>=done_at THEN 0 ELSE review_due_at END,
          reported_at=? WHERE id=? AND status!='pending'`).run(now,id);
      }
      return { ok: true };
    }
    let id = number(target);
    const row = get(id);
    if (!row) throw invalid();
    if (op === 'view') return present(home,row,true);
    if (op === 'claim') {
      if (row.status !== 'pending' || row.next_retry_at > now) throw invalid();
      if (row.attempts >= 3) {
        db.prepare("UPDATE reading_items SET status='failed',done_at=?,version=version+1 WHERE id=?").run(now,id);
      } else db.prepare('UPDATE reading_items SET version=version+1,attempts=attempts+1,next_retry_at=? WHERE id=?').run(now+1800000,id);
    } else if (op === 'retry') {
      db.prepare("UPDATE reading_items SET version=version+1,status='pending',attempts=0,next_retry_at=0 WHERE id=?").run(id);
    } else if (op === 'review' || op === 'dismiss') {
      const date = op === 'dismiss' ? 0 : param ? Date.parse(/^\d{4}-\d\d-\d\d$/.test(param) ? param+'T00:00:00' : param) : now;
      if (!Number.isFinite(date)) throw invalid();
      db.prepare('UPDATE reading_items SET review_due_at=? WHERE id=?').run(date,id);
    } else if (op === 'save') {
      if (row.version !== Number(param) || row.next_retry_at <= now || !row.attempts || row.status !== 'pending') throw invalid();
      let result;
      try { result = JSON.parse(payload); } catch { throw invalid(); }
      const retry = result.status === 'timeout' && row.attempts < 3;
      const status = retry ? 'pending' : ['login','timeout'].includes(result.status) ? 'failed' : result.status;
      if (!['done','failed','partial','pending'].includes(status) || (!retry && status === 'pending')) throw invalid();
      if (['done','partial'].includes(status)) {
        const body = clean_note(result.markdown);
        if (!body || !clean(result.summary)) throw invalid();
        if (/^(?:www\.)?xhslink\.com$/.test(row.platform) && /^[a-f0-9]{24}$/i.test(result.post_id)) {
          const existing = db.prepare("SELECT * FROM reading_items WHERE platform='xhs' AND post_id=?").get(result.post_id);
          if (existing) {
            db.prepare('DELETE FROM reading_items WHERE id=?').run(id);
            id = existing.id;
            // The short-link task never claimed the canonical row. Preserve a newer note or active claim.
            db.prepare('UPDATE reading_items SET sources=? WHERE id=?')
              .run(combine(JSON.parse(existing.sources), JSON.parse(row.sources)), id);
            if (existing.version || existing.done_at) {
              if (JSON.parse(row.sources).some(source => source.text)) {
                db.prepare("UPDATE reading_items SET version=version+1,status='pending',attempts=0,next_retry_at=0 WHERE id=?").run(id);
              }
              return present(home,get(id));
            }
          } else db.prepare("UPDATE reading_items SET platform='xhs',post_id=? WHERE id=?").run(result.post_id,id);
        }
        mkdirSync(notes(home), { recursive: true });
        const path = note(home,id), tmp = path + '.' + randomUUID();
        try {
          writeFileSync(tmp, body, { flag:'wx', mode:0o600 });
          renameSync(tmp,path);
        } finally { rmSync(tmp,{force:true}); }
      }
      db.prepare(`UPDATE reading_items SET version=version+1,status=?,next_retry_at=?,done_at=?,
        title=coalesce(nullif(?,''),title),summary=coalesce(nullif(?,''),summary) WHERE id=?`)
        .run(status,retry ? now+60000*2**(row.attempts-1) : 0,retry ? null : now,
          clean(result.title),clean(result.summary).slice(0,120),id);
    } else throw invalid();
    return present(home,get(id));
  });
}

// Only the local reader sees the signed URL. Never relay script diagnostics or raw metadata.
function fetch_topic(home, target, version) {
  if (!/^R\d+$/.test(target)) throw invalid();
  const row = database(home, db => db.prepare("SELECT * FROM reading_items WHERE id=? AND version=? AND status='pending' AND attempts>0")
    .get(Number(target.slice(1)), Number(version)));
  if (!row) throw invalid();
  const site = new URL(row.url);
  const host = site.hostname.replace(/^www\./,'');
  const script = new Map([['xiaohongshu.com','xhs'],['xhslink.com','xhs'],['x.com','x'],['twitter.com','x'],
    ['linux.do','linuxdo'],['v2ex.com','v2ex']]).get(host);
  if (!script || site.username || site.password || site.port) return { status:'failed' };
  const ref = ['linuxdo','v2ex'].includes(script) ? site.pathname.match(/\/(\d+)\/?$/)?.[1] : row.url;
  if (!ref) return { status:'failed' };
  const path = fileURLToPath(new URL('../bundled/skills/forum-browsing/scripts/'+script+'.py', import.meta.url));
  const windows = process.platform === 'win32';
  const venv = join(homedir(), '.forum-browsing', 'venv', windows ? 'Scripts/python.exe' : 'bin/python');
  const python = existsSync(venv) ? venv : windows ? 'python' : 'python3';
  return new Promise(resolve => execFile(python, [path, 'topic', ref],
    { timeout:120000, windowsHide:true, maxBuffer:4*1024*1024 },
    (error, out, err) => resolve(topic_result(error, out, err))));
}

export function topic_result(error, out, err) {
  let parsed;
  try {
    parsed = JSON.parse(out, (key,value) => /url|token|cookie|author_ref/i.test(key) ? undefined :
      typeof value === 'string' ? clean(value) : value);
  } catch { /* Some scripts only write a diagnostic to stderr. */ }
  if (!error && parsed && typeof parsed === 'object' && parsed.ok !== false) return parsed;
  const diagnostic = out + '\n' + err;
  if (/登录|login|凭据|NoAccount/i.test(diagnostic)) return { status: 'login' };
  if (parsed?.ok === false || /验证|captcha|风控|冷却|cooldown|ModuleNotFoundError/i.test(diagnostic)) return { status: 'failed' };
  return { status: error?.killed || error?.code === 'ETIMEDOUT' || /超时|timed?\s*out/i.test(diagnostic) ? 'timeout' : 'failed' };
}

