import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runner_lock_owner_alive } from './discussion_runner.mjs';
import { account_space } from './account_space.mjs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { legacy_strategy_memory } from './strategy_versions.mjs';
import { t } from './i18n.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const id = () => 'm' + randomBytes(7).toString('hex');
const valid_id = value => typeof value === 'string' && /^m[a-z0-9]+$/.test(value);
const limit = 1024;
// Ungrouped legacy main entries were preferences. Preserve their access boundary.
const legacy_pinned = group => ['preferences', 'rules', 'focus'].includes(group ?? 'preferences');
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
    if (!group || !text) return;
    const key = 'm'+digest(JSON.stringify([group,index++,text])).slice(0,20);
    if (!known.has(key)) rows.push({...entry({text},key),pinned:legacy_pinned(group)});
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

// One-time, lossless merge of legacy moss_private.jsonl (or private MEMORY.md) into moss_main.jsonl.
// Merged entries default to pinned: false so they never displace main's pinned items or weaken detail_only.
function ensure_backup(backup, raw) {
  const info = lstatSync(backup,{throwIfNoEntry:false});
  if (info) {
    if (!info.isFile() || info.nlink !== 1) fail(403);
    if (!readFileSync(backup).equals(raw)) {
      throw Object.assign(new Error(t('记忆备份与当前源文件不一致，已保留源文件未执行合并。')), { http_status: 409, code: 'memory_conflict' });
    }
    return;
  }
  const tmp = backup+'.'+id();
  writeFileSync(tmp,raw,{flag:'wx',mode:0o600});
  renameSync(tmp,backup);
}
function merge_private(dir, rows, main_cwd, private_cwd) {
  const marker = join(dir,'moss_private.merged');
  const marker_info = lstatSync(marker,{throwIfNoEntry:false});
  if (marker_info) {
    if (!marker_info.isFile() || marker_info.nlink !== 1) fail(403);
    return;
  }
  const known = new Set(rows.map(row => row.id));
  const path = join(dir,'moss_private.jsonl');
  const info = lstatSync(path,{throwIfNoEntry:false});
  if (info) {
    if (!info.isFile() || info.nlink !== 1) fail(403);
    const raw = readFileSync(path);
    const lines = raw.toString('utf8').replace(/^\uFEFF/,'').split(/\r?\n/).filter(Boolean);
    if (lines.length) {
      ensure_backup(path+'.legacy',raw);
      lines.forEach((line, index) => {
        const parsed = JSON.parse(line);
        const key = valid_id(parsed.id) ? parsed.id : 'm'+digest(JSON.stringify(['private',index,parsed])).slice(0,20);
        const normalized = { ...entry(parsed, key), pinned: false };
        if (valid_kind(parsed.kind)) normalized.kind = parsed.kind;
        if (!known.has(normalized.id)) {
          rows.push(normalized);
          known.add(normalized.id);
        }
      });
      return marker;
    }
  }
  if (!private_cwd || (main_cwd && private_cwd === main_cwd)) return;
  const legacy_md = join(private_cwd,'MEMORY.md');
  const md_info = lstatSync(legacy_md,{throwIfNoEntry:false});
  if (!md_info) return;
  if (!md_info.isFile() || md_info.nlink !== 1) fail(403);
  const md_raw = readFileSync(legacy_md);
  const md_body = md_raw.toString('utf8').replace(/^\uFEFF/,'');
  const chunks = (md_raw.length <= limit ? [md_body] : md_body.split(/(?=^## )/m)).filter(text => text.trim());
  if (!chunks.length) return;
  ensure_backup(join(dir,'moss_private.md.legacy'),md_raw);
  chunks.forEach((text, index) => {
    const key = 'm'+digest(JSON.stringify(['private-md',index,text])).slice(0,20);
    if (!known.has(key)) {
      rows.push({ ...entry({ text }, key), pinned: false });
      known.add(key);
    }
  });
  return marker;
}

const is_expired = (row, today = day()) => Boolean(row?.expires_at && row.expires_at < today);
const is_rule = row => row?.kind === 'rule';
const valid_kind = value => value === 'work' || value === 'rule';
const is_valid_parent = (row, today = day()) => Boolean(row && !is_rule(row) && !is_expired(row, today) && !row.parent_id);
function normalize_parent_links(rows, today = day()) {
  const valid_parents = new Set(rows.filter(row => is_valid_parent(row, today)).map(row => row.id));
  return rows.map(row => {
    if (row.parent_id && (is_rule(row) || row.parent_id === row.id || !valid_parents.has(row.parent_id))) {
      const { parent_id: _, ...rest } = row;
      return rest;
    }
    return row;
  });
}

function snapshot(rows, revision, migrated, input, main) {
  const limit = main ? 4096 : 1024;
  const today = day();
  const view_rows = main ? normalize_parent_links(rows, today) : rows;
  const ordered = main ? [...view_rows].sort((a,b) => Number(b.pinned) - Number(a.pinned)) : view_rows;
  const expired_ids = [], active = [];
  let bytes = 0;
  for (const row of ordered) {
    if (is_expired(row, today)) { expired_ids.push(row.id); continue; }
    const ref = main && row.parent_id ? ' @' + row.parent_id : '';
    const part = '[memory:' + row.id + ref + '] ' + row.text;
    const size = Buffer.byteLength(part);
    bytes += size + (bytes ? 1 : 0);
    active.push({row,part,size});
  }
  const resident_ids = [], on_demand_ids = [], parts = [];
  const overflow = main && bytes > limit;
  const directory = count => t('另有 {count} 条记忆按需读取，用 codiscuss memory view 查看全部。', { count });
  let used = overflow ? Buffer.byteLength(directory(active.length))+1 : 0;
  for (const {row,part,size} of active) {
    const added = size + (parts.length ? 1 : 0);
    if (used + added > limit) { on_demand_ids.push(row.id); continue; }
    used += added;
    parts.push(part);
    resident_ids.push(row.id);
  }
  if (overflow) parts.push(directory(on_demand_ids.length));
  const resident_text = parts.join('\n');
  const items = view_rows.filter(row => (!input.query || row.text.includes(input.query)) &&
    (input.pinned === undefined || row.pinned === input.pinned) &&
    (!input.kind || (input.kind === 'rule' ? row.kind === 'rule' : row.kind !== 'rule')));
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
  return !runner_lock_owner_alive(path, pid);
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

function validate_parent(rows, parent_id, self_id, today = day()) {
  if (!parent_id) return undefined;
  if (parent_id === self_id) fail();
  if (rows.some(row => row.parent_id === self_id && !is_expired(row, today))) fail();
  const parent = rows.find(row => row.id === parent_id);
  if (!is_valid_parent(parent, today)) fail();
  return parent_id;
}
function pinned_signature(rows, today) {
  return JSON.stringify(
    normalize_parent_links(rows, today)
      .filter(row => row.pinned)
      .map(({ id, text, expires_at, kind, parent_id, pinned }) => ({
        id,
        text,
        expires_at: expires_at ?? null,
        kind: kind ?? null,
        parent_id: parent_id ?? null,
        pinned,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  );
}
function clear_children(rows, parent_id) {
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].parent_id === parent_id) {
      const { parent_id: _, ...rest } = rows[i];
      rows[i] = rest;
    }
  }
}

// Scope and migration directory come only from the registered window, never from a task payload.
export function memory_store(home, scope, input = {}, cwd, update, detail_only = false, private_cwd) {
  const host = scope === 'host', main = scope === 'main';
  if (input.pinned !== undefined && (!main || typeof input.pinned !== 'boolean')) fail();
  if (input.kind !== undefined && (!main || (input.kind !== null && input.kind !== '' && !valid_kind(input.kind)))) fail();
  if (input.parent_id !== undefined && (!main || (input.parent_id !== null && input.parent_id !== '' && !valid_id(input.parent_id)))) fail();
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
    if (main) rows = rows.map(row => {
      const pinned = row.pinned ?? legacy_pinned(row.group);
      if (typeof pinned !== 'boolean') fail();
      const normalized = { ...entry(row, row.id), pinned };
      if (valid_kind(row.kind)) normalized.kind = row.kind;
      if (normalized.kind !== 'rule' && valid_id(row.parent_id)) normalized.parent_id = row.parent_id;
      return normalized;
    });
    const marker = main && import_now(home,dir,rows);
    const private_marker = main && merge_private(dir,rows,cwd,private_cwd);
    const action = input.action ?? 'view';
    if (input.expected_hash && input.revision && input.expected_hash !== input.revision) fail();
    const today = day();
    if (action !== 'view' || update) {
      const rev = input.expected_hash ?? input.revision;
      if (!rev) fail();
      if (fresh || marker || private_marker || rev !== digest(raw)) fail(409);
      const before_pinned = detail_only && main ? pinned_signature(rows, today) : '';
      if (main) rows = normalize_parent_links(rows, today);
      const index = rows.findIndex(row => row.id === input.id);
      const adding = action === 'add' || action === 'append';
      const pinned = input.pinned ?? (adding ? false : rows[index]?.pinned);
      if (detail_only && main && (pinned || (!adding && rows[index]?.pinned))) fail(403);
      if (update) rows = update(rows,from_line);
      else if (adding) {
        const row = entry({ ...input, expires_at: input.expires_at === undefined && host ? day(30) : input.expires_at });
        if (main) {
          row.pinned = pinned;
          const kind = input.kind ? input.kind : undefined;
          if (kind) row.kind = kind;
          if (kind === 'rule' && input.parent_id) fail();
          const parent_id = kind !== 'rule' && input.parent_id ? validate_parent(rows, input.parent_id, row.id, today) : undefined;
          if (parent_id) row.parent_id = parent_id;
        }
        rows.push(row);
      }
      else if (index < 0) fail();
      else if (action === 'delete') {
        rows.splice(index,1);
        if (main) clear_children(rows, input.id);
      }
      else if (action === 'edit' || action === 'replace' || action === 'renew') {
        const row = rows[index];
        const expires_at = action === 'renew' ? input.expires_at ?? day(30) : input.expires_at === undefined ? row.expires_at : input.expires_at;
        const meta_only = main && input.text === undefined && (input.pinned !== undefined || input.parent_id !== undefined || input.kind !== undefined || input.expires_at !== undefined);
        const text = action === 'renew' || meta_only ? row.text : input.text;
        const next = entry({ ...row, text, expires_at },row.id);
        if (main) {
          next.pinned = pinned;
          const kind = input.kind !== undefined ? (input.kind ? input.kind : undefined) : row.kind;
          if (kind) next.kind = kind;
          if (kind === 'rule') {
            if (input.parent_id) fail();
            clear_children(rows, row.id);
          } else {
            const parent_id = input.parent_id !== undefined
              ? (input.parent_id ? validate_parent(rows, input.parent_id, row.id, today) : undefined)
              : (row.parent_id ? rows.some(item => item.id === row.parent_id && is_valid_parent(item, today)) ? row.parent_id : undefined : undefined);
            if (parent_id) next.parent_id = parent_id;
          }
        }
        rows[index] = next;
      } else fail();
      if (main) rows = normalize_parent_links(rows, today);
      if (detail_only && main && pinned_signature(rows, today) !== before_pinned) fail(403);
    }
    let body = raw;
    if (fresh || marker || private_marker || action !== 'view' || update) {
      if (main) rows = normalize_parent_links(rows, today);
      body = rows.map(row => JSON.stringify(row)+'\n').join('');
      const tmp = path+'.'+id();
      try {
        writeFileSync(tmp,body,{flag:'wx',mode:0o600});
        renameSync(tmp,path);
      } finally { if (existsSync(tmp)) unlinkSync(tmp); }
    }
    if (marker) writeFileSync(marker,'1',{flag:'wx',mode:0o600});
    if (private_marker) writeFileSync(private_marker,'1',{flag:'wx',mode:0o600});
    const now_migrated = main && existsSync(join(dir,'NOW.imported'));
    const result = snapshot(rows,digest(body),existsSync(backup) || now_migrated,action === 'view' ? input : {},main);
    if (main) result.now_migrated = now_migrated;
    return result;
  } finally { unlinkSync(lock); }
}
