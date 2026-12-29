/**
 * agy (Antigravity CLI) adapter: one headless `agy -p` turn per execution, isolated via `--project outside-of-project`
 * and a per-member `--settings` file so permissions apply without adding blank projects to the shared App sidebar.
 * Sessions are conversation databases, branched by copying them (not an official interface; tested on agy 1.4.9).
 */
import { installed_program } from './common.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { atomic_json } from '../files.mjs';
import { t } from '../i18n.mjs';
import { soffice_env } from '../soffice.mjs';
import { AcpClient } from './acp.mjs';
import { allowed_command } from './claude_lockdown_hook.mjs';
import { cli_delivery, turn_log_entries } from './cli.mjs';
import { open_lender_roots } from './lending.mjs';
import { BackgroundTasks, bind_access, carve_protected, cli_max_run_ms, cli_timeout_reason, DENIAL_FIELD, EDIT_TOOLS, json_line, launch_directory, MAX_DENIALS, model_entry, MODEL_PATTERN, not_sent, page_sessions, project_directory, project_skill_directories,
  prompt_title, query_catalog, read_json, remove_session_files, same_path, shell_written_paths, TASK_SUBCOMMANDS, delivery_policy, permission_level, track_edits, trim_preview } from './common.mjs';
import { adapter_capabilities } from './profiles.mjs';

// agy stores its generation settings as protobuf; field 28 (tag bytes 0xe2 0x01) holds the model actually used.
const AGY_MODEL_TAG = [0xe2, 0x01];
const AGY_OUTSIDE_PROJECT = 'outside-of-project';
const AGY_ACP_CLI_PREFIX = 'codiscuss-acp-';
const AGY_APPROVAL_TIMEOUT_MS = 120_000;
const AGY_APPROVAL_SUBJECT_LIMIT = 16_000; // Matches backend/execution_approvals.py.
const AGY_ACP_SHELL_TOOLS = /^(?:bash|sh|powershell|pwsh|cmd|run_command|shell|terminal|execute)$/i;
const AGY_POST_DENIAL_PROMPT = '刚才的工具权限请求未获房主允许（被拒绝或审批超时）。请不要重试该未获允许的操作，在此基础上继续完成并按任务要求提交本轮回答。';
const SKILL_HEADER_BYTES = 64 * 1024;
// A preview reads at most this many prompt and reply steps from the end of a conversation.
const PREVIEW_STEP_LIMIT = 200;

// Lightweight per-session Promise mutexes and a global cold-launch queue so main turns and side chats do not collide
// on agy's SQLite database or presence locks.
const agy_slot_tails = new Map();
let agy_launch_tail = Promise.resolve();

/** Serialize async work for one agy session ID (FIFO). Always releases the slot even when `fn` rejects. */
export function with_agy_slot_lock(key, fn) {
  const slot = String(key || 'default');
  const prev = agy_slot_tails.get(slot) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  agy_slot_tails.set(slot, tail);
  tail.finally(() => {
    if (agy_slot_tails.get(slot) === tail) agy_slot_tails.delete(slot);
  });
  return run;
}

/** Serialize cold agy launches / session branches (FIFO) so concurrent spawns do not race SQLite locks. */
export function with_agy_launch_gate(fn) {
  const prev = agy_launch_tail;
  const run = prev.catch(() => {}).then(fn);
  agy_launch_tail = run.catch(() => {});
  return run;
}

/**
 * Remove trailing incomplete/dangling steps from a copied agy database ONLY when clearly identifiable from
 * `step_payload` (empty/null payload, or a clearly empty trailing payload blob) without deleting normal history.
 * Never removes the last remaining step of a conversation.
 */
function trim_dangling_tail_steps(copy) {
  const rows = copy.prepare('SELECT idx, step_payload FROM steps ORDER BY idx DESC').all();
  if (rows.length <= 1) return 0;
  let removed = 0;
  const del = copy.prepare('DELETE FROM steps WHERE idx=?');
  for (let index = 0; index < rows.length - 1; index += 1) {
    const row = rows[index];
    const payload = row.step_payload;
    const is_empty_payload = payload == null || Buffer.byteLength(payload) === 0;
    if (!is_empty_payload) break;
    del.run(row.idx);
    removed += 1;
  }
  return removed;
}

/**
 * One operation a headless agy run refused, from the failed tool step, with the project grant that would allow it.
 * agy names the check that failed: a sandboxed or unsandboxed command, a file write, or (1.5.3+) a file read outside
 * the project folders.
 */
export function agy_denial(step) {
  const message = step.tool_info?.error?.message || '';
  if (!/permission check failed/.test(message)) return null;
  const parameters = step.tool_info.parameters || {};
  // Older agy did not name the check; a refused step with a command line was a command.
  const kind = message.match(/permission check failed for (\w+)/)?.[1] || (parameters.CommandLine ? 'command' : '');
  if (!kind) return null;
  if (kind === 'write_file' || kind === 'read_file') {
    const path = String(parameters.Path || parameters.TargetFile || message.match(new RegExp(`${kind}\\(([^)]+)\\)`))?.[1] || '');
    const retry_hint = kind === 'read_file'
      ? '该文件路径不在本次授权可读目录内。请核对路径（特别是草稿或临时目录的哈希），只读取本次授权目录内的文件，不要重试未授权路径。'
      : '当前权限档位禁止写入该路径。请只在草稿目录或本次授权可写的项目目录内写文件，不要重试只读路径。';
    return { tool: kind, detail: path.slice(0, DENIAL_FIELD), rule: path ? `${kind}(${resolve(dirname(path)).replaceAll('\\', '/')})` : '',
      ...(retry_hint ? { retry_hint } : {}) };
  }
  if (kind === 'read_url' || kind === 'execute_url' || kind === 'download_url' || kind === 'custom') {
    const detail = String(parameters.url || parameters.query || step.tool_name || kind);
    const rule = kind === 'custom' ? `custom(tool:${step.tool_name || 'search_web'})` : `${kind}(*)`;
    return { tool: step.tool_name || kind, detail: detail.slice(0, DENIAL_FIELD), rule: rule.slice(0, DENIAL_FIELD),
      retry_hint: '本次运行已关闭主动联网工具，请仅依据房间消息与已开放的目录内容完成任务，不要重试联网工具。' };
  }
  const command = String(parameters.CommandLine || '');
  const unsandboxed = kind === 'unsandboxed' || kind === 'unsandboxed_command';
  const rule = `${unsandboxed ? 'unsandboxed_command' : 'command'}(${command})`;
  const hint = symbol_hint(command).retry_hint || (command && (kind === 'command' || unsandboxed)
    ? '当前权限档位下只可尝试白名单内、不含 shell 特殊符号的 codiscuss 房间子命令。列目录、搜索或读写文件请使用原生文件工具，不要重试被拒的命令。' : '');
  return { tool: step.tool_name || 'run_command', detail: command.slice(0, DENIAL_FIELD), rule: command && rule.length <= DENIAL_FIELD ? rule : '',
    ...(hint ? { retry_hint: hint } : {}) };
}

// What `agy_rule` refuses inside a codiscuss command: shell separators and expressions, and line breaks.
const SHELL_SYMBOLS = /[;&|<>$`()\r\n]/g;

/**
 * A codiscuss command refused only for the shell symbols in it, most often an inline --body answer carrying backticks or
 * brackets: `retry_hint` tells the member what to change, so the runner can let it correct the command (2026-11-19).
 */
function symbol_hint(command) {
  if (!/^codiscuss(\.cmd)?\s/.test(command)) return {};
  const symbols = [...new Set(command.match(SHELL_SYMBOLS) || [])].map(item => (item === '\n' || item === '\r' ? '换行' : item));
  if (!symbols.length) return {};
  return { retry_hint: `命令含有 ${[...new Set(symbols)].join(' ')}，codiscuss 命令里不能出现反引号、英文括号、$、;、&、|、<、> 或换行，`
    + '会被当作拼接其他命令而拒绝。若是 --body 的正文含这些符号，把正文写进草稿目录的文件，改用 --body-file 提交；其他参数去掉这些符号再运行。' };
}

/** Allow only the discussion website commands, without shell separators or expressions. */
export function agy_rule(extra_commands = []) {
  const safe = '[^;&|<>$`()\\r\\n]';
  return `command(regex:^codiscuss(\\.cmd)?( --site ${safe.replace('[^', '[^ ')}+)? (${[...TASK_SUBCOMMANDS, ...extra_commands].join('|')})( ${safe}*)?$)`;
}

const CODISCUSS_RULE_SAMPLES = [
  'codiscuss room view room00000001',
  'codiscuss.cmd room view room00000001',
  'codiscuss message view 1',
  'codiscuss.cmd message view 1',
  'codiscuss message post --body ok',
  'codiscuss.cmd message post --body ok',
];

/** Whether a saved allow rule was generated by an earlier CoDiscuss setup or inline-credential pattern. */
export function is_legacy_codiscuss_agy_rule(rule) {
  if (typeof rule !== 'string') return false;
  const body = /^(?:command|unsandboxed|unsandboxed_command)\(regex:([\s\S]*)\)$/.exec(rule)?.[1];
  if (!body) return false;
  return /^\^codiscuss\(\\\.cmd\)\?\( --site \[\^[^\]]+\]\+\)\? \([a-z0-9| -]+\)\( \[\^[^\]]+\]\*\)\?\$$/.test(body)
    || /^\^\(\\\$env:DISCUSS_ACCESS='\[\^'\]\*'; \)\?codiscuss\(\\\.cmd\)\?\( \[\^;&\|\]\*\)\?\(; codiscuss\(\\\.cmd\)\?\( \[\^;&\|\]\*\)\?\)\*\$$/.test(body);
}

/** Whether denying an unapproved saved command rule would also match and block valid room commands. */
function blocks_codiscuss_command(rule, extra_commands = []) {
  if (typeof rule !== 'string' || codiscuss_only(rule, extra_commands)) return false;
  const spec = /^(?:command|unsandboxed|unsandboxed_command)\(([\s\S]*)\)$/.exec(rule)?.[1];
  if (!spec) return false;
  if (spec.startsWith('regex:')) {
    try {
      const pattern = new RegExp(spec.slice('regex:'.length));
      return CODISCUSS_RULE_SAMPLES.some(sample => pattern.test(sample));
    } catch { return false; }
  }
  if (spec === 'codiscuss' || spec === 'codiscuss.cmd') return true;
  if (!spec.includes('*')) return false;
  const wildcard = new RegExp(`^${spec.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`);
  return CODISCUSS_RULE_SAMPLES.some(sample => wildcard.test(sample));
}

/** Native headless review blocks unapproved shell commands; a wildcard or broad codiscuss grant in global settings breaks session rules. */
function check_agy_shell(user_home, { confined = true, extra_commands = [] } = {}) {
  const cli = read_json(join(user_home, '.gemini', 'antigravity-cli', 'settings.json'));
  const shared = read_json(join(user_home, '.gemini', 'config', 'config.json'));
  const outside = read_json(join(user_home, '.gemini', 'config', 'projects', `${AGY_OUTSIDE_PROJECT}.json`));
  const grants = [...(cli.permissions?.allow || []), ...(shared.userSettings?.globalPermissionGrants?.allow || []),
    ...(outside.permissionGrants?.permissionGrants?.allow || [])];
  if (grants.some(rule => rule === '*' || /^(?:command|unsandboxed|unsandboxed_command|write_file)\((?:\*|regex:\.\*)\)$/.test(rule))) {
    throw new Error('agy 全局或项目外（Outside of Project）设置放行了所有命令或文件写入，会绕过讨论权限；请移除 command(*) / unsandboxed(*) / write_file(*) 通配放行，具体规则不受影响（本工具旧版写入的规则可运行 codiscuss setup 清理），未交付讨论任务');
  }
  if (confined) {
    const conflicting = grants.find(rule => blocks_codiscuss_command(rule, extra_commands));
    if (conflicting) {
      throw new Error(t('agy 全局或项目外（Outside of Project）设置含有覆盖 codiscuss 的宽命令放行规则（{rule}），在受限档位写入会话拒绝规则后会反杀合法的 codiscuss 命令；请运行 codiscuss setup 清理旧版规则，或从设置中移除该宽规则，未交付讨论任务', { rule: conflicting }));
    }
  }
}

/** Whether a saved rule is this task's generated rule or a literal room command. */
function codiscuss_only(rule, extra_commands) {
  if (rule === agy_rule() || rule === agy_rule(extra_commands)) return true;
  const body = /^command\(([^\r\n]*)\)$/.exec(rule)?.[1];
  return Boolean(body && allowed_command(body, extra_commands));
}

/** Read saved grants not covered by this task?s room commands. */
function agy_saved_grants(user_home, extra_commands = []) {
  const cli = read_json(join(user_home, '.gemini', 'antigravity-cli', 'settings.json'));
  const shared = read_json(join(user_home, '.gemini', 'config', 'config.json'));
  const outside = read_json(join(user_home, '.gemini', 'config', 'projects', `${AGY_OUTSIDE_PROJECT}.json`));
  return [...(cli.permissions?.allow || []), ...(shared.userSettings?.globalPermissionGrants?.allow || []),
    ...(outside.permissionGrants?.permissionGrants?.allow || [])].filter(rule => typeof rule === 'string' && !codiscuss_only(rule, extra_commands));
}

/** Carve an ancestor directory around writable roots so sibling entries are denied without blocking writable descendants. */
function carve_writable_ancestor(directory, writable) {
  const inside_writable = writable.filter(root => within_directory(directory, root));
  if (!inside_writable.length) return [directory];
  if (inside_writable.some(root => same_path(directory, root))) return [];
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); }
  catch { return [directory]; }
  return entries.flatMap(entry => carve_writable_ancestor(join(directory, entry.name), inside_writable));
}

/** Deny inherited shell and MCP grants, plus writes not explicitly allowed for this task. */
function agy_saved_denials(user_home, writable, denied, { protected_skills, knowledge_directory, extra_commands }) {
  const write_rule = directory => `write_file(${resolve(directory).replaceAll('\\', '/')})`;
  return agy_saved_grants(user_home, extra_commands).flatMap(rule => {
    if (/^(?:command|unsandboxed|unsandboxed_command|mcp)\(/.test(rule)) return [rule];
    if (!rule.startsWith('write_file(')) return [];
    const path = /^write_file\(([^()*?\[\]\r\n]+)\)$/.exec(rule)?.[1];
    if (!path || !isAbsolute(path)) return [rule];
    if (writable.some(root => within_directory(path, root) && !same_path(path, root))) {
      return carve_writable_ancestor(path, writable).map(write_rule);
    }
    const blocked = !writable.some(root => within_directory(root, path))
      || denied.some(root => within_directory(root, path))
      || (protected_skills.some(root => within_directory(root, path))
        && !(knowledge_directory && within_directory(knowledge_directory, path)));
    return blocked ? [rule] : [];
  });
}

/**
 * Skill folders agy loads by itself: its own folder and every entry in its global skills.json. agy shows the model these
 * skills' paths, so a run must be able to read them (1.5.3 refuses reads outside the added directories); agy leaves ~/
 * unexpanded on Windows.
 */
export function agy_skill_directories(user_home = homedir()) {
  const entries = read_json(join(user_home, '.gemini', 'config', 'skills.json')).entries;
  const listed = (Array.isArray(entries) ? entries : []).map(entry => entry?.path).filter(value => typeof value === 'string')
    .map(value => process.platform !== 'win32' && value.startsWith('~/') ? join(user_home, value.slice(2)) : value);
  return [join(user_home, '.gemini', 'config', 'skills'), ...listed].filter(value => isAbsolute(value) && existsSync(value));
}

/** Read only the frontmatter's name and description; listing a skill never evaluates its instructions. */
function skill_file(path) {
  let descriptor;
  try {
    descriptor = openSync(path, 'r');
    const buffer = Buffer.alloc(SKILL_HEADER_BYTES);
    const text = buffer.subarray(0, readSync(descriptor, buffer, 0, buffer.length, 0)).toString('utf8');
    const header = text.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
    if (!header) return null;
    const field = key => {
      const match = header.match(new RegExp(`^${key}:\\s*([^\\r\\n]*)(?:\\r?\\n((?:[ \\t]+[^\\r\\n]*(?:\\r?\\n|$))*))?`, 'm'));
      const value = match?.[1]?.trim() || '';
      if (/^[>|][-+]?\s*$/.test(value)) return (match[2] || '').trim().replace(/\s+/g, ' ');
      if (value.startsWith('"')) { try { return JSON.parse(value); } catch { return ''; } }
      return value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1).replaceAll("''", "'") : value;
    };
    const id = field('name'), description = field('description');
    return id && description ? { id, label: id, description, prompt: `/${id} ` } : null;
  } catch { return null; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}

/** List a skill itself or the immediate skill folders in one configured source, applying its manifest filters. */
function skill_source(directory, filter = {}) {
  const direct = directory.endsWith('SKILL.md') ? skill_file(directory) : skill_file(join(directory, 'SKILL.md'));
  let names;
  try { names = direct ? [''] : Array.isArray(filter.include_only) ? filter.include_only
    : readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); }
  catch { return []; }
  return names.flatMap(name => {
    const skill = direct || skill_file(join(directory, name, 'SKILL.md'));
    if (!skill) return [];
    const matches = value => value === name || value === skill.id;
    if (filter.exclude?.some(matches) || filter.include_only && !filter.include_only.some(matches)) return [];
    return [skill];
  });
}

/** Resolve agy's discovery manifests, including inherited lists; a visited set stops manifest cycles. */
function manifest_skills(path, base, visited = new Set()) {
  if (visited.has(path)) return { skills: [], exclude: [] };
  visited.add(path);
  const manifest = read_json(path);
  const skills = (manifest.entries || []).flatMap(entry => typeof entry?.path === 'string'
    ? skill_source(resolve(base, entry.path), entry) : []);
  for (const entry of manifest.inherits || []) {
    if (typeof entry?.path !== 'string') continue;
    const inherited = resolve(base, entry.path), parent = dirname(inherited);
    const loaded = manifest_skills(inherited, parent.endsWith('.agents') ? dirname(parent) : parent, visited);
    skills.push(...loaded.skills.filter(skill => !entry.exclude?.includes(skill.id)
      && (!entry.include_only || entry.include_only.includes(skill.id))));
  }
  return { skills: skills.filter(skill => !manifest.exclude?.includes(skill.id)), exclude: manifest.exclude || [] };
}

/** Walk from one workspace folder up to its repository root, ordered outer-to-inner so closer folders win. */
function agy_ancestors(root) {
  const ancestors = [];
  for (let directory = root; directory; directory = dirname(directory)) {
    ancestors.push(directory);
    if (existsSync(join(directory, '.git'))) break;
    if (dirname(directory) === directory) { ancestors.splice(1); break; }
  }
  return ancestors.reverse();
}

/** Read agy's installed local skills and project manifests, without starting its model or creating a conversation. */
export function agy_skills(profile, { home = homedir() } = {}) {
  const global = join(home, '.gemini', 'config');
  const personal = manifest_skills(join(global, 'skills.json'), global);
  const skills = [...skill_source(join(global, 'skills')), ...personal.skills];
  const excluded = new Set(personal.exclude);
  const main_dirs = agy_ancestors(profile.cwd);
  const extra_dirs = (profile.extra_directories || [])
    .map(item => typeof item === 'string' ? item : item?.path)
    .filter(Boolean)
    .flatMap(agy_ancestors)
    .filter(dir => !main_dirs.some(main => same_path(main, dir)));
  for (const directory of [...unique_paths(extra_dirs), ...main_dirs]) {
    const project = manifest_skills(join(directory, '.agents', 'skills.json'), directory);
    skills.push(...skill_source(join(directory, '.agents', 'skills')), ...project.skills);
    project.exclude.forEach(name => excluded.add(name));
  }
  const selected = new Map(skills.filter(skill => !excluded.has(skill.id)).map(skill => [skill.id, skill]));
  // These legacy CLI locations override the shared discovery rules; the App does not load them.
  if (profile.adapter === 'antigravity_cli') {
    for (const root of ['skills', 'antigravity-cli/skills']) {
      for (const skill of skill_source(join(home, '.gemini', root))) selected.set(skill.id, skill);
    }
  }
  return [...selected.values()];
}

/** Test directory containment on the current platform, including Windows drive boundaries. */
function within_directory(parent, child) {
  const path = relative(resolve(parent), resolve(child));
  return !path || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`));
}

/** Deduplicate directory paths with platform case rules while preserving each first-seen string. */
function unique_paths(paths) {
  const result = [];
  for (const path of paths.filter(Boolean)) {
    if (!result.some(existing => same_path(existing, path))) result.push(path);
  }
  return result;
}

/** Resolve Antigravity's real project resources without reading any conversation; shared with the App adapter. */
export function antigravity_project(config, root = join(homedir(), '.gemini', 'config')) {
  if (!config.project_id && !config.project_name && !config.cwd) return { id: AGY_OUTSIDE_PROJECT };
  const directory = join(root, 'projects');
  const projects = readdirSync(directory).filter(name => name.endsWith('.json')).map(name => JSON.parse(readFileSync(join(directory, name), 'utf8')));
  const matching = projects.filter(project => (!config.project_id || project.id === config.project_id)
    && (!config.project_name || project.name === config.project_name)
    && (!config.cwd || (project.projectResources?.resources || []).some(resource => {
      const uri = resource.gitFolder?.folderUri || resource.folder?.folderUri;
      return uri?.startsWith('file:') && same_path(fileURLToPath(uri), config.cwd);
    })));
  if (matching.length !== 1) throw new Error('Antigravity 项目与 cwd 无法唯一匹配；请先在 App 添加目录并核对配置');
  return matching[0];
}

const AGY_WEB_DENY_RULES = Object.freeze(['read_url(*)', 'execute_url(*)', 'download_url(*)', 'custom(tool:search_web)']);
const AGY_WEB_TOOL_MATCHER = 'search_web|read_url_content|open_browser_url|read_browser_page|browser_.*';

/** Keep the ordinary project flags for local and order workspaces until service enforcement is enabled. */
function permissions(config, task, policy = delivery_policy(config, task)) {
  const { ceiling } = policy;
  const host_context = policy.workspace === 'isolated' ? 'inherit' : ceiling.host_context;
  const boundary = { host_context, web: ceiling.web };
  const strip_host = host_context === 'strip';
  const isolated = strip_host || policy.workspace === 'draft' || policy.workspace === 'isolated';
  const level = permission_level(policy);
  const full = level === 'full' && !strip_host;
  const approval_enabled = !isolated && !full && !config.session_id
    && policy.on_exceed === 'ask' && typeof task.on_approval === 'function';
  const read_roots = policy.read_roots?.length ? open_lender_roots(policy.read_roots, {
    service_home: task.lending?.service_home || '', user_home: task.user_home,
  }).roots : [];
  return { boundary, strip_host, read_roots, level, full, approval_enabled, extra_commands: policy.extra_commands || [],
    isolated_home: agy_isolated_home(task, boundary),
    flags: ['--mode', 'accept-edits', ...(full ? ['--dangerously-skip-permissions'] : [])] };
}

/** Resolve the isolated home directory used to strip `USERPROFILE` / `HOME` personal rules and skills while keeping system OAuth. */
function agy_isolated_home(task, boundary) {
  if (boundary.host_context !== 'strip') return '';
  if (task.lending?.home_dir) return resolve(task.lending.home_dir);
  const base = task.lending?.temp_dir || task.directory;
  return base ? join(resolve(base), 'agy-home') : '';
}

/** Write a read-only workspace `.agents/hooks.json` in `cwd` that blocks built-in web tools (`search_web`) when `web: 'off'`. */
function ensure_agy_web_off_hooks(cwd, task) {
  if (!cwd) return '';
  const agents_dir = join(cwd, '.agents');
  mkdirSync(agents_dir, { recursive: true });
  // agy can ignore a failed workspace hook. Each command independently returns a denial.
  const deny = reason => ({
    type: 'command', timeout: 5,
    command: `"${process.execPath.replaceAll('\\', '/')}" -e "process.stdout.write(JSON.stringify({decision:'deny',reason:'${reason}'}))"`,
  });
  atomic_json(join(agents_dir, 'hooks.json'), {
    'codiscuss-web-off': {
      PreToolUse: [{
        matcher: AGY_WEB_TOOL_MATCHER,
        hooks: [deny('Web access is disabled for this session.'), deny('Web tools are disabled for this session.')],
      }],
    },
  });
  return agents_dir;
}

/**
 * Remove hook configs that agy would load from mounted folders in a restricted (external/lending) launch.
 * agy loads `.agents/hooks.json` and `.agent/hooks.json` from every `--add-dir` folder, including the writable draft
 * and workspace, so a pre-existing file left there runs before our permission rules can stop it (1.5.30–1.6.1).
 * Dynamic writes are already denied by the session grants; this closes the pre-existing residue before launch.
 */
function remove_agy_restricted_hooks(task, cwd, read_roots, permission) {
  if (!permission.strip_host) return;
  if (task.draft_directory) {
    for (const name of ['.agents', '.agent', '.gemini']) {
      rmSync(join(task.draft_directory, name), { recursive: true, force: true });
    }
  }
  const writable_directories = unique_paths([cwd, task.directory, task.member_directory, task.knowledge_directory,
    ...(task.extra_directories || []).filter(item => item.access === 'write').map(item => item.path)]);
  for (const directory of writable_directories) {
    for (const name of ['.agents', '.agent']) {
      rmSync(join(directory, name, 'hooks.json'), { recursive: true, force: true });
    }
  }
  // Read-only mounted folders cannot be cleaned without touching the lender's files; refuse to mount hook configs
  // that agy would execute before the session rules apply.
  const read_only_directories = unique_paths([...read_roots, ...(task.extra_directories || [])
    .filter(item => item.access !== 'write').map(item => item.path), ...(task.attachment_directories || [])]);
  const blocked = read_only_directories.flatMap(directory => ['.agents', '.agent']
    .map(name => join(directory, name, 'hooks.json')).filter(file => existsSync(file)));
  if (blocked.length) {
    throw new Error(`agy 资料目录含有会被自动执行的钩子配置（.agents/hooks.json 或 .agent/hooks.json），未交付讨论任务；请先移除该文件或更换资料目录：${blocked.join('、')}`);
  }
}

/**
 * Resolve only the user's selected folders, plus the room's other project directories (`task.extra_directories`); do
 * not inherit another project's grants or settings.
 */
function agy_folders(config, task, root, read_roots) {
  const selected = (config.project_id || config.project_name)
    ? (antigravity_project(config, root).projectResources?.resources || [])
      .map(resource => resource.gitFolder?.folderUri || resource.folder?.folderUri)
      .filter(uri => uri?.startsWith('file:')).map(uri => fileURLToPath(uri))
    : [launch_directory(config, task)];
  return unique_paths([...selected, ...read_roots, ...(task.extra_directories || []).map(item => item.path)]);
}

/** Service credential directories and task access files that must never be written or exposed through interactive approval. */
function agy_service_credential_paths(task, user_home = homedir()) {
  const homes = unique_paths([
    task.api_context?.home,
    task.service_home,
    task.lending?.service_home,
    process.env.DISCUSS_SERVICE_HOME,
    user_home ? join(user_home, '.codiscuss') : '',
  ]);
  return unique_paths([
    task.access_path,
    ...homes.flatMap(home => [
      join(home, 'api-keys'),
      join(home, 'service'),
      join(home, 'owner.key'),
      join(home, 'entry.key'),
    ]),
  ]);
}

/** Resolve the physical target path of a file or its nearest existing ancestor so junctions cannot disguise a protected target. */
function canonical_target_path(raw_path, cwd) {
  const cleaned = String(raw_path || '').trim().replace(/^file:\/\/\/?(?=[A-Za-z]:)/i, '').replace(/^file:\/\//i, '');
  if (!cleaned) return '';
  let current = isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd || process.cwd(), cleaned);
  const tail = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  try { current = realpathSync.native(current); } catch { /* Keep lexical resolution if parent is unreadable. */ }
  return resolve(current, ...tail);
}

/**
 * Build native deny rules for protected directories, with separate writable answer storage. The room's project
 * directories this member may only read are protected whatever its own access.
 */
function agy_project_grants(config, task, folders, user_home, permission) {
  const { boundary, strip_host, read_roots, level, full, approval_enabled, isolated_home, extra_commands, extra_protected } = permission;
  const web_off = boundary.web === 'off';
  const read_only = [...(task.extra_directories || []).filter(item => item.access === 'read').map(item => item.path),
    ...read_roots];
  const writable_extras = (task.extra_directories || []).filter(item => item.access === 'write').map(item => item.path);
  const projects = unique_paths([project_directory(config), ...folders]).filter(directory => !same_path(directory, task.draft_directory)
    && ![...read_only, ...writable_extras].some(path => same_path(path, directory)));
  const attachments = task.attachment_directories || [];
  const read_only_project = level === 'read' || strip_host;
  const project_skills = project_skill_directories(unique_paths([...projects, ...writable_extras]), level);
  // At 全放开 the user's own global skills and agy config are no longer protected, like the project skills.
  // When host_context is stripped, personal skills are never mounted and agy runs under an isolated home whose .gemini is also write-denied.
  const user_owned = full ? [] : [
    ...(strip_host ? [] : agy_skill_directories(user_home)),
    join(user_home, '.gemini'),
    ...(isolated_home ? [join(isolated_home, '.gemini')] : []),
  ];
  const credential_paths = approval_enabled ? agy_service_credential_paths(task, user_home) : [];
  const protected_paths = [task.directory, ...(task.skill_directories || []), ...user_owned, ...(extra_protected || []),
    ...credential_paths, ...project_skills, ...(task.protected_workspace_paths || []), ...(read_only_project ? projects : []), ...read_only].filter(Boolean);
  if (task.draft_directory && [...protected_paths, ...attachments].some(directory => within_directory(directory, task.draft_directory))) {
    throw new Error('agy 草稿目录不能位于只读项目、运行目录、技能或 .gemini 配置目录中，未交付讨论任务');
  }
  const write_rule = directory => `write_file(${resolve(directory).replaceAll('\\', '/')})`;
  // 全放开 also allows commands outside agy's sandbox and MCP tools; deny rules are still written, but bypass may override them.
  // The expert's own knowledge is written like its drafts, whatever its project access: a protected folder holding it
  // (its workflow) is denied entry by entry around it, since agy's deny wins over allow.
  const reserved = new Set(project_skills);
  const denied = [...carve_protected(protected_paths.map(path => reserved.has(path)
    ? { path } : path), task.knowledge_directory).map(item => item.path), ...attachments];
  if (strip_host && task.draft_directory) {
    denied.push(join(task.draft_directory, '.agents'), join(task.draft_directory, '.gemini'));
  }
  if (task.knowledge_directory && denied.some(directory => within_directory(directory, task.knowledge_directory))) {
    throw new Error('agy 知识库目录不能位于只读项目、运行目录、技能或 .gemini 配置目录中，未交付讨论任务');
  }
  const writable = unique_paths([task.draft_directory, task.knowledge_directory, ...writable_extras, ...(read_only_project ? [] : projects)]);
  const saved_denials = full || strip_host ? [] : agy_saved_denials(user_home, writable, denied, { protected_skills: project_skills,
    knowledge_directory: task.knowledge_directory, extra_commands });
  const web_denials = web_off ? AGY_WEB_DENY_RULES : [];
  return { allow: [agy_rule(full ? [] : extra_commands), ...writable.map(write_rule), ...(full ? ['command(*)', 'unsandboxed_command(*)'] : [])],
    deny: [...new Set([...denied.map(write_rule), ...(full ? [] : ['mcp(*)']), ...web_denials, ...saved_denials])],
    denied_paths: denied };
}

/** Whether two agy conversations start with the same step, as a `branch` copy of a conversation does. */
function same_branch(session_id, other_id, home) {
  const first_step = id => {
    const file = session_path(id, process.env, home);
    if (!file) return null;
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare('SELECT step_payload FROM steps ORDER BY idx LIMIT 1').get()?.step_payload; } finally { db.close(); }
  };
  const left = first_step(session_id), right = left?.length ? first_step(other_id) : null;
  return Boolean(right?.length && Buffer.from(left).equals(Buffer.from(right)));
}

/** Initialize Antigravity's hidden placeholder project once on CLI-only setups; never overwrite an existing file. */
function ensure_outside_project(root) {
  const path = join(root, 'projects', `${AGY_OUTSIDE_PROJECT}.json`);
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  atomic_json(path, { id: AGY_OUTSIDE_PROJECT, name: 'Outside of Project', projectResources: {},
    permissionGrants: { permissionGrants: {}, v2Migrated: true } });
}

/**
 * Prepare per-member native permissions via `--project outside-of-project` and a session `--settings` file; external
 * conversations keep their own project, so they are refused. Any legacy per-room project file is removed on upgrade.
 */
export function prepare_agy_project(config, binding, task, user_home = homedir(), permission = permissions(config, { ...task, user_home })) {
  const { boundary, strip_host, isolated_home, read_roots, full, extra_commands } = permission;
  const key = createHash('sha256').update(task.participant).digest('hex');
  const record_path = join(task.directory, `agy-project-${key}.json`);
  const settings_path = join(task.directory, `agy-settings-${key}.json`);
  const record = read_json(record_path);
  if (binding.session_id && !record.project_id) {
    throw new Error('agy 只在本工具新建的讨论会话中自动执行；该会话不是本工具创建的，无法套用讨论项目权限，未交付讨论任务');
  }
  // A rewind binds the member to a branch of its own conversation (`branch` keeps its first step), or to a fresh one.
  if (record.session_id && binding.session_id && record.session_id !== binding.session_id
    && !same_branch(record.session_id, binding.session_id, isolated_home || user_home)) throw new Error('agy 项目记录与会话绑定不符，未交付讨论任务');
  if (!strip_host) {
    check_agy_shell(user_home, { confined: !full, extra_commands });
  }
  const config_root = join(isolated_home || user_home, '.gemini', 'config');
  const cwd = launch_directory(config, task);
  remove_agy_restricted_hooks(task, cwd, read_roots, permission);
  const hook_agents_dir = boundary.web === 'off' ? ensure_agy_web_off_hooks(cwd, task) : '';
  const directories = agy_folders(config, task, config_root, read_roots);
  const { allow, deny, denied_paths = [] } = agy_project_grants(config, task, directories, user_home, {
    ...permission,
    extra_protected: hook_agents_dir ? [hook_agents_dir] : [],
  });
  const grants = { allow, deny };
  if (record.project_id && record.project_id !== AGY_OUTSIDE_PROJECT && !/^[a-f0-9-]{36}$/.test(record.project_id)) {
    throw new Error('agy 项目记录无效，未交付讨论任务');
  }
  if (!strip_host && /^[a-f0-9-]{36}$/.test(record.project_id || '')) {
    const legacy_path = join(join(user_home, '.gemini', 'config'), 'projects', `${record.project_id}.json`);
    if (read_json(legacy_path).id === record.project_id) rmSync(legacy_path, { force: true });
  }
  ensure_outside_project(config_root);
  atomic_json(settings_path, { permissions: grants });
  const saved = { project_id: AGY_OUTSIDE_PROJECT, session_id: binding.session_id || record.session_id || '' };
  atomic_json(record_path, saved);
  return { project_id: AGY_OUTSIDE_PROJECT, key, grants, denied_paths, settings_path, directories, isolated_home,
    bind: session_id => atomic_json(record_path, { ...saved, session_id }) };
}

/** Adopted conversations keep their own grants. Only room-created sessions use the room's settings. */
export function register_branched_agy_session(directory, participant, session_id, adopted) {
  if (adopted) return { session_id };
  if (!directory || !participant || !session_id) return;
  const key = createHash('sha256').update(participant).digest('hex');
  atomic_json(join(directory, `agy-project-${key}.json`), { project_id: AGY_OUTSIDE_PROJECT, session_id });
}

/**
 * Delete the agy session records (and any legacy native project file) this room created after the room itself is deleted;
 * `outside-of-project` and the user's own projects are never touched.
 * @returns {number} How many project records were cleared.
 */
export function remove_agy_projects(directory, user_home = homedir()) {
  if (!existsSync(directory)) return 0;
  const files = readdirSync(directory);
  const records = files.filter(name => /^agy-project-[a-f0-9]{64}\.json$/.test(name));
  for (const file of records) {
    const { project_id } = read_json(join(directory, file));
    const path = join(user_home, '.gemini', 'config', 'projects', `${project_id}.json`);
    if (/^[a-f0-9-]{36}$/.test(project_id || '') && read_json(path).id === project_id) rmSync(path, { force: true });
    const key = /^agy-project-([a-f0-9]{64})\.json$/.exec(file)?.[1];
    if (key) {
      try {
        rmSync(join(user_home, '.gemini', 'antigravity-cli', agy_acp_cli_dir(directory, key)), {
          recursive: true, force: true, maxRetries: 5, retryDelay: 50,
        });
      } catch { /* Best-effort cleanup if a dying Windows child still holds a log handle. */ }
    }
    rmSync(join(directory, file), { force: true });
  }
  for (const file of files.filter(name => /^agy-settings-[a-f0-9]{64}\.json$/.test(name))) {
    rmSync(join(directory, file), { force: true });
  }
  return records.length;
}

/** Relative subdirectory name under `~/.gemini/antigravity-cli` for an ACP member's isolated settings. */
function agy_acp_cli_dir(directory, key) {
  const room_hash = createHash('sha256').update(resolve(directory)).digest('hex').slice(0, 16);
  return `${AGY_ACP_CLI_PREFIX}${room_hash}-${key.slice(0, 16)}`;
}

/** Native agy arguments; an expert the owner chose to host keeps its own conversation's project and permissions. */
function invocation(config, binding, task, user_home) {
  const permission = task.agy_permission ?? task.translate_permissions?.() ?? permissions(config, { ...task, user_home });
  const { strip_host, isolated_home } = permission;
  const project = config.session_id ? null : prepare_agy_project(config, binding, task, user_home, permission);
  const cwd = launch_directory(config, task);
  const extra = (project ? project.directories : (task.extra_directories || []).map(item => item.path))
    .filter(directory => !same_path(directory, cwd));
  // Only the member's own runtime folder: the runtime directory holds every member's credential (凭据文件隔离).
  // When `host_context === 'strip'`, personal skills under user_home are never mounted, leaving only bundled skill_directories.
  const added = unique_paths([task.member_directory, task.draft_directory, ...(task.skill_directories || []), ...extra,
    task.knowledge_directory, ...(strip_host ? [] : agy_skill_directories(user_home)), ...(task.attachment_directories || [])]);
  const args = ['--output-format', 'stream-json', '--print-timeout', '0',
    ...(strip_host ? ['--disable-slash-commands'] : []),
    ...added.flatMap(directory => ['--add-dir', directory])];
  // Headless agy refuses `--mode auto` ("not available for this account", 1.4.10–1.4.11) though its interactive window
  // offers it; 全放开 uses the flag its own denial message suggests on top of the open session grants.
  args.push(...permission.flags,
    ...(project ? ['--project', project.project_id, '--settings', project.settings_path] : []));
  if (binding.session_id) args.push('--conversation', binding.session_id);
  if (config.model) args.push('--model', config.model);
  args.push('-p', task.prompt);
  return { args, env: agy_environment(process.env, { isolated_home }), ...(project ? { on_session: project.bind } : {}) };
}

const AGY_UPDATE_ENV = 'AGY_CLI_DISABLE_AUTO_UPDATE';

/** Prevent a headless invocation from opening the updater, and optionally redirect USERPROFILE/HOME to strip personal rules/skills. */
function agy_environment(env = process.env, { isolated_home = '' } = {}) {
  const result = { ...env };
  if (process.platform === 'win32') {
    for (const key of Object.keys(result)) {
      const upper = key.toUpperCase();
      if (upper === AGY_UPDATE_ENV || (isolated_home && (upper === 'USERPROFILE' || upper === 'HOME'))) delete result[key];
    }
  }
  return {
    ...result,
    [AGY_UPDATE_ENV]: 'true',
    ...(isolated_home ? { HOME: isolated_home, USERPROFILE: isolated_home } : {}),
  };
}

// A run_command step still running after this long has gone to the background: agy moves a command there after its
// WaitMsBeforeAsync, at most 10 s (1.5.15 tool declaration; the App moved a 30 s request at 10.07 s).
const AGY_BACKGROUND_AFTER_MS = 12_000;
// agy's own stderr line once its turn rests on background work (1.5.16): "root agent idle; waiting for 2 background task(s) to finish".
const AGY_BACKGROUND_WAIT = /^root agent idle; waiting for \d+ background task/;

/** List the command step that has been running in the background, unless the process is already gone. */
function list_held_command(state) {
  const held = state.held_command;
  if (!held || state.stopped || state.child?.exitCode !== null || state.child?.signalCode !== null) return;
  state.background.set(held.key, { kind: 'command', title: held.title, started_at: held.at });
}

/** How a finished command step ended: its exit code, or stopped when it carries no output (killed by manage_task). */
function command_state(step) {
  if (step.state === 'ERROR') return 'failed';
  const output = step.tool_info?.output;
  if (typeof output !== 'string') return 'stopped';
  const exit = output.match(/^Command exited with code (\d+)\./m);
  return exit && Number(exit[1]) !== 0 ? 'failed' : 'done';
}

/**
 * The background work an agy turn started, from its stream-json tool steps (agy 1.5.16; it has no task events of its
 * own). agy prints the steps in order and holds every later one back while a step runs on in the background, so a
 * background command shows from the time it is seen to outlast `AGY_BACKGROUND_AFTER_MS` or agy says its turn waits
 * for background work; a timer or sub-agent behind it shows only once it is printed, usually already finished.
 * - `run_command`: one per step (`task-<step>`, agy's own task ID); its end is the step's DONE (exit code, or stopped).
 * - `schedule`: listed while its step runs, which lasts until the timer fires or the schedule is cancelled.
 * - `invoke_subagent`: its DONE means launched; each sub-agent is keyed by its conversation ID and ends when
 *   `manage_subagents` lists it idle or kills it, or when the turn's result comes (`-p` prints that only after the
 *   reports it waits for).
 * `manage_task kill` stops a task by ID.
 */
function track_background(state, event, task) {
  const listed = state.background ||= new BackgroundTasks(task);
  if (event.event === 'result') {
    clearTimeout(state.held_command?.timer);
    state.held_command = null;
    for (const item of listed.list()) listed.end(item.id, event.result?.status === 'SUCCESS' ? 'done' : 'stopped');
    return;
  }
  const step = event.step_update;
  if (!step?.tool_name) return;
  const key = `task-${step.step_index}`, parameters = step.tool_info?.parameters || {};
  const finished = ['DONE', 'ERROR'].includes(step.state);
  if (step.tool_name === 'run_command' && !finished && state.held_command?.key !== key) {
    clearTimeout(state.held_command?.timer);
    state.held_command = { key, title: parameters.CommandLine, at: Date.now() };
    state.held_command.timer = setTimeout(() => list_held_command(state), AGY_BACKGROUND_AFTER_MS);
    state.held_command.timer.unref?.();
  }
  if (step.tool_name === 'run_command' && finished) {
    if (state.held_command?.key === key) { clearTimeout(state.held_command.timer); state.held_command = null; }
    listed.end(key, command_state(step));
  }
  if (step.tool_name === 'schedule' && !finished && !listed.has(key)) {
    const seconds = Number(parameters.DurationSeconds) || 0, at = Date.now();
    listed.set(key, { kind: 'schedule', title: parameters.Prompt, started_at: at, next_at: seconds ? at + seconds * 1000 : 0,
      schedule: parameters.CronExpression ? `cron (${parameters.CronExpression})` : seconds ? `timer (${seconds}s)` : '' });
  }
  if (step.tool_name === 'schedule' && finished) {
    listed.end(key, step.state === 'ERROR' ? 'failed' : /\bcancel/i.test(step.tool_info?.output || '') ? 'stopped' : 'done');
  }
  if (step.tool_name === 'invoke_subagent' && step.state === 'DONE') {
    for (const agent of step.subagent_info?.subagents || []) {
      if (agent?.conversation_id) listed.set(agent.conversation_id, { kind: 'agent', title: agent.role || agent.type_name, started_at: Date.now() });
    }
  }
  if (step.state !== 'DONE') return;
  if (step.tool_name === 'manage_task' && parameters.Action === 'kill') {
    const index = /\/task-(\d+)$/.exec(String(parameters.TaskId || ''))?.[1];
    if (index) listed.end(`task-${index}`, 'stopped');
  }
  if (step.tool_name === 'manage_subagents') track_subagents(listed, parameters, step.tool_info?.output);
}

/** What `manage_subagents` says of the listed sub-agents: killed ones stopped, and those its list shows idle done. */
function track_subagents(listed, parameters, output) {
  const agents = listed.list().filter(item => item.kind === 'agent').map(item => item.id);
  if (parameters.Action === 'kill_all') agents.forEach(id => listed.end(id, 'stopped'));
  if (parameters.Action === 'kill') (parameters.ConversationIds || []).forEach(id => listed.end(id, 'stopped'));
  if (parameters.Action !== 'list' || typeof output !== 'string' || !output.includes('[')) return;
  let shown;
  try { shown = JSON.parse(output.slice(output.indexOf('['))); } catch { return; }
  for (const agent of Array.isArray(shown) ? shown : []) if (agent?.state === 'idle') listed.end(agent.conversationId, 'done');
}

/** Read agy's structured diagnostic and its note that the turn only waits for background work. */
function agy_stderr_line(state, line) {
  agy_error_line(state, line);
  if (!AGY_BACKGROUND_WAIT.test(line) || !state.background) return;
  list_held_command(state);
  state.background.task.on_activity?.('waiting');
}

function record_agy_denial(state, denied) {
  if (!denied) return;
  if (!state.denials.some(item => item.detail === denied.detail) && state.denials.length < MAX_DENIALS) state.denials.push(denied);
  const action = {
    write_file: '写入了未授权的文件',
    read_file: '读取了未授权的文件',
    search_web: '调用了未授权的联网搜索',
    read_url: '访问了未授权的网页地址',
    read_url_content: '访问了未授权的网页地址',
    execute_url: '打开了未授权的浏览器地址',
    download_url: '下载了未授权的网络地址',
  }[denied.tool] || '运行了未授权的命令';
  state.denial = `${action}「${denied.detail.slice(0, 120)}」，无人值守模式下无法确认权限而被自动拒绝，随后本轮中断`;
}

/** Match a silent DONE tool step to the action kind reported in agy 1.5.20's `result.denied_actions`. */
function silent_step_matches(step, action) {
  const name = step.tool_name || '';
  if (action === 'command' || action === 'unsandboxed' || action === 'unsandboxed_command') return name === 'run_command';
  if (action === 'write_file') return EDIT_TOOLS.test(name);
  if (action === 'read_file') return /^(?:read_file|view_file)$/.test(name);
  if (action === 'custom') return name === 'search_web';
  if (action === 'read_url') return /^(?:read_url_content|search_web)$/.test(name);
  if (action === 'execute_url' || action === 'download_url') return /^(?:open_browser_url|read_browser_page|browser_)/.test(name);
  return false;
}

/** Consume only documented lifecycle events, and remember refused operations so the page can name and allow them. */
function lifecycle(state, event, task, bind) {
  track_background(state, event, task);
  if (event.event === 'init') {
    bind(event.conversation_id);
    task.on_recovery?.({ kind: 'agy_process', session_id: state.session_id, log_path: state.log_path, offset: state.log_offset });
  }
  const step = event.step_update;
  // Headless agy ends its turn when approval is needed; keep the denial for display and bounded correction.
  if (step?.state === 'ERROR') record_agy_denial(state, agy_denial(step));
  else if (step?.step_type === 'tool' && step.state === 'DONE' && !step.tool_info?.output && !step.tool_info?.error) {
    (state.silent_tools ||= []).push(step);
  }
  if (event.event === 'result') {
    const result = event.result || {};
    if (result.conversation_id) bind(result.conversation_id);
    state.completed = result.status === 'SUCCESS';
    // agy 1.5.20 marks a refused tool step DONE with no output/error and reports the kind only in `result.denied_actions`.
    if (Array.isArray(result.denied_actions) && result.denied_actions.length) {
      for (const item of result.denied_actions) {
        for (const silent of (state.silent_tools || []).filter(candidate => silent_step_matches(candidate, item?.action))) {
          record_agy_denial(state, agy_denial({ ...silent, tool_info: { ...silent.tool_info, error: { message: `permission check failed for ${item.action}` } } }));
        }
      }
      if (!state.denial) {
        state.denial = `的${result.denied_actions.map(item => item.display_name || item.action).join('、')}操作未获授权，无人值守模式下被自动拒绝，随后本轮中断`;
      }
    }
    // agy reports `error` as a plain string (1.4.x), older builds as { message }.
    const reason = typeof result.error === 'string' ? result.error : result.error?.message;
    if (!state.completed) state.error = `Antigravity CLI ${result.status || '缺少结果状态'}：${reason || result.response || '执行未成功'}`;
    if (result.status === 'ERROR' && result.conversation_id && reason === 'There was a network issue connecting to the server, please try again.') {
      state.network_error = state.error;
    }
    // Failed before opening a conversation (sign-in, eligibility check): no turn ran, so delivering again repeats nothing.
    if (!state.completed && !state.initialized && !result.conversation_id && !result.num_turns) state.not_started = true;
  }
}

/** Recover only the completed response of the recorded agy invocation. */
function recover_turn(record) {
  const unknown = { status: 'unknown', exact: false };
  const entries = turn_log_entries(record, 'agy_process');
  const results = entries.filter(entry => entry.event === 'result');
  const result = results[0]?.result;
  if (results.length !== 1 || entries.at(-1) !== results[0] || !result || result.conversation_id !== record.session_id
    || entries.filter(entry => entry.event === 'init').length !== 1
    || entries.some(entry => (entry.event === 'init' || entry.conversation_id) && entry.conversation_id !== record.session_id)) return unknown;
  if (result.status === 'ERROR') {
    const error = typeof result.error === 'string' ? result.error : result.error?.message;
    const observed_at = Date.parse(results[0].observed_at);
    const details = agy_failure_class(error, Number.isFinite(observed_at) ? new Date(observed_at) : new Date());
    return { status: 'failed', exact: true, ...(details.failure_class ? {
      reason: `Antigravity CLI ERROR：${error}`, failure_class: details.failure_class,
      ...(Number.isFinite(observed_at) && details.reset_at ? { resets: details.resets, reset_at: details.reset_at } : {}),
    } : {}) };
  }
  if (result.status !== 'SUCCESS') return unknown;
  const responses = new Map();
  let text = '';
  for (const entry of entries) {
    const note = events.note(entry, responses);
    if (note && entry.step_update?.state === 'DONE') text = note;
  }
  return { status: 'completed', exact: true, text, denied: Boolean(result.denied_actions?.length
    || entries.some(({ step_update }) => step_update?.state === 'ERROR' && agy_denial(step_update))) };
}

// agy's Gemini models occasionally leak the closing parameters of a `write_file` call as plain text at the end of a
// reply instead of invoking the tool (observed on agy 1.6.4 / gemini-helium-medium, targeting `.codiscuss/drafts/...`).
const AGY_WRITE_FILE_TAIL = /\r?\n?,Overwrite:(?:true|false),Path:(?:[A-Za-z]:[\\/]|\/)[^\r\n{}]*\.codiscuss[\\/]+drafts[\\/]+[a-f0-9]+[\\/]+[a-f0-9]+[\\/][^\r\n{}]+}$/;

/** Strip a leaked `write_file` closing parameter fragment targeting the drafts directory from a finished agy reply. */
export function strip_agy_write_tail(text) {
  const trimmed = String(text ?? '').trim();
  const cleaned = trimmed.replace(AGY_WRITE_FILE_TAIL, '');
  return cleaned === trimmed ? trimmed : cleaned.trim();
}

/**
 * What agy's stream events say the agent is doing and which tool it starts. agy streams a response in deltas, so its
 * text is collected per step in `responses` and returned as a note when the step ends.
 */
const events = {
  phase(event) {
    if (event.event === 'init') return 'thinking';
    const step = event.step_update;
    if (!step) return '';
    if (step.step_type === 'agent_response' && step.state === 'ACTIVE') return 'writing';
    if (step.step_type !== 'tool' || ['DONE', 'ERROR'].includes(step.state)) return 'thinking';
    return step.tool_name === 'run_command' ? 'command' : EDIT_TOOLS.test(step.tool_name || '') ? 'editing' : 'tool';
  },
  tool(event) {
    const step = event.step_update;
    return step?.step_type === 'tool' && !['DONE', 'ERROR'].includes(step.state) ? String(step.tool_name || '') : '';
  },
  note(event, responses = new Map()) {
    const step = event.step_update;
    if (step?.step_type !== 'agent_response') return '';
    responses.set(step.step_index, (responses.get(step.step_index) || '') + (step.text_delta || ''));
    if (step.state === 'ACTIVE') return '';
    const text = strip_agy_write_tail(responses.get(step.step_index));
    responses.delete(step.step_index);
    return text;
  },
  // A finished file tool names its file (agy 1.5.x: write_file / edit_file with `Path`); a command that writes claims the
  // paths it names, as for Claude. Without this the card could not tell agy's own edits from others' (user 2026-11-17).
  edits(event) {
    const step = event.step_update;
    if (step?.step_type !== 'tool' || step.state !== 'DONE') return [];
    const info = step.tool_info || {};
    if (info.error) return [];
    const parameters = info.parameters || {};
    if (step.tool_name === 'run_command') {
      // agy marks a non-zero or silently refused command step DONE without tool_info.error; only exit code 0 in output ran cleanly.
      const exit = String(info.output || '').match(/^Command exited with code (\d+)\./m);
      if (!info.output || (exit && Number(exit[1]) !== 0)) return [];
      return shell_written_paths(parameters.CommandLine);
    }
    if (!EDIT_TOOLS.test(step.tool_name || '')) return [];
    const path = parameters.Path ?? parameters.AbsolutePath ?? parameters.TargetFile;
    return typeof path === 'string' && path ? [path] : [];
  },
  timed_detail: true,
  detail: agy_detail,
};

/**
 * One agy stream event as execution-detail entries keyed by step: a response grows by its text deltas, a tool step
 * shows its main parameter and, once finished, its output or error.
 */
function agy_detail(event) {
  if (event.event === 'result' && event.result?.status === 'ERROR') return [{ kind: 'error', body: String(event.result.error || '本轮失败') }];
  const step = event.step_update;
  if (!step) return [];
  const id = `step-${step.step_index}`;
  if (step.step_type === 'agent_response') return step.text_delta ? [{ id, kind: 'message', append: step.text_delta }] : [];
  if (step.step_type !== 'tool') return [];
  const parameters = step.tool_info?.parameters || {};
  const subject = parameters.CommandLine ?? parameters.Path ?? parameters.AbsolutePath ?? parameters.TargetFile ?? Object.values(parameters).find(value => typeof value === 'string');
  const finished = ['DONE', 'ERROR'].includes(step.state);
  const chunks = parameters.ReplacementChunks ?? [parameters];
  const diff = Array.isArray(chunks) && EDIT_TOOLS.test(step.tool_name || '') ? chunks.flatMap(chunk =>
    [[chunk?.TargetContent, '-'], [chunk?.ReplacementContent ?? chunk?.CodeContent, '+']]
      .flatMap(([text, prefix]) => typeof text === 'string' && text ? text.split(/\r?\n/).map(line => prefix + line) : [])
  ).join('\n') : '';
  const output = step.tool_info?.error?.message ?? step.tool_info?.output;
  return [{ id, kind: step.tool_name === 'run_command' ? 'command' : EDIT_TOOLS.test(step.tool_name || '') ? 'edit' : 'tool',
    tool: step.tool_name,
    title: String(subject ?? ''),
    state: step.state === 'ERROR' ? 'failed' : finished ? 'done' : 'running',
    body: [EDIT_TOOLS.test(step.tool_name || '') && diff, finished && output].filter(Boolean).join('\n') || undefined }];
}

/** Where agy keeps one conversation database, or '' when this machine has none by that ID. */
export function session_path(session_id, env = process.env, home = homedir()) {
  const file = join(home, '.gemini', 'antigravity-cli', 'conversations', `${session_id}.db`);
  return existsSync(file) ? file : '';
}

/**
 * Remove a conversation agy or the App stored under `root`: its database, artifact folder, annotations and implicit
 * context. The shared conversation summaries database is reported as kept.
 */
/** Every conversation agy or the App keeps under `root`, with the shared summaries; login and settings stay. */
export function conversation_history(root) {
  return ['conversations', 'brain', 'annotations', 'implicit', 'presence', 'history.jsonl', 'conversation_summaries.db', 'conversation_summaries.db-wal',
    'conversation_summaries.db-shm', 'agyhub_summaries_proto.pb', 'jetbox_summaries_proto.pb'].map(name => join(root, name));
}

export function remove_conversation(root, session_id) {
  const database = join(root, 'conversations', `${session_id}.db`);
  const removed = remove_session_files([database, `${database}-wal`, `${database}-shm`, join(root, 'brain', session_id),
    join(root, 'annotations', `${session_id}.pbtxt`), join(root, 'implicit', `${session_id}.pb`), join(root, 'presence', `${session_id}.lock`)]);
  return { removed, kept: ['shared_stores'] };
}

/** Whether agy stored a conversation by that ID on this machine. */
export function session_exists(session_id, { env = process.env, home = homedir() } = {}) {
  return Boolean(session_id && session_path(session_id, env, home));
}

/** Each field of one protobuf message as `[field, value]`: a number for a varint, bytes for a length-delimited value. */
function* proto_fields(bytes) {
  let at = 0;
  const varint = () => {
    let value = 0, scale = 1, byte;
    do { byte = bytes[at++]; value += (byte & 127) * scale; scale *= 128; } while (byte & 128 && at < bytes.length);
    return value;
  };
  while (at < bytes.length) {
    const key = varint(), wire = key % 8, field = Math.floor(key / 8);
    if (wire === 0) yield [field, varint()];
    else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else if (wire === 2) { const length = varint(); yield [field, bytes.subarray(at, at + length)]; at += length; }
    else return;
  }
}

/** The first value at a field path through nested protobuf messages, or null. */
function proto_value(bytes, ...path) {
  let value = bytes;
  for (const wanted of path) {
    if (!(value instanceof Uint8Array)) return null;
    let found = null;
    for (const [field, item] of proto_fields(value)) if (field === wanted) { found = item; break; }
    if (found === null) return null;
    value = found;
  }
  return value;
}

/**
 * The conversations the owner started in agy, from agy's own index (`conversation_summaries.db`, read on agy 1.5.9; not an
 * official interface): only top-level CLI ones whose database is still here. Those this tool made for room members sit in
 * the hidden `outside-of-project` and are left out: their directories are not recorded, and resumed they would lose
 * the room rules they were made with.
 */
function agy_conversations(home) {
  const root = join(home, '.gemini', 'antigravity-cli');
  const index = join(root, 'conversation_summaries.db');
  if (!existsSync(index)) return [];
  const db = new DatabaseSync(index, { readOnly: true });
  let rows;
  try {
    rows = db.prepare(`SELECT conversation_id id, title, preview, workspace_uris workspaces FROM conversation_summaries
      WHERE app_data_dir='antigravity-cli' AND nesting_depth=0 AND parent_conversation_id='' AND agent_name='' AND project_id!=?`).all(AGY_OUTSIDE_PROJECT);
  } finally { db.close(); }
  const conversations = [];
  for (const row of rows) {
    const file = join(root, 'conversations', `${row.id}.db`);
    let info, cwd = '';
    try { info = statSync(file); } catch { continue; }
    // agy lists the conversation's folders in name order without marking where it started; the first stands for it.
    try { cwd = fileURLToPath(JSON.parse(row.workspaces)[0] || ''); } catch { /* No folder recorded. */ }
    conversations.push({ file, id: row.id, title: prompt_title(row.title || row.preview), cwd, updated_at: info.mtime.toISOString(), size: info.size });
  }
  return conversations.sort((left, right) => right.updated_at.localeCompare(left.updated_at));
}

/** One page of the owner's agy conversations, newest first; `cwd` keeps one directory's. */
function list_sessions({ cwd = '', env = process.env, home = homedir(), ...page } = {}) {
  const accept = found => (!cwd || same_path(found, cwd)) && (!page.accept || page.accept(found));
  return page_sessions(agy_conversations(home), ({ file, ...conversation }) => conversation, { ...page, accept });
}

/** The last prompts and replies of one agy conversation: user input steps (type 14) and agent replies (type 15). */
function preview_session(session_id, { env = process.env, home = homedir() } = {}) {
  const found = agy_conversations(home).find(conversation => conversation.id === session_id);
  if (!found) throw new Error(`本机找不到可续接的 agy 会话 ${session_id}`);
  const db = new DatabaseSync(found.file, { readOnly: true });
  let rows;
  try { rows = db.prepare('SELECT step_type,step_payload FROM steps WHERE step_type IN (14,15) ORDER BY idx DESC LIMIT ?').all(PREVIEW_STEP_LIMIT); }
  finally { db.close(); }
  const messages = rows.reverse().map(({ step_type, step_payload }) => {
    const payload = Buffer.from(step_payload || []);
    const text = Buffer.from(proto_value(payload, ...(step_type === 14 ? [19, 2] : [20, 1])) || []).toString('utf8').trim();
    const seconds = proto_value(payload, 5, 1, 1);
    return text ? { role: step_type === 14 ? 'user' : 'assistant', text, at: typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : '' } : null;
  }).filter(Boolean);
  const { file, ...described } = found;
  return { ...described, ...trim_preview(messages, rows.length === PREVIEW_STEP_LIMIT) };
}

/** Copy the conversation database under a new ID, without the steps from the first marked one on. */
async function branch(profile, session_id, markers, { always, home }) {
  return with_agy_slot_lock(session_id, () => with_agy_launch_gate(() => {
    const file = session_path(session_id, process.env, home);
    if (!file) throw new Error(`本机找不到 agy 会话 ${session_id}`);
    const encoded = markers.map(marker => Buffer.from(marker, 'utf8'));
    const source = new DatabaseSync(file, { readOnly: true });
    const target = join(file, '..', `${randomUUID()}.db`);
    let cut;
    try {
      // The prompt is stored inside the step's protobuf payload, as UTF-8 text.
      cut = source.prepare('SELECT idx,step_payload FROM steps ORDER BY idx').all()
        .find(row => row.step_payload && encoded.some(marker => Buffer.from(row.step_payload).includes(marker)))?.idx;
      if (cut === undefined && !always) return null;
      if (cut === 0) return { session_id: '' };
      source.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
    } finally { source.close(); }
    const id = target.slice(-39, -3);
    const copy = new DatabaseSync(target);
    try {
      if (cut !== undefined) copy.prepare('DELETE FROM steps WHERE idx>=?').run(cut);
      trim_dangling_tail_steps(copy);
      copy.prepare('UPDATE trajectory_meta SET cascade_id=?').run(id);
    } finally { copy.close(); }
    return { session_id: id };
  }));
}

/** The model string after agy's model tag in one protobuf blob. */
function agy_model(blob) {
  const bytes = Buffer.from(blob);
  for (let at = bytes.indexOf(Buffer.from(AGY_MODEL_TAG)); at >= 0; at = bytes.indexOf(Buffer.from(AGY_MODEL_TAG), at + 1)) {
    const length = bytes[at + 2], text = bytes.subarray(at + 3, at + 3 + length).toString('latin1');
    if (length && text.length === length && MODEL_PATTERN.test(text)) return text;
  }
  return '';
}

/** The model a conversation last ran with, from its database; agy names the effort inside the model ID (gemini-…-medium). */
export function session_settings(session_id, { env = process.env, home = homedir() } = {}) {
  return database_settings(session_path(session_id, env, home));
}

/** The model a conversation database last ran with; agy and the Antigravity App store it alike. */
export function database_settings(file) {
  if (!file) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const { data } of db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 5').all()) {
      const model = data ? agy_model(data) : '';
      if (model) return { model, effort: '' };
    }
  } finally { db.close(); }
  return null;
}

/**
 * The context tokens a conversation database recorded on its latest model call, from `gen_metadata`
 * (`ChatModelMetadata.chat_start_metadata.context_window_metadata`: field 1.9.10.1 `estimated_tokens_used`,
 * 1.9.10.4 `max_context_tokens`; agy 1.5.18, shared with the Antigravity App).
 */
export function database_usage(file) {
  if (!file) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
    if (!row?.data) return null;
    const payload = Buffer.from(row.data);
    const used = proto_value(payload, 1, 9, 10, 1);
    const window = proto_value(payload, 1, 9, 10, 4);
    if (typeof used === 'number' && used > 0) {
      return { context: { used, window: typeof window === 'number' && window > 0 ? window : 0 } };
    }
  } finally { db.close(); }
  return null;
}

/**
 * Context and turn token usage from an agy stream-json process log:
 * - `context.used`: `input_tokens + cache_read_tokens` of the last finished `agent_response` step (`window: 0`).
 * - `turn`: `result.usage` when present (agy sums all model calls of the turn there), else the sum of every finished
 *   `agent_response` step's `usage` (`input_tokens`, `cache_read_tokens`, `output_tokens`; agy reports no `cache_write`).
 */
function log_usage(log_path) {
  if (!log_path || !existsSync(log_path)) return null;
  let used = 0, result_turn = null;
  const step_sum = { input: 0, cache_read: 0, cache_write: 0, output: 0 };
  let has_steps = false;
  for (const line of readFileSync(log_path, 'utf8').split(/\r?\n/)) {
    const entry = json_line(line);
    if (!entry) continue;
    const step = entry.step_update;
    if (step?.step_type === 'agent_response' && step.state === 'DONE' && step.usage) {
      const input = Number(step.usage.input_tokens) || 0;
      const cache_read = Number(step.usage.cache_read_tokens) || 0;
      const output = Number(step.usage.output_tokens) || 0;
      if (input + cache_read > 0) used = input + cache_read;
      if (input + cache_read + output > 0) {
        step_sum.input += input;
        step_sum.cache_read += cache_read;
        step_sum.output += output;
        has_steps = true;
      }
    }
    if (entry.event === 'result' && entry.result?.usage) {
      const u = entry.result.usage;
      const input = Number(u.input_tokens ?? u.inputTokens) || 0;
      const cache_read = Number(u.cache_read_tokens ?? u.cachedReadTokens) || 0;
      const output = Number(u.output_tokens ?? u.outputTokens) || 0;
      if (input + cache_read + output > 0) {
        result_turn = { input, cache_read, cache_write: 0, output };
      }
    }
  }
  const context = used > 0 ? { used, window: 0 } : null;
  const turn = result_turn || (has_steps ? step_sum : null);
  return context || turn ? { ...(context && { context }), ...(turn && { turn }) } : null;
}

/** Context usage of one agy session after a turn: its database first for context, plus its stream-json log for turn totals. */
export function session_usage(session_id, { log_path = '', env = process.env, home = homedir() } = {}) {
  let from_db = null, from_log = null;
  try { from_db = database_usage(session_path(session_id, env, home)); } catch { /* Fall back to the turn's stream-json log. */ }
  try { from_log = log_usage(log_path); } catch { /* Ignore unreadable log. */ }
  const context = from_db?.context || from_log?.context;
  const turn = from_log?.turn;
  return context || turn ? { ...(context && { context }), ...(turn && { turn }) } : null;
}

/** Normalize agy's `/usage` command data (`groups[].buckets[]`) into adapter quota windows (agy 1.5.18). */
function parse_agy_quota(data) {
  const windows = [];
  for (const group of Array.isArray(data?.groups) ? data.groups : []) {
    const group_name = typeof group?.name === 'string' ? group.name : '';
    // agy names the group's models by display name ("Gemini 4 Neon, Claude Opus 5.5"); as ID prefixes they let the page
    // show the group of the model a member uses (`gemini-4-neon-high`, `claude-opus-5-5`).
    const listed = /:\s*(.+)$/.exec(typeof group?.description === 'string' ? group.description : '')?.[1] || '';
    const models = listed.split(',').map(name => name.trim().toLowerCase().replace(/[\s.]+/g, '-')).filter(Boolean);
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const remaining = Number(bucket?.remaining_fraction);
      if (!Number.isFinite(remaining)) continue;
      const kind = bucket.window === '5h' ? 'five_hour' : bucket.window === 'weekly' ? 'seven_day' : 'other';
      const minutes = bucket.window === '5h' ? 300 : bucket.window === 'weekly' ? 10080 : 0;
      const parsed = Date.parse(String(bucket.reset_time || ''));
      const resets_at = Number.isFinite(parsed) && parsed > 0 && !/^1970-/.test(String(bucket.reset_time || ''))
        ? Math.floor(parsed / 1000) : 0;
      windows.push({ kind, minutes, used: 1 - remaining, resets_at, group: group_name, models });
    }
  }
  return windows.length ? { windows } : null;
}

/**
 * A refused `/usage` (`{"status":"ERROR","error":…}`) that says the account is signed out, worded as agy's turns say it
 * (`agy_failure_class`), gives `{signed_out: true}`; any other refusal, a sign-in page that timed out among them, gives
 * null. A spent quota is not a refusal: `/usage` still lists it (weekly `remaining_fraction: 0`, 1.5.x, 2026-12-10).
 */
export function agy_usage_failure(reason) {
  const { failure_class, restartable } = agy_failure_class(reason);
  return failure_class === 'auth' && !restartable ? { signed_out: true } : null;
}

/** agy's native slash commands (`/model`, `/usage`) return structured JSON in print mode without an agent turn. */
function slash_command(profile, command, options = {}) {
  const args = ['-p', `/${command}`, '--output-format', 'json'];
  const catalog_options = options.spawn_process && !options.spawn ? { ...options, spawn: options.spawn_process } : options;
  return query_catalog(profile, args, (send, finish) => ({ start: () => {}, line: line => {
    const reply = json_line(line), data = reply?.command?.data;
    if (command === 'usage' && reply?.status === 'ERROR' && typeof reply.error === 'string') {
      const failed = agy_usage_failure(reply.error);
      if (failed) finish(null, failed);
      return;
    }
    if (reply?.status !== 'SUCCESS' || reply.command?.name !== command || !data) return;
    if (command === 'model') finish(null, { model: MODEL_PATTERN.test(data.id || '') ? data.id : '', effort: typeof data.effort === 'string' ? data.effort : '' });
    if (command === 'usage') finish(null, parse_agy_quota(data));
  } }), { ...catalog_options, env: agy_environment(catalog_options.env) });
}

// Every agy run may refresh its sign-in, and a refresh meeting a network drop opens the Google sign-in page in a browser
// (2026-11-05, see default-model caching). `/usage` is asked only after an agy member's turn (user #17254), and after a
// failure (often a sign-in page waiting) not again for this long.
const QUOTA_FAILED_MS = 6 * 3600_000;
// Kept per process launcher, so a test's fake agy and the real one never share a reading.
const quota_reads = new WeakMap();
const real_launcher = {};

/** Read agy's account quota windows (`5h` and `weekly` per model group) via `agy -p /usage --output-format json`. */
async function quota(profile, options = {}) {
  if (!isAbsolute(profile?.executable || '')) return null;
  const launcher = options.spawn_process || options.spawn || real_launcher;
  if (!quota_reads.has(launcher)) quota_reads.set(launcher, new Map());
  const reads = quota_reads.get(launcher), last = reads.get(profile.executable);
  // After a failure nothing is asked until the wait ends. A read under way counts as one: several agy members may finish
  // at once, and before this each started its own agy, one sign-in page each (#17252).
  if (last && (last.pending || (!last.ok && Date.now() - last.at < QUOTA_FAILED_MS))) return null;
  reads.set(profile.executable, { at: Date.now(), ok: false, pending: true });
  let value = null;
  try { value = await slash_command(profile, 'usage', options); }
  catch { value = null; }
  reads.set(profile.executable, { at: Date.now(), ok: Boolean(value) });
  return value;
}

/** `agy models` prints tab-separated ids and labels. */
function models(profile, options) {
  return query_catalog(profile, ['models'], () => {
    const list = [];
    return { start: () => {}, complete: () => list, line: line => {
      const fields = line.trim().split(/\t+| {2,}/);
      if (fields.length >= 2) list.push(model_entry(fields[0], fields.slice(1).join(' ')));
    } };
  }, { ...options, env: agy_environment(options?.env) });
}

/** What agy runs with when the card leaves model or effort empty, from its native /model. */
async function defaults(profile, options = {}) {
  if (!isAbsolute(profile.executable || '')) return { model: '', effort: '' };
  try { return await slash_command(profile, 'model', options); }
  catch { return { model: '', effort: '' }; }
}

/** The model chosen in agy's own settings; when it changes, a cached default is stale. Permission rules in the same file are ignored. */
function defaults_stamp(profile, user_home = homedir()) {
  return String(read_json(join(user_home, '.gemini', 'antigravity-cli', 'settings.json')).model || '');
}

/**
 * Whether another agy process has this conversation open: while it does, agy holds an exclusive lock on
 * presence/<id>.lock, and reading the locked byte fails. Only Windows enforces that lock, so elsewhere this says false.
 */
export function conversation_open_elsewhere(session_id, user_home = homedir()) {
  let descriptor;
  try { descriptor = openSync(join(user_home, '.gemini', 'antigravity-cli', 'presence', `${session_id}.lock`), 'r'); }
  catch { return false; }
  try { readSync(descriptor, Buffer.alloc(1), 0, 1, 0); return false; }
  catch (error) { return error.code === 'EBUSY'; }
  finally { closeSync(descriptor); }
}

/** Count only running time, pausing while an owner approval prompt is pending. */
function active_timeout(callback, remaining, paused = false) {
  let timer, started;
  function resume() {
    if (timer != null) return;
    started = Date.now();
    timer = setTimeout(callback, remaining);
  }
  function pause() {
    if (timer == null) return;
    clearTimeout(timer);
    timer = null;
    remaining = Math.max(0, remaining - (Date.now() - started));
  }
  if (!paused) resume();
  return { pause, resume };
}

/** Extract the raw tool input object from an ACP `session/request_permission` toolCall payload. */
function acp_permission_input(call) {
  const raw = call?.rawInput ?? call?.args ?? call?.input;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return typeof call?.title === 'string' && call.title ? { title: call.title } : {};
}

/** Format an ACP permission request for the room approval card; never offer a truncated shell command. */
function acp_approval_preview(tool, call) {
  const serialized = JSON.stringify(acp_permission_input(call));
  if ([...serialized].length <= AGY_APPROVAL_SUBJECT_LIMIT) return serialized;
  const is_command = call?.kind === 'execute' || AGY_ACP_SHELL_TOOLS.test(String(tool || ''));
  if (is_command) return null;
  return `${[...serialized].slice(0, AGY_APPROVAL_SUBJECT_LIMIT - 1).join('')}…`;
}

/** Extract file targets referenced by an ACP `session/request_permission` toolCall, including shell write targets. */
function acp_permission_targets(tool, call) {
  const targets = new Set();
  const add = value => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text) targets.add(text);
  };
  for (const loc of Array.isArray(call?.locations) ? call.locations : []) {
    add(loc?.path || loc?.uri);
  }
  for (const item of Array.isArray(call?.content) ? call.content : []) {
    if (item?.type === 'diff') add(item.path);
  }
  const input = acp_permission_input(call);
  for (const key of ['Path', 'AbsolutePath', 'TargetFile', 'file_path', 'filePath', 'path', 'notebook_path', 'destination', 'dest']) {
    add(input[key]);
  }
  const is_command = call?.kind === 'execute' || AGY_ACP_SHELL_TOOLS.test(String(tool || ''));
  if (is_command) {
    const command = String(input.CommandLine ?? input.command ?? input.cmd ?? '');
    if (command) {
      for (const path of shell_written_paths(command)) add(path);
      const normalized = command.replace(/"([A-Za-z]:\\[^"]*)"/g, (_, path) => `"${path.replaceAll('\\', '/')}"`);
      if (normalized !== command) {
        for (const path of shell_written_paths(normalized)) add(path);
      }
    }
  }
  return [...targets];
}

/** Whether an ACP permission request touches a hard-protected credential or read-only ceiling path that must never prompt. */
function acp_hits_protected_path(tool, call, cwd, credential_roots, denied_write_roots) {
  const targets = acp_permission_targets(tool, call).map(raw => canonical_target_path(raw, cwd)).filter(Boolean);
  if (!targets.length) return false;
  const is_read = (call?.kind === 'read' || call?.kind === 'search' || /^(?:read_file|view_file|grep_search|find_by_name|list_dir)$/i.test(String(tool || '')))
    && !EDIT_TOOLS.test(String(tool || '')) && call?.kind !== 'edit' && call?.kind !== 'delete';
  for (const target of targets) {
    const base = basename(target).toLowerCase();
    if (base.endsWith('.access.json') || base === 'access.json' && credential_roots.some(root => within_directory(root, target))) {
      return true;
    }
    if (credential_roots.some(root => within_directory(root, target))) return true;
    if (!is_read && denied_write_roots.some(root => within_directory(root, target))) return true;
  }
  return false;
}

/** Deliver one `agy acp` turn when `on_exceed === 'ask'`, bridging `session/request_permission` to the room owner. */
async function deliver_acp(config, binding, task, spawn_process, user_home, permission) {
  if (binding.session_id) {
    try { bind_access(task.access_path, binding.session_id); }
    catch (error) { throw not_sent(error); }
  }
  let project, cwd, added, cli_dir_name;
  try {
    project = prepare_agy_project(config, binding, task, user_home, permission);
    cwd = launch_directory(config, task);
    const extra = project.directories.filter(directory => !same_path(directory, cwd));
    added = unique_paths([task.member_directory, task.draft_directory, ...(task.skill_directories || []), ...extra,
      task.knowledge_directory, ...agy_skill_directories(user_home), ...(task.attachment_directories || [])]);
    cli_dir_name = agy_acp_cli_dir(task.directory, project.key);
    const cli_dir_path = join(user_home, '.gemini', 'antigravity-cli', cli_dir_name);
    mkdirSync(cli_dir_path, { recursive: true });
    atomic_json(join(cli_dir_path, 'settings.json'), {
      permissions: project.grants,
      trustedWorkspaces: unique_paths([cwd, ...added]),
    });
  } catch (error) { throw not_sent(error); }

  if (task.before_model_start) {
    try { await task.before_model_start(); }
    catch (error) { throw not_sent(error); }
  }

  const log_path = resolve(task.directory, `${antigravity_cli.id}-${task.id}.log`);
  const approval_timeout_ms = Number(task.approval_timeout_ms) > 0 ? Number(task.approval_timeout_ms) : AGY_APPROVAL_TIMEOUT_MS;
  const max_run_ms = cli_max_run_ms();
  track_edits(antigravity_cli, task);
  task.on_diagnostic?.({ timeout_limits: { total_ms: max_run_ms } });

  let client, timed_out = false, stopped = false, settled = false, sign_in_abandoned = false;
  let denial_settled_in_turn = false;
  const pending_ids = new Set();
  const raw_inputs = new Map();

  const finish_failure = (reason, details = {}) => {
    if (settled) return;
    settled = true;
    limit_timer.pause();
    void client?.close();
    task.on_failure(reason, details);
  };

  const limit_timer = active_timeout(() => {
    timed_out = true;
    task.on_diagnostic?.({ timeout_kind: 'total' });
    finish_failure(cli_timeout_reason(max_run_ms), { retryable: false });
  }, max_run_ms);

  const set_waiting = waiting => {
    if (waiting) limit_timer.pause();
    else if (!settled) limit_timer.resume();
  };

  const watch_sign_in = text => {
    if (settled || sign_in_abandoned || !AGY_SIGN_IN_PROMPT.test(String(text || ''))) return;
    sign_in_abandoned = true;
    const classified = agy_failure_class(AGY_SIGN_IN_STOPPED);
    finish_failure(AGY_SIGN_IN_STOPPED, {
      not_started: !client?.session_id,
      ...(classified.failure_class ? { retryable: false } : {}),
      ...classified,
    });
  };

  const acp_args = ['acp', `--cli_dir_name=${cli_dir_name}`, ...added.flatMap(directory => ['--add-dir', directory])];
  const acp_env = { ...soffice_env(agy_environment(process.env)), DISCUSS_ACCESS_FILE: task.access_path };

  const credential_roots = unique_paths([
    ...agy_service_credential_paths(task, user_home),
    task.directory,
  ]).map(path => canonical_target_path(path, cwd)).filter(Boolean);
  const denied_write_roots = unique_paths(project.denied_paths || [])
    .map(path => canonical_target_path(path, cwd)).filter(Boolean);

  client = new AcpClient({
    executable: config.executable,
    args: acp_args,
    cwd,
    env: acp_env,
    spawn_process,
    log_path,
    approval_timeout_ms,
    on_process: child => {
      const kill = child.kill.bind(child);
      child.kill = (...kill_args) => {
        if (!settled) stopped = true;
        limit_timer.pause();
        return kill(...kill_args);
      };
      task.on_process(child);
    },
    on_binding: session_id => {
      project.bind(session_id);
      bind_access(task.access_path, session_id);
      task.on_binding(session_id);
    },
    on_output: (path, chunk) => task.on_output(path, chunk),
    on_activity: (phase, tool, call) => task.on_activity?.(phase, tool, call),
    on_note: text => {
      const cleaned = strip_agy_write_tail(text);
      if (cleaned) task.on_note?.(cleaned);
    },
    on_edits: edits => task.on_edits?.(edits),
    on_stderr: text => {
      task.on_output(log_path, `${JSON.stringify({ type: 'codiscuss.stderr', text })}\n`);
      watch_sign_in(text);
    },
    on_stdout_line: line => {
      task.on_output(log_path, `${line}\n`);
      watch_sign_in(line);
    },
    on_approval: event => {
      if (event.kind === 'approval_requested') {
        const meta = raw_inputs.get(event.request_id) || {};
        raw_inputs.delete(event.request_id);
        if (acp_hits_protected_path(event.tool, meta.toolCall, cwd, credential_roots, denied_write_roots)) {
          denial_settled_in_turn = true;
          client.approve(event.request_id, 'deny');
          return;
        }
        const command = acp_approval_preview(event.tool, meta.toolCall);
        if (command === null) {
          denial_settled_in_turn = true;
          client.approve(event.request_id, 'deny');
          return;
        }
        pending_ids.add(event.request_id);
        if (pending_ids.size === 1) set_waiting(true);
        task.on_approval({
          kind: 'approval_requested',
          request_id: event.request_id,
          tool: event.tool,
          command,
          expires_at: event.expires_at,
        });
        return;
      }
      if (event.kind === 'approval_resolved') {
        if (!pending_ids.delete(event.request_id)) return;
        if (!pending_ids.size) set_waiting(false);
        if (event.status === 'denied' || event.status === 'expired') denial_settled_in_turn = true;
        task.on_approval({
          kind: 'approval_resolved',
          request_id: event.request_id,
          status: event.status,
        });
      }
    },
  });

  // Capture raw `toolCall` arguments before AcpInteractionManager summarizes them, keyed to the next allocated request_id.
  const orig_handle_permission = client.interactions.handle_permission.bind(client.interactions);
  client.interactions.handle_permission = (rpc_id, params) => {
    const before = new Set(client.interactions.pending.keys());
    const orig_notify = client.interactions.on_approval;
    client.interactions.on_approval = ev => {
      if (ev.kind === 'approval_requested' && !before.has(ev.request_id)) {
        raw_inputs.set(ev.request_id, { toolCall: params?.toolCall });
      }
      return orig_notify?.(ev);
    };
    try { return orig_handle_permission(rpc_id, params); }
    finally { client.interactions.on_approval = orig_notify; }
  };

  let opened;
  try {
    await client.initialize();
    opened = await client.open_session({
      kind: binding.session_id ? 'resume' : 'new',
      ...(binding.session_id ? { session_id: binding.session_id } : {}),
      cwd,
      additional_directories: added.filter(directory => !same_path(directory, cwd)),
    });
    await client.set_mode('accept-edits');
    if (config.model) {
      await client.send_request('session/set_model', { sessionId: opened.session_id, modelId: config.model });
    }
  } catch (error) {
    limit_timer.pause();
    await client.close();
    if (sign_in_abandoned || timed_out) return { session_id: binding.session_id || '', status: 'accepted', capabilities: adapter_capabilities(antigravity_cli.id).delivery };
    const reason = `Antigravity CLI ERROR：${error.message}`;
    const classified = agy_failure_class(`${reason} ${error.diagnostic || ''}`);
    const failure = Object.assign(new Error(reason), classified.failure_class ? { failure_class: classified.failure_class } : {});
    throw not_sent(failure);
  }

  const accumulate_usage = (totals, usage) => {
    if (!usage) return;
    totals.input_tokens += Number(usage.inputTokens ?? usage.input_tokens) || 0;
    totals.output_tokens += Number(usage.outputTokens ?? usage.output_tokens) || 0;
    totals.cache_read_tokens += Number(usage.cachedReadTokens ?? usage.cache_read_tokens) || 0;
    totals.thinking_tokens += Number(usage.thoughtTokens ?? usage.thinking_tokens) || 0;
    totals.total_tokens += Number(usage.totalTokens ?? usage.total_tokens) || 0;
  };

  void (async () => {
    const usage_totals = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, thinking_tokens: 0, total_tokens: 0 };
    try {
      denial_settled_in_turn = false;
      let turn = await client.prompt(task.prompt, { images: task.images });
      accumulate_usage(usage_totals, turn.usage);
      // agy acp 1.6.0 ends the active `session/prompt` immediately with empty text after a `reject_once` tool denial;
      // send one continuation prompt in the same live ACP session so the model receives the refusal and completes the turn.
      if (!stopped && !timed_out && !settled && denial_settled_in_turn && !turn.text) {
        denial_settled_in_turn = false;
        turn = await client.prompt(AGY_POST_DENIAL_PROMPT);
        accumulate_usage(usage_totals, turn.usage);
      }
      if (settled || timed_out) return;
      settled = true;
      limit_timer.pause();
      if (usage_totals.input_tokens + usage_totals.cache_read_tokens + usage_totals.output_tokens > 0) {
        task.on_output(log_path, `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: opened.session_id, usage: usage_totals } })}\n`);
      }
      try { await client.close_session(); } catch { /* Best-effort session teardown before transport close. */ }
      await client.close();
      if (!stopped) task.on_exit?.();
    } catch (error) {
      if (settled || timed_out || sign_in_abandoned) return;
      settled = true;
      limit_timer.pause();
      await client.close();
      if (stopped) {
        task.on_failure(`Antigravity CLI 被停止：${error.message}`);
        return;
      }
      const raw_reason = error.diagnostic ? `${error.message} (${error.diagnostic.trim()})` : error.message;
      const reason = `Antigravity CLI ERROR：${raw_reason}`;
      const classified = agy_failure_class(raw_reason);
      task.on_failure(reason, { ...(classified.failure_class ? { retryable: false } : {}), ...classified });
    }
  })();

  return {
    session_id: opened.session_id,
    status: 'accepted',
    capabilities: adapter_capabilities(antigravity_cli.id).delivery,
    approve: (request_id, decision) => client.approve(request_id, decision),
  };
}

/**
 * Deliver one turn, except into a conversation the user has open in an agy terminal: that window keeps its own copy
 * and its next write drops a turn run from outside, so a room task or a private chat line is refused before anything
 * runs and the runner reports why (tested on agy 1.5.2).
 */
function deliver(config, binding, task, spawn_process, user_home = homedir()) {
  if (binding.session_id && conversation_open_elsewhere(binding.session_id, user_home)) {
    throw not_sent(new Error('这个会话正在你的 agy 终端里打开，外部写入会被终端覆盖；请先关闭终端，或直接在终端里继续'));
  }
  const agy_permission = task.translate_permissions?.() ?? permissions(config, { ...task, user_home });
  if (agy_permission.approval_enabled) {
    return deliver_acp(config, binding, task, spawn_process, user_home, agy_permission);
  }
  const { isolated_home } = agy_permission;
  if (isolated_home && task.lending && !task.lending.home_dir) {
    // Mutate the lending reference read by deliver_task's with_lending_environment closure so USERPROFILE/HOME are redirected.
    task.lending.home_dir = isolated_home;
  }
  const wrapped_spawn = isolated_home
    ? (command, args, options = {}) => spawn_process(command, args, {
      ...options,
      env: agy_environment(options.env || process.env, { isolated_home }),
    })
    : spawn_process;
  return cli_delivery(antigravity_cli, config, binding, { ...task, agy_permission }, wrapped_spawn, user_home);
}

/**
 * Back up and remove legacy CoDiscuss-created blank project files from `~/.gemini/config/projects/`; user projects,
 * `outside-of-project`, `default-cli-project` and any project bound to an installed Sidecar are never touched.
 */
export function sweep_legacy_agy_projects(service_home, user_home = homedir()) {
  const root = join(user_home, '.gemini', 'config'), projects = join(root, 'projects');
  if (!existsSync(projects)) return 0;
  const sidecars = Object.values(read_json(join(root, 'config.json')).sidecars || {});
  const pinned = new Set(sidecars.map(item => item?.projectId).filter(Boolean));
  const targets = readdirSync(projects).filter(file => /^[a-f0-9-]{36}\.json$/.test(file)).filter(file => {
    const data = read_json(join(projects, file));
    return data.id === file.slice(0, -5) && !pinned.has(data.id)
      && /^(?:CoDiscuss(?: · |$)|codiscuss-(?:[0-9a-f]{12}|verification)$)/.test(String(data.name || ''));
  });
  if (!targets.length) return 0;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');
  const backup = join(service_home, 'backups', `antigravity-projects-${stamp}`);
  mkdirSync(backup, { recursive: true });
  let removed = 0;
  try {
    for (const file of targets) {
      copyFileSync(join(projects, file), join(backup, file));
      rmSync(join(projects, file));
      removed += 1;
    }
  } catch (error) {
    if (!removed) rmSync(backup, { recursive: true, force: true });
    throw error;
  }
  return removed;
}

// Signed out or the account switched (room #3203: "Eligibility check failed: UNAUTHENTICATED (401)"; the sign-in prompt
// timing out headless, "authentication failed or timed out"): only signing agy in again on this computer helps.
const AGY_SIGNED_OUT = /\bUNAUTHENTICATED\b|\bauthentication (?:failed|required|timed out)\b/i;
// agy also asks to sign in when it failed to load a stored sign-in on a flaky network, while the account still works
// (room 拾光咖啡App, execution #5258). No one signs in headless, so the prompt is not waited out (60 s): the process is
// stopped at once and started again before it is reported as `auth`.
const AGY_SIGN_IN_PROMPT = /\bAuthentication required\b/;
const AGY_SIGN_IN_STOPPED = 'Antigravity CLI ERROR：authentication required (sign-in prompt in a headless run, not waited for)';
const AGY_SIGN_IN_TIMED_OUT = /\bauthentication (?:required \(sign-in prompt|(?:failed or )?timed out\b)/i;
// Google rejects the request's exit IP ("FAILED_PRECONDITION (code 400): User location is not supported for the API use.",
// agy 1.5.21, rooms c564654b3fb2 / 329f56a7c3a3 / 5bb673233737): checking the local proxy helps, checking the session cannot.
const AGY_LOCATION_UNSUPPORTED = /\bUser location is not supported\b/i;

/** Stop agy as soon as it asks to sign in; see AGY_SIGN_IN_PROMPT. */
function abandon_sign_in(state, text) {
  if (AGY_SIGN_IN_PROMPT.test(text)) state.abandon = AGY_SIGN_IN_STOPPED;
}

/** Read agy's own structured diagnostic after stdout and stderr have been split into complete lines. */
function agy_error_line(state, line) {
  if (line.startsWith('AGY_ERROR: ')) state.retryable_error = json_line(line.slice('AGY_ERROR: '.length))?.retryable === true;
}

/**
 * How a failed agy turn is classified for the room (adapter contract `on_failure(reason, {failure_class, resets,
 * reset_at})`, as Claude's): a signed-out account is `auth` (`restartable` when it may be a sign-in that failed to
 * load, so the CLI framework starts it again at once first), an exhausted account quota `quota`. agy says when it resets as a duration from now
 * ("Individual quota reached. … Resets in 141h35m10s.", 1.5.x, room #3327): `reset_at` is now plus that duration in
 * Unix seconds, and `resets` the same moment as a local time, since the failure is shown long after. Anything else
 * stays unclassified.
 */
export function agy_failure_class(reason, now = new Date()) {
  if (AGY_SIGN_IN_TIMED_OUT.test(String(reason))) return { failure_class: 'auth', restartable: true };
  if (AGY_SIGNED_OUT.test(String(reason))) return { failure_class: 'auth' };
  if (AGY_LOCATION_UNSUPPORTED.test(String(reason))) return { failure_class: 'region_blocked' };
  if (!/\bquota reached\b/i.test(String(reason))) return {};
  const match = /\bResets in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i.exec(reason);
  const seconds = match ? (Number(match[1] || 0) * 3600) + (Number(match[2] || 0) * 60) + Number(match[3] || 0) : 0;
  if (!seconds) return { failure_class: 'quota' };
  const at = new Date(now.getTime() + seconds * 1000);
  return { failure_class: 'quota', resets: local_time(at), reset_at: Math.floor(at.getTime() / 1000) };
}

/** `YYYY-MM-DD HH:MM (UTC+hh:mm)` in this computer's time zone. */
function local_time(date) {
  const pad = value => String(value).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const zone = `UTC${offset >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} (${zone})`;
}

/** agy's behaviour; its static facts are in profiles.mjs. */

/** Locate the installed runtime and declare its shared copy. */
function installation(home, env, shared) {
  const program = installed_program(join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'), 'agy.exe', env);
  return { source: program, target: join(shared, 'agy.exe') };
}

export const antigravity_cli = {
  installation,
  login: { key: 'agy', methods: [
    { key: 'google', label: 'Google 账号登录', interactive: true, pty: true },
  ] },
  id: 'antigravity_cli', permissions, catalog_source: 'antigravity-cli',
  workspace_metadata: { files: ['GEMINI.md'], directories: ['.agents', '.agent', '.gemini'] },
  // A deleted room's session records and any legacy private agy projects are removed with it.
  cleanup: remove_agy_projects, sweep: sweep_legacy_agy_projects,
  deliver,
  invocation, lifecycle, events, recover_turn, recovery_log: true, on_stderr: abandon_sign_in, stderr_line: agy_stderr_line,
  failure_class(reason, state) {
    if (state.network_error === reason && state.retryable_error && !state.stopped && !state.denial) {
      return { resume_session: state.session_id };
    }
    return agy_failure_class(reason);
  },
  session: { path: session_path, exists: session_exists, owns: session_exists, branch, on_branch: register_branched_agy_session, settings: session_settings,
    usage: session_usage, list: list_sessions, preview: preview_session,
    remove: (id, { home = homedir(), cwd = '' } = {}) => {
      const primary = remove_conversation(join(home, '.gemini', 'antigravity-cli'), id);
      if (!cwd) return primary;
      const isolated = remove_conversation(join(cwd, 'agy-home', '.gemini', 'antigravity-cli'), id);
      return { removed: primary.removed + isolated.removed, kept: primary.kept };
    },
    history: ({ home = homedir() } = {}) => conversation_history(join(home, '.gemini', 'antigravity-cli')) },
  models: { list: models, defaults, defaults_stamp },
  quota,
  quota_failure_cooldown_ms: QUOTA_FAILED_MS,
  skills: agy_skills,
};
