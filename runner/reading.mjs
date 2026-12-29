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

export function receive_reading_with_log(home, item, now = Date.now()) {
  if (item.quoted?.length || item.files?.length) return { receipt: null, events: [] };
  const text = item.text || '';
  const links = [...new Set(text.match(urls) || [])].filter(link => URL.canParse(link));
  const msg_id = String(item.message_id ?? randomUUID());
  if (!links.length && item.reading_card) {
    const receipt = t('没拿到帖子链接，请补发链接。');
    return { receipt, events: [{ key: `reading-err-${msg_id}`, text: t('未能收入待读：没拿到帖子链接，已提示补发。') }] };
  }
  if (!links.length && (!text.trim() || text.length > 120 || !existsSync(location(home)))) return { receipt: null, events: [] };
  const chat = JSON.stringify([item.account_id, item.chat_id]);
  const key = JSON.stringify([chat, msg_id]);
  const at = item.sent_at > 0 ? item.sent_at : now;
  const cleaned = clean(text);
  const message = { chat, key, at, text: cleaned, share: !!links.length };
  return database(home, db => {
    const events = [];
    const rows = db.prepare(`SELECT r.id, s.value FROM reading_items r, json_each(r.sources) s
      WHERE json_extract(s.value,'$.chat')=? AND (json_extract(s.value,'$.key')=? OR
      (json_extract(s.value,'$.share')=1 AND json_extract(s.value,'$.at') BETWEEN ? AND ?))`)
      .all(chat, key, at - 15000, at);
    if (rows.some(row => JSON.parse(row.value).key === key)) return { receipt: '', events };
    if (!links.length) {
      if (!rows.length) return { receipt: null, events };
      if (new Set(rows.map(row => row.id)).size !== 1) {
        const receipt = t('刚才收到了多篇，请带上帖子链接再发一次附言。');
        events.push({ key: `reading-amb-${msg_id}`, text: t('收到附言但刚才收到多篇，已提示带上帖子链接重发。') });
        return { receipt, events };
      }
      db.prepare(`UPDATE reading_items SET sources=json_insert(sources,'$[#]',json(?)), version=version+1,
        attempts=0,next_retry_at=0,status='pending' WHERE id=?`).run(JSON.stringify(message), rows[0].id);
      events.push({ key: `reading-user-note-${rows[0].id}-${msg_id}`, role: 'user', text: cleaned.slice(0, 200) });
      events.push({ key: `reading-note-${rows[0].id}-${msg_id}`, item_id: 'R' + rows[0].id, text: t('已将留言并入 {id}：“{note}”', { id: 'R' + rows[0].id, note: cleaned.slice(0, 120) }) });
    }
    for (const link of links) {
      const [platform, post] = identity(link);
      const row = db.prepare('SELECT * FROM reading_items WHERE platform=? AND post_id=?').get(platform, post);
      if (!row) {
        const info = db.prepare('INSERT INTO reading_items(platform,post_id,url,sources,created_at) VALUES(?,?,?,?,?)')
          .run(platform, post, link, JSON.stringify([message]), now);
        const id = 'R' + info.lastInsertRowid;
        const label = cleaned ? cleaned.slice(0, 80) : platform;
        events.push({ key: `reading-user-in-${info.lastInsertRowid}-${msg_id}`, role: 'user', text: cleaned ? `${cleaned}` : label });
        events.push({ key: `reading-in-${info.lastInsertRowid}-${msg_id}`, item_id: id, title: label, state: 'pending', text: t('已静默收入待读 {id}：{title}（待后台读帖）', { id, title: label }) });
      } else {
        const sources = JSON.parse(row.sources);
        const reset = row.status === 'failed' || (message.text && !sources.some(s => s.text === message.text));
        db.prepare(`UPDATE reading_items SET sources=?,url=?` + (reset ?
          ",version=version+1,status='pending',attempts=0,next_retry_at=0" : '') + ' WHERE id=?')
          .run(combine(sources, [message]), link, row.id);
        const id = 'R' + row.id;
        events.push({ key: `reading-dup-${row.id}-${msg_id}`, item_id: id, ...(reset ? { state: 'pending' } : {}), text: message.text && reset
          ? t('重复分享已合并到 {id}，并追加留言（已重新排队读帖）', { id })
          : t('重复分享已合并到 {id}（未重复建档）', { id }) });
      }
    }
    return { receipt: '', events };
  }, true);
}

export function receive_reading(home, item, now = Date.now()) {
  return receive_reading_with_log(home, item, now).receipt;
}

export function reading_step_event(action, item) {
  if (!item?.id) return null;
  const suffix = `${Date.now()}-${item.version ?? 0}`;
  const item_id = item.id;
  if (action === 'claim') {
    return { key: `reading-claim-${item_id}-${item.version ?? 0}`, item_id, state: 'running', text: t('开始后台读帖 {id}（第 {n} 次尝试）', { id: item_id, n: item.attempts || 1 }) };
  }
  if (action === 'fetch') {
    if (['failed', 'login', 'timeout'].includes(item.status)) {
      const reason = item.reason || (item.status === 'login' ? t('登录失效或未登录') : item.status === 'timeout' ? t('抓取超时') : t('抓取失败'));
      return { key: `reading-fetch-fail-${item_id}-${suffix}`, item_id, state: 'failed', text: t('{id} 原文抓取失败：{reason}', { id: item_id, reason }) };
    }
    return { key: `reading-fetch-${item_id}-${suffix}`, item_id, state: 'running', text: t('已完成 {id} 原文抓取，准备整理笔记', { id: item_id }) };
  }
  if (action === 'save') {
    const label = item.title ? `《${item.title}》` : item_id;
    const base = { item_id, ...(item.title ? { title: item.title } : {}), ...(item.summary ? { summary: item.summary } : {}) };
    if (item.status === 'done') return { ...base, key: `reading-done-${item_id}-${item.version ?? 0}`, state: 'done', text: t('{id} 读完了：{title} — {summary}（notes/{id}.md）', { id: item_id, title: label, summary: item.summary || '' }) };
    if (item.status === 'partial') return { ...base, key: `reading-part-${item_id}-${item.version ?? 0}`, state: 'partial', text: t('{id} 只读到部分内容：{title} — {summary}（notes/{id}.md）', { id: item_id, title: label, summary: item.summary || '' }) };
    if (item.status === 'pending') return { ...base, key: `reading-retry-${item_id}-${item.version ?? 0}`, state: 'running', text: t('{id} 抓取超时，已排入稍后重试（第 {n} 次）', { id: item_id, n: item.attempts || 1 }) };
    return { ...base, key: `reading-fail-${item_id}-${item.version ?? 0}`, state: 'failed', text: t('{id} 待补料：{reason}', { id: item_id, reason: item.summary || t('抓取失败') }) };
  }
  if (action === 'dismiss') return { key: `reading-dis-${item_id}-${suffix}`, item_id, text: t('已取消 {id} 的回看提醒', { id: item_id }) };
  if (action === 'review') return { key: `reading-rev-${item_id}-${suffix}`, item_id, text: t('已将 {id} 安排进回看提醒', { id: item_id }) };
  return null;
}

export async function post_reading_notice(home, events, { log = () => {} } = {}) {
  const list = (events || []).filter(e => e?.key && e?.text);
  if (!list.length) return;
  try {
    const { read_registry, configuration_snapshot } = await import('./discussion_service.mjs');
    const { validate_config, api } = await import('./discussion_runner.mjs');
    const { dirname } = await import('node:path');
    for (const path of read_registry(home)) {
      let config;
      try { config = validate_config(configuration_snapshot(path).config, dirname(path), { allow_missing_executables: true, allow_missing_cwd: true }); }
      catch { continue; }
      if (!config?.steward_private) continue;
      for (const event of list) {
        try { await api(config, '/reading-notice', event); }
        catch (error) { log(`阅读记录写入失败（${event.key}）：${error.message}`); }
      }
      return;
    }
  } catch (error) { log(`阅读记录未能定位私信窗口：${error.message}`); }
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
  if (/拒绝访问.*(?:内网|保留地址)|(?:内网|保留地址).*主?机/.test(diagnostic))
    return { status: 'failed', reason: t('解析到内网或保留地址，短链已被拦截') };
  if (/验证|captcha|风控|冷却|cooldown/i.test(diagnostic))
    return { status: 'failed', reason: t('触发风控验证或仍在冷却期') };
  if (/ModuleNotFoundError/i.test(diagnostic))
    return { status: 'failed', reason: t('缺少抓取脚本依赖') };
  if (parsed?.ok === false) return { status: 'failed' };
  return { status: error?.killed || error?.code === 'ETIMEDOUT' || /超时|timed?\s*out/i.test(diagnostic) ? 'timeout' : 'failed' };
}

