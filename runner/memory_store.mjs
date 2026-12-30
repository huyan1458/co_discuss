import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runner_pid_alive } from './discussion_runner.mjs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { legacy_strategy_memory } from './strategy_versions.mjs';
import { t } from './i18n.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const id = () => 'm' + randomBytes(7).toString('hex');
const limit = 1024;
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
function snapshot(rows, revision, migrated, query) {
  const resident_ids = [], on_demand_ids = [], expired_ids = [], parts = [];
  let resident_bytes = 0, bytes = 0;
  const today = day();
  for (const row of rows) {
    if (row.expires_at && row.expires_at < today) { expired_ids.push(row.id); continue; }
    const part = '[memory:' + row.id + '] ' + row.text;
    const size = Buffer.byteLength(part);
    bytes += size + (bytes ? 1 : 0);
    if (resident_bytes + size + (parts.length ? 1 : 0) > limit) { on_demand_ids.push(row.id); continue; }
    resident_bytes += size + (parts.length ? 1 : 0);
    parts.push(part);
    resident_ids.push(row.id);
  }
  const items = rows.filter(row => !query || row.text.includes(query));
  return { text: items.map(row => row.text).join('\n'), items, revision, expected_hash: revision,
    resident_ids, on_demand_ids, expired_ids, resident_bytes, bytes, limit, resident_text: parts.join('\n'), migrated };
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
export function memory_store(home, scope, input = {}, cwd, update) {
  const host = scope === 'host';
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
    const action = input.action ?? 'view';
    if (input.expected_hash && input.revision && input.expected_hash !== input.revision) fail();
    if (action !== 'view' || update) {
      const rev = input.expected_hash ?? input.revision;
      if (!rev) fail();
      if (fresh || rev !== digest(raw)) fail(409);
      const index = rows.findIndex(row => row.id === input.id);
      if (update) rows = update(rows,from_line);
      else if (action === 'append' || action === 'add')
        rows.push(entry({ ...input, expires_at: input.expires_at === undefined && host ? day(30) : input.expires_at }));
      else if (index < 0) fail();
      else if (action === 'delete') rows.splice(index,1);
      else if (action === 'edit' || action === 'replace' || action === 'renew') {
        const row = rows[index];
        const expires_at = action === 'renew' ? input.expires_at ?? day(30) : input.expires_at === undefined ? row.expires_at : input.expires_at;
        rows[index] = entry({ ...row, text: action === 'renew' ? row.text : input.text, expires_at },row.id);
      } else fail();
    }
    let body = raw;
    if (fresh || action !== 'view' || update) {
      body = rows.map(row => JSON.stringify(row)+'\n').join('');
      const tmp = path+'.'+id();
      try {
        writeFileSync(tmp,body,{flag:'wx',mode:0o600});
        renameSync(tmp,path);
      } finally { if (existsSync(tmp)) unlinkSync(tmp); }
    }
    return snapshot(rows,digest(body),existsSync(backup),input.query);
  } finally { unlinkSync(lock); }
}
