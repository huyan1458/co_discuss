import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runner_pid_alive } from './discussion_runner.mjs';
import { account_space } from './account_space.mjs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { legacy_strategy_memory } from './strategy_versions.mjs';
import { t } from './i18n.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const id = () => 'm' + randomBytes(7).toString('hex');
const limit = 1024;
const groups = ['preferences','rules','focus','todos','paused'];
const tier = group => groups.indexOf(group) >= 2 ? 'short' : 'long';
function fail(status = 400) {
  const message = status === 409 ? t('记忆已变化，请重新读取。') : status === 403 ? t('只能访问当前 MOSS 窗口的记忆。') : t('请先读取记忆，再带有效版本和参数提交。');
  throw Object.assign(new Error(message), { http_status: status, details: {}, code: status === 409 ? 'memory_conflict' : status === 403 ? 'owner_required' : 'invalid_memory' });
}
function day(days = 0) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
}
function entry({ text, expires_at, source }, key = id()) {
  if (typeof text !== 'string' || !text.length || !/^m[a-z0-9]+$/.test(key)) fail();
  if (expires_at != null && (!/^\d{4}-\d\d-\d\d$/.test(expires_at) || !Number.isFinite(Date.parse(expires_at)) ||
      new Date(expires_at).toISOString().slice(0,10) !== expires_at)) fail();
  if (source && (typeof source.room_id !== 'string' || !Number.isSafeInteger(source.message_id) || source.message_id < 1)) fail();
  return { id: key, text, ...(expires_at ? { expires_at } : {}), ...(source ? { source: { room_id: source.room_id, message_id: source.message_id } } : {}) };
}
export function memory_line(row) {
  // Quote ambiguous single lines too, so literal quotes, escapes and date suffixes round-trip.
  const encoded = /[\r\n]|^"|〔至 [^〕]*〕\s*$/.test(row.text) ? JSON.stringify(row.text) : row.text;
  return encoded + (row.expires_at ? '〔至 ' + row.expires_at + '〕' : '');
}
function from_line(line, key, source) {
  const match = line.match(/〔至 (\d{4}-\d\d-\d\d)〕\s*$/);
  let text = match ? line.slice(0,match.index) : line;
  // Legacy imports are raw lines. Decode only the canonical projection produced for a card.
  if (source && text.startsWith('"')) {
    let decoded;
    try { decoded = JSON.parse(text); } catch { /* Ordinary text beginning with a quote. */ }
    if (typeof decoded === 'string' && memory_line({text:decoded}) === text) text = decoded;
  }
  return entry({ text, expires_at: match?.[1], source }, key);
}
function migrate(home, host, cwd, backup) {
  const legacy = host ? [join(home,'launch-settings.json'),join(home,'strategies','strategies.json'),join(home,'strategies.json')].find(p => {
    if (!existsSync(p)) return false;
    if (!lstatSync(p).isFile()) fail(403);
    const data = JSON.parse(readFileSync(p,'utf8'));
    const state = data.host_experience ?? data;
    return state.documents?.memory !== undefined || state.workspace?.memory !== undefined || state.document_proposals?.length;
  })
    : cwd && join(cwd,'MEMORY.md');
  if (!legacy || !existsSync(legacy)) {
    const memory = host && legacy_strategy_memory(home);
    if (!memory) return [];
    if (!existsSync(backup)) writeFileSync(backup,JSON.stringify({documents:{memory}}),{flag:'wx',mode:0o600});
    return memory.split(/\r?\n/).filter(line => line.trim()).map(line => from_line(line));
  }
  const stat = lstatSync(legacy);
  if (!stat.isFile() || stat.nlink !== 1) fail(403);
  const raw = readFileSync(legacy);
  if (!host && !existsSync(backup)) writeFileSync(backup,raw,{flag:'wx',mode:0o600});
  const body = raw.toString('utf8').replace(/^\uFEFF/,'');
  if (!host) return (raw.length <= limit ? [body] : body.split(/(?=^## )/m)).filter(Boolean).map(text => entry({text}));
  const data = JSON.parse(body);
  const state = data.host_experience ?? data;
  const memory = state.documents?.memory ?? '';
  if ((memory || state.workspace?.memory || state.document_proposals?.length) && !existsSync(backup))
    writeFileSync(backup,JSON.stringify(state),{flag:'wx',mode:0o600});
  return memory.split(/\r?\n/).filter(line => line.trim()).map(line => from_line(line));
}
// Ignore only an entire template. Real words, dates, URLs and continuation lines must survive.
function empty_now_template(text) {
  if (/^[（(]暂无.*[）)]$/u.test(text)) return true;
  const remainder = text.replace(/<[^<>\n@/]+>/gu, '');
  return remainder !== text && /^[ \t:：,，;；()（）、—-]*$/u.test(remainder);
}

// A separate marker is necessary for accounts with an existing moss_main.jsonl.
// Stable import IDs make a retry after rename but before marking idempotent.
function import_now(home, dir, rows) {
  const marker = join(dir,'NOW.imported');
  if (existsSync(marker)) return;
  const path = join(account_space(home).workspace,'steward','NOW.md');
  const backup = join(dir,'NOW.md.legacy');
  const file = existsSync(backup) ? backup : path;
  const info = lstatSync(file,{throwIfNoEntry:false});
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1) fail(403);
  const raw = readFileSync(file);
  if (file !== backup) {
    const tmp = backup+'.'+id();
    writeFileSync(tmp,raw,{flag:'wx',mode:0o600});
    renameSync(tmp,backup);
  }
  const sections = new Map([['正在抓的事','focus'],['随手记与杂事','todos'],['先放下的事','paused'],['参谋规矩','rules']]);
  const known = new Set(rows.map(row => row.id));
  let group, buffer = [], index = 0;
  function flush() {
    const text = buffer.join('\n').trim();
    buffer = [];
    if (!group || !text || empty_now_template(text)) return;
    const key = 'm'+digest(JSON.stringify([group,index++,text])).slice(0,20);
    if (!known.has(key)) rows.push({...entry({text},key),group});
  }
  for (const line of raw.toString('utf8').replace(/^\uFEFF/,'').split(/\r?\n/)) {
    const heading = /^##\s+(.+)$/.exec(line);
    if (heading) { flush(); group = sections.get(heading[1].trim()); continue; }
    if (!group) continue;
    if (/^[-*+](?:\s|$)/.test(line)) {
      flush();
      buffer.push(line.replace(/^[-*+]\s*(?:\[ \]\s*)?/,''));
    } else buffer.push(line);
  }
  flush();
  return marker;
}

function snapshot(rows, revision, migrated, input, main) {
  const limit = main ? 4096 : 1024;
  const all = main ? rows.map(row => {
    const group = row.group ?? 'preferences';
    return {...row,group,tier:tier(group)};
  }) : rows;
  const ordered = main ? [...all].sort((a,b) => groups.indexOf(a.group)-groups.indexOf(b.group)) : all;
  const expired_ids = [], active = [], today = day();
  let bytes = 0;
  for (const row of ordered) {
    if (row.expires_at && row.expires_at < today) { expired_ids.push(row.id); continue; }
    const part = '[memory:' + row.id + '] ' + row.text;
    const size = Buffer.byteLength(part);
    bytes += size + (bytes ? 1 : 0);
    active.push({row,part,size});
  }
  const resident_ids = [], on_demand_ids = [], parts = [];
  const counts = new Map(groups.map(group => [group,0]));
  const directory = () => t('按需读取 {counts}，用 codiscuss memory view 查看全部。', {
    counts: groups.filter(group => counts.get(group)).map(group => group + ' × ' + counts.get(group)).join(', '),
  });
  // Reserve room for the largest possible directory before packing whole entries.
  const overflow = main && bytes > limit;
  if (overflow) for (const {row} of active) counts.set(row.group,counts.get(row.group)+1);
  let used = overflow ? Buffer.byteLength(directory())+1 : 0;
  for (const {row,part,size} of active) {
    const added = size + (parts.length ? 1 : 0);
    if (used + added > limit) { on_demand_ids.push(row.id); continue; }
    used += added;
    parts.push(part);
    resident_ids.push(row.id);
    if (overflow) counts.set(row.group,counts.get(row.group)-1);
  }
  if (overflow) parts.push(directory());
  const resident_text = parts.join('\n');
  const items = all.filter(row => (!input.query || row.text.includes(input.query)) &&
    (!input.group || row.group === input.group) && (!input.tier || row.tier === input.tier));
  return { text: items.map(row => row.text).join('\n'), items, revision, expected_hash: revision,
    resident_ids, on_demand_ids, expired_ids, resident_bytes:Buffer.byteLength(resident_text), bytes, limit, resident_text, migrated };
}

function stale_lock(path) {
  const stat = lstatSync(path,{throwIfNoEntry:false});
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1) fail(403);
  let pid;
  try { pid = Number(readFileSync(path,'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  // A process may die between exclusive creation and writing its PID.
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    const current = lstatSync(path,{throwIfNoEntry:false});
    return current?.ino === stat.ino && Date.now() - current.mtimeMs > 30000;
  }
  return !runner_pid_alive(pid);
}

function recover_lock(dir, path) {
  if (!stale_lock(path)) return false;
  // Serialize only recovery. Without a second check under an OS lock, a competing
  // reaper could unlink a new writer's lock. No tables or memory content are stored.
  const guard = new DatabaseSync(join(dir,'.recovery.sqlite3'));
  try {
    guard.exec('PRAGMA busy_timeout=2000; BEGIN EXCLUSIVE');
    if (!stale_lock(path)) return false;
    unlinkSync(path);
    return true;
  } finally { guard.close(); }
}

// Scope and migration directory come only from the registered window, never from a task payload.
export function memory_store(home, scope, input = {}, cwd, update, short_only = false) {
  const host = scope === 'host', main = scope === 'main';
  if (input.group !== undefined && (!main || !groups.includes(input.group))) fail();
  if (input.tier !== undefined && (!main || !['short','long'].includes(input.tier))) fail();
  const name = host ? scope : ['main','private'].includes(scope) ? 'moss_' + scope : 'moss_group-' + digest(scope);
  const dir = join(home,'memories');
  mkdirSync(dir,{recursive:true,mode:0o700});
  if (!lstatSync(dir).isDirectory()) fail(403);
  const path = join(dir,name+'.jsonl'), backup = path+'.legacy', lock = path+'.lock';
  for (let n=0;;n++) {
    try { writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600}); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (recover_lock(dir,lock)) continue;
      if (n >= 200) fail(409);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
    }
  }
  try {
    const info = lstatSync(path,{throwIfNoEntry:false});
    if (info && (!info.isFile() || info.nlink !== 1)) fail(403);
    const fresh = !info;
    const raw = fresh ? '' : readFileSync(path,'utf8');
    let rows = fresh ? migrate(home,host,cwd,backup) : raw.split('\n').filter(Boolean).map(s => JSON.parse(s));
    const marker = main && import_now(home,dir,rows);
    const action = input.action ?? 'view';
    if (input.expected_hash && input.revision && input.expected_hash !== input.revision) fail();
    if (action !== 'view' || update) {
      const rev = input.expected_hash ?? input.revision;
      if (!rev) fail();
      if (fresh || marker || rev !== digest(raw)) fail(409);
      const index = rows.findIndex(row => row.id === input.id);
      const adding = action === 'add' || action === 'append';
      const current = rows[index]?.group ?? 'preferences';
      const group = input.group ?? (adding ? 'preferences' : current);
      if (short_only && (tier(group) !== 'short' || (!adding && tier(current) !== 'short'))) fail(403);
      if (update) rows = update(rows,from_line);
      else if (adding) {
        const row = entry({ ...input, expires_at: input.expires_at === undefined && host ? day(30) : input.expires_at });
        if (main) row.group = group;
        rows.push(row);
      }
      else if (index < 0) fail();
      else if (action === 'delete') rows.splice(index,1);
      else if (action === 'edit' || action === 'replace' || action === 'renew') {
        const row = rows[index];
        const expires_at = action === 'renew' ? input.expires_at ?? day(30) : input.expires_at === undefined ? row.expires_at : input.expires_at;
        rows[index] = entry({ ...row, text: action === 'renew' ? row.text : input.text, expires_at },row.id);
        if (main) rows[index].group = group;
      } else fail();
    }
    let body = raw;
    if (fresh || marker || action !== 'view' || update) {
      body = rows.map(row => JSON.stringify(row)+'\n').join('');
      const tmp = path+'.'+id();
      try {
        writeFileSync(tmp,body,{flag:'wx',mode:0o600});
        renameSync(tmp,path);
      } finally { if (existsSync(tmp)) unlinkSync(tmp); }
    }
    if (marker) writeFileSync(marker,'1',{flag:'wx',mode:0o600});
    const now_migrated = main && existsSync(join(dir,'NOW.imported'));
    const result = snapshot(rows,digest(body),existsSync(backup) || now_migrated,action === 'view' ? input : {},main);
    if (main) result.now_migrated = now_migrated;
    return result;
  } finally { unlinkSync(lock); }
}
