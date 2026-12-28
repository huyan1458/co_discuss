/** Grok Build 2.x: ACP v1 over `grok agent --no-leader stdio` with three-way permission routing. */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { t } from '../i18n.mjs';
import { soffice_env } from '../soffice.mjs';
import { AcpClient, acp_events } from './acp.mjs';
import { turn_log_entries, turn_log_offset } from './cli.mjs';
import {
  bind_access, cli_max_run_ms, cli_timeout_reason, delivery_policy, DENIAL_FIELD, directory_skills,
  installed_program, json_line, launch_directory, MAX_DENIALS, model_entry, MODEL_PATTERN, not_sent,
  page_sessions, permission_level, project_directory, project_protected_entries, query_catalog,
  same_path, TASK_SUBCOMMANDS, tree_killable, trim_preview,
} from './common.mjs';
import { adapter_capabilities, adapter_profile } from './profiles.mjs';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const SIGNED_OUT = /\b(?:not signed in|not authenticated|authentication required)\b/i;
// "Weekly usage limit reached. It resets in 4 days.: Buy credits …" (grok 2.0.13, 2026-12-10, execution 18991).
const USAGE_LIMIT = /\busage limit reached\b/i;
const START_FLAGS = ['--no-auto-update'];
const LEGACY_START_FLAGS = ['--no-leader', '--no-auto-update'];
const AGENT_STDIO_ARGS = ['agent', '--no-leader', 'stdio'];
const NATIVE_TIMEOUT_MS = 45_000;
const APPROVAL_TIMEOUT_MS = 120_000;
const APPROVAL_SUBJECT_LIMIT = 16_000;
const MAX_PERMISSION_CONTINUATIONS = 3;
const EXPORT_LIMIT = 2 * 1024 * 1024;
const RECOVERY_KIND = 'grok_acp';
const LEGACY_RECOVERY_KIND = 'grok_process';
const CATALOG_TIMEOUT_MS = 8000;
const RESTRICTED_TOOLS = 'Shell,Read,Grep,Write,StrReplace,WebSearch';
const COMMAND_HEAD = 80;
const SHELL_TOOL_NAMES = /^(?:bash|sh|powershell|pwsh|cmd|run_(?:terminal_)?(?:command|cmd)|shell|terminal|execute)$/i;
const WRITE_TOOL_NAMES = /^(?:write|edit|strreplace|search_replace|hashline_edit|editnotebook|delete|create_file|write_file|edit_file)/i;
const AGENT_HOST_APPROVAL_ID = /^agent-host-approval-/i;
const SAFE_SEGMENT = /^[^\\/:\0-\x1f]+$/;
const GROK_POST_DENIAL_PROMPT = '刚才的工具操作未获当前项目权限允许（已被拒绝且未执行）。请不要重试被拒绝的命令或越界写入，基于已有结果和允许的工具继续完成并按任务要求提交本轮回答。';

function edit_rules(directories, flag) {
  const rules = directories.filter(Boolean).map(entry => {
    const path = resolve(entry.path ?? entry).replaceAll('\\', '/').replace(/\/$/, '');
    return 'Edit(' + path + (entry.directory === false ? ')' : '/**)');
  });
  return [...new Set(rules)].flatMap(rule => [flag, rule]);
}

/** Map a room tier to Grok's static tool rules. Dynamic prompts and compaction writes route over ACP. */
function permissions(config, task, policy = delivery_policy(config, task)) {
  const project_access = permission_level(policy);
  if (project_access === 'full') return ['--sandbox', 'disabled', '--always-approve'];
  if (!['read', 'write', 'auto'].includes(project_access)) throw new Error(t('Grok Build CLI 需要显式选择项目权限'));

  const project = project_directory(config);
  const extras = task.extra_directories || [];
  const writable = extras.filter(item => item.access === 'write').map(item => item.path);
  const project_roots = [project, ...writable].filter(Boolean);
  const reserved = project_protected_entries(project_roots, project_access);
  if (project_access === 'auto') return ['--permission-mode', 'auto', ...edit_rules(reserved, '--deny')];
  const protected_dirs = [
    task.member_directory, ...(task.skill_directories || []), ...(task.attachment_directories || []),
    ...extras.filter(item => item.access === 'read').map(item => item.path),
    ...reserved,
    project_access === 'read' && project,
  ];
  const commands = [...new Set([...TASK_SUBCOMMANDS, ...(policy.extra_commands || [])])]
    .flatMap(command => ['codiscuss', 'codiscuss.cmd'].flatMap(program => {
      const prefix = program + ' ' + command;
      return ['--allow', 'Bash(' + prefix + ')', '--allow', 'Bash(' + prefix + ' *)'];
    }));
  return ['--permission-mode', 'dontAsk', '--tools', RESTRICTED_TOOLS, '--no-subagents', '--deny', 'MCPTool',
    ...commands, ...edit_rules([task.draft_directory, task.knowledge_directory, ...writable,
      project_access === 'write' && project], '--allow'), ...edit_rules(protected_dirs, '--deny')];
}

/** Build the `grok agent --no-leader stdio` argument vector; prompts and rules travel over JSON-RPC stdin. */
function invocation(config, binding, task = {}) {
  const flags = task.translate_permissions?.() ?? permissions(config, task);
  const source = binding?.fork?.from || binding?.session_id;
  if ((source || binding?.fork) && !UUID.test(source)) throw new Error(t('Grok 会话 ID 必须是 UUID'));
  const args = [...START_FLAGS, ...flags];
  if (config.model) args.push('--model', config.model);
  if (config.effort) args.push('--effort', config.effort);
  args.push(...AGENT_STDIO_ARGS);
  return { args, input: task.prompt };
}

/** The first 80 characters of a blocked target or command, on one line. */
function command_head(value) {
  const flat = String(value || '').replace(/\s+/g, ' ').trim();
  return flat.length > COMMAND_HEAD ? flat.slice(0, COMMAND_HEAD) + '…' : flat;
}

/** Resolve the physical path of an existing ancestor and append any not-yet-created leaf segments. */
function canonical_ancestor_path(target_path) {
  let current = resolve(target_path);
  const tail = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  try { current = realpathSync.native(current); } catch { /* Keep resolved path if ancestor is unreadable. */ }
  return resolve(current, ...tail);
}

/** Strip an optional file:// prefix and resolve against `cwd`. */
function normalize_candidate_path(raw_path, cwd) {
  const cleaned = String(raw_path || '').trim().replace(/^file:\/\/\/?(?=[A-Za-z]:)/i, '').replace(/^file:\/\//i, '');
  if (!cleaned) return '';
  return isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd || process.cwd(), cleaned);
}

/** Extract every candidate file path referenced by an ACP `toolCall` payload. */
function extract_write_targets(call) {
  const xai = call?._meta?.['x.ai/tool'] || {};
  const inputs = [call?.rawInput, call?.args, call?.input, xai.input].filter(v => v && typeof v === 'object' && !Array.isArray(v));
  const raw_paths = [];
  for (const obj of inputs) {
    for (const key of ['file_path', 'path', 'TargetFile', 'target_file', 'notebook_path', 'destination', 'dest']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) raw_paths.push(obj[key]);
    }
  }
  for (const loc of Array.isArray(call?.locations) ? call.locations : []) {
    const path = loc?.path || loc?.uri;
    if (typeof path === 'string' && path.trim()) raw_paths.push(path);
  }
  for (const item of Array.isArray(call?.content) ? call.content : []) {
    if (item?.type === 'diff' && typeof item.path === 'string' && item.path.trim()) raw_paths.push(item.path);
  }
  if (!raw_paths.length && typeof call?.title === 'string') {
    const match = /^(?:Write|Edit)\s+`([^`]+)`/i.exec(call.title.trim());
    if (match?.[1]) raw_paths.push(match[1]);
  }
  return [...new Set(raw_paths)];
}

function has_internal_host_approval_marker(call, request_meta) {
  const tool_call_id = typeof call?.toolCallId === 'string' ? call.toolCallId.trim() : '';
  const approval_id = typeof request_meta?.approvalId === 'string' ? request_meta.approvalId.trim() : '';
  return AGENT_HOST_APPROVAL_ID.test(tool_call_id) || AGENT_HOST_APPROVAL_ID.test(approval_id);
}

/**
 * Verify that an ACP permission request is strictly Grok's own internal compaction write
 * (originating from `agent-host-approval-*`, not a model-invoked file/shell tool) under
 * `<grok_home>/agent-host/projects/<project>/agent-transcripts/<session_id>/compaction/<file...>`,
 * with no symbolic link or NTFS junction anywhere along the path.
 */
export function is_compaction_transcript_write(call, session_id, { env = process.env, home = homedir(), cwd = '', request_meta = null } = {}) {
  if (!UUID.test(session_id) || !call || typeof call !== 'object') return false;
  if (!has_internal_host_approval_marker(call, request_meta)) return false;
  const xai = call._meta?.['x.ai/tool'] || {};
  const raw_name = String(xai.name || call.name || '').trim();
  if (raw_name) return false;
  const kind = String(call.kind || xai.kind || '');
  const tool_name = String(call.title || '');
  if (kind === 'execute' || SHELL_TOOL_NAMES.test(tool_name)) return false;
  const has_diff = Array.isArray(call.content) && call.content.some(item => item?.type === 'diff');
  if (kind !== 'write' && kind !== 'edit' && !has_diff && !WRITE_TOOL_NAMES.test(tool_name)) return false;

  const targets = extract_write_targets(call);
  if (!targets.length) return false;

  const lexical_grok = resolve(env.GROK_HOME || join(home, '.grok'));
  const grok_stat = lstatSync(lexical_grok, { throwIfNoEntry: false });
  if (grok_stat?.isSymbolicLink()) return false;
  const canon_grok = canonical_ancestor_path(lexical_grok);

  for (const raw_target of targets) {
    const resolved_target = normalize_candidate_path(raw_target, cwd);
    if (!resolved_target) return false;
    let rel = relative(lexical_grok, resolved_target);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      rel = relative(canon_grok, resolved_target);
    }
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false;

    const segments = rel.split(/[\\/]+/).filter(Boolean);
    // Expected: agent-host / projects / <project_slug> / agent-transcripts / <session_id> / compaction / <file...>
    if (segments.length < 7) return false;
    if (segments[0] !== 'agent-host' || segments[1] !== 'projects' || segments[3] !== 'agent-transcripts' || segments[5] !== 'compaction') return false;
    if (!SAFE_SEGMENT.test(segments[2]) || segments[2] === '.' || segments[2] === '..') return false;
    if (segments[4].toLowerCase() !== session_id.toLowerCase()) return false;
    if (segments.slice(6).some(seg => seg === '.' || seg === '..' || /[\0-\x1f]/.test(seg))) return false;

    // Walk every component below canonical GROK_HOME to reject symlinks, dangling links, and NTFS junctions.
    let current = canon_grok;
    for (const seg of segments) {
      current = join(current, seg);
      const st = lstatSync(current, { throwIfNoEntry: false });
      if (st) {
        if (st.isSymbolicLink()) return false;
        let real_cur = '';
        try { real_cur = realpathSync.native(current); } catch { return false; }
        if (!same_path(real_cur, current)) return false;
      }
    }
    const canon_target = canonical_ancestor_path(resolved_target);
    const expected_prefix = join(canon_grok, 'agent-host', 'projects', segments[2], 'agent-transcripts', segments[4], 'compaction');
    const inside_rel = relative(expected_prefix, canon_target);
    if (!inside_rel || inside_rel.startsWith('..') || isAbsolute(inside_rel)) return false;
  }
  return true;
}

/** Classify an incoming ACP `toolCall` for denial recording, room approval cards, and error messages. */
function summarize_permission_call(params) {
  const call = params?.toolCall || {};
  const xai = call._meta?.['x.ai/tool'] || {};
  const kind = String(call.kind || xai.kind || '');
  const raw_name = String(xai.name || call.name || '').trim();
  const title = String(call.title || '').trim();
  const is_shell = kind === 'execute' || SHELL_TOOL_NAMES.test(raw_name || title);
  const has_diff = Array.isArray(call.content) && call.content.some(item => item?.type === 'diff');
  const is_write = !is_shell && (kind === 'write' || kind === 'edit' || has_diff || WRITE_TOOL_NAMES.test(raw_name || title));
  const is_internal_host = !raw_name && has_internal_host_approval_marker(call, params?._meta);
  const input = (xai.input && typeof xai.input === 'object' ? xai.input : null)
    || (call.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {});
  const command = typeof input.command === 'string' ? input.command : '';
  const write_targets = is_write ? extract_write_targets(call) : [];
  const tool = String(raw_name || (is_shell ? 'run_terminal_command' : is_write ? 'write' : title || kind || 'tool')).slice(0, DENIAL_FIELD);
  const detail = String(command || write_targets[0] || input.file_path || input.path || title || tool).slice(0, DENIAL_FIELD);
  return { call, tool, detail, command, is_shell, is_write, is_internal_host };
}

function format_permission_block_error(rejected) {
  if (!rejected) return t('Grok 在当前项目权限下不能运行未放行的命令；需要时把成员调到「全放开」');
  const head = command_head(rejected.detail);
  if (rejected.kind === 'internal_write') {
    return t('Grok 内部会话记录写入被当前权限拦截：{target}', { target: head || 'agent-transcripts' });
  }
  if (rejected.kind === 'write') {
    return t('Grok 在当前项目权限下不能写入路径：{target}', { target: head || 'unknown' });
  }
  return head
    ? t('Grok 在当前项目权限下不能运行这条命令：{command}；需要时把成员调到「全放开」', { command: head })
    : t('Grok 在当前项目权限下不能运行未放行的命令；需要时把成员调到「全放开」');
}

/** Pick an option matching `preferred_kind` from an ACP permission request and reply immediately. */
function reply_permission_option(client, rpc_id, raw_options, preferred_kind) {
  const options = Array.isArray(raw_options) ? raw_options : [];
  const chosen = options.find(item => item?.kind === preferred_kind)
    || (preferred_kind === 'reject_once' ? options.find(item => item?.kind === 'reject_always') : null);
  const outcome = chosen?.optionId
    ? { outcome: 'selected', optionId: chosen.optionId }
    : { outcome: 'cancelled' };
  client.write_frame({ jsonrpc: '2.0', id: rpc_id, result: { outcome } });
}

/** A timer that pauses while waiting for owner approval and resumes afterward. */
function pausable_timeout(callback, duration_ms) {
  let remaining = Math.max(0, duration_ms);
  let started = 0;
  let timer = null;
  function resume() {
    if (timer !== null) return;
    started = Date.now();
    timer = setTimeout(() => { timer = null; callback(); }, remaining);
    timer.unref?.();
  }
  function pause() {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
    remaining = Math.max(0, remaining - (Date.now() - started));
  }
  resume();
  return { pause, resume };
}

/** Build a `modelId -> totalContextTokens` lookup from Grok's ACP `initialize` / `session/new` metadata. */
function parse_model_windows(model_state, session_models) {
  const windows = new Map();
  for (const list of [model_state?.availableModels, session_models?.availableModels]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const id = typeof entry?.modelId === 'string' ? entry.modelId.trim() : '';
      const total = entry?._meta?.totalContextTokens;
      if (id && Number.isSafeInteger(total) && total > 0) windows.set(id, total);
    }
  }
  return windows;
}

/** Extract clean upstream error details when `grok` exits with a JSON error frame or stderr text. */
function format_acp_error(error) {
  const diag = String(error?.diagnostic || '').trim();
  if (diag) {
    for (const line of diag.split(/\r?\n/).reverse()) {
      const parsed = json_line(line);
      if (parsed?.type === 'error' && parsed.message) return String(parsed.message);
      if (parsed?.error?.message) return String(parsed.error.message);
    }
  }
  if (error?.code === 'process_exited' && diag) return diag;
  return String(error?.message || error || t('Grok 执行失败'));
}

function is_policy_refusal_update(update) {
  if (update?.sessionUpdate !== 'tool_call_update') return false;
  if (update.rawOutput?.rejected === true || update._meta?.toolNotRun === 'rejected') return true;
  return update.status === 'failed' && Array.isArray(update.content) && update.content.some(block =>
    block?.type === 'content' && block.content?.type === 'text'
    && /^(?:[\w ]+ permission denied: .+: Denied by permission policy:|No user is available to approve this command|User rejected the execution)/i.test(block.content.text));
}

function is_permission_rejected(turn_result) {
  return turn_result?.stop_reason === 'cancelled'
    && turn_result?.raw?._meta?.cancellationCategory === 'PermissionRejected';
}

/** Accumulate Grok ACP PromptUsage (whose `inputTokens` includes cache) into disjoint CoDiscuss buckets. */
function accumulate_acp_usage(ledger, turn_result, model_windows) {
  const meta = turn_result?.raw?._meta;
  const raw_usage = meta?.usage || turn_result?.usage;
  if (!raw_usage || typeof raw_usage !== 'object') return;
  const int = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const full_input = int(raw_usage.inputTokens ?? raw_usage.input_tokens);
  const cache_read = int(raw_usage.cachedReadTokens ?? raw_usage.cache_read_input_tokens);
  const cache_write = int(raw_usage.cacheCreationTokens ?? raw_usage.cache_creation_input_tokens);
  const uncached_input = Object.hasOwn(raw_usage, 'inputTokens')
    ? Math.max(0, full_input - cache_read - cache_write)
    : full_input;
  const output = int(raw_usage.outputTokens ?? raw_usage.output_tokens);
  const calls = int(raw_usage.modelCalls) || (full_input + output > 0 ? 1 : 0);

  ledger.has_usage = true;
  ledger.input_tokens += uncached_input;
  ledger.cache_read_input_tokens += cache_read;
  ledger.cache_creation_input_tokens += cache_write;
  ledger.output_tokens += output;
  ledger.model_calls += calls;
  const model_id = typeof meta?.modelId === 'string' && meta.modelId ? meta.modelId : ledger.model_id;
  if (model_id) {
    ledger.model_id = model_id;
    ledger.context_window = model_windows.get(model_id) || ledger.context_window;
  }
}

/** Deliver one Grok turn over ACP v1 stdio with compaction narrow-allow, room approvals, and post-denial continuation. */
async function deliver(config, binding = {}, task, spawn_process = spawn, user_home = homedir()) {
  const policy = task.policy ?? delivery_policy(config, task);
  const level = permission_level(policy);
  let inv;
  try {
    inv = invocation(config, binding, task);
  } catch (error) {
    throw not_sent(error);
  }
  if (!binding.fork && binding.session_id && task.access_path) {
    try { bind_access(task.access_path, binding.session_id); }
    catch (error) { throw not_sent(error); }
  }
  if (task.before_model_start) {
    try { await task.before_model_start(); }
    catch (error) { throw not_sent(error); }
  }

  const cwd = launch_directory(config, task);
  const env = { ...soffice_env(task.env || process.env), ...(task.access_path ? { DISCUSS_ACCESS_FILE: task.access_path } : {}) };
  const log_path = task.directory && task.id ? resolve(task.directory, `grok_cli-${task.id}.log`) : '';
  const log_offset = log_path && task.on_recovery ? turn_log_offset(log_path) : 0;
  const isolated = policy.workspace === 'draft' || policy.workspace === 'isolated';
  const approval_enabled = !isolated && !task.chat && policy.on_exceed === 'ask' && typeof task.on_approval === 'function';
  const approval_timeout_ms = Number.isFinite(task.approval_timeout_ms) && task.approval_timeout_ms > 0
    ? task.approval_timeout_ms : APPROVAL_TIMEOUT_MS;
  const max_run_ms = Number.isFinite(task.max_run_ms) && task.max_run_ms > 0 ? task.max_run_ms : cli_max_run_ms();

  let stopped = false;
  let timed_out = false;
  let settled = false;
  let prompt_sent = false;
  let active_session_id = binding.fork ? '' : (binding.session_id || '');
  let pending_approvals = 0;
  let last_rejected = null;
  let limit_timer = null;

  const denials = [];
  const seen_tools = new Map();
  const pending_approval_meta = new Map();

  const record_denial = (tool, detail) => {
    if (!detail || denials.length >= MAX_DENIALS) return;
    if (!denials.some(item => item.detail === detail)) denials.push({ tool, detail });
  };
  const write_log = entry => {
    if (log_path && task.on_output) task.on_output(log_path, `${JSON.stringify(entry)}\n`);
  };

  const client = new AcpClient({
    executable: config.executable,
    args: inv.args,
    cwd,
    env,
    spawn_process,
    log_path,
    approval_timeout_ms,
    on_output: task.on_output,
    on_detail: task.on_detail,
    on_activity: task.on_activity,
    on_edits: task.on_edits,
    on_stderr(text) {
      write_log({ type: 'codiscuss.stderr', text });
    },
    on_binding(session_id) {
      if (!UUID.test(session_id)) throw new Error(t('Grok 没有确认预期的会话 ID'));
      active_session_id = session_id;
      if (task.access_path) bind_access(task.access_path, session_id);
      task.on_binding?.(session_id);
      if (log_path) task.on_recovery?.({ kind: RECOVERY_KIND, session_id, log_path, offset: log_offset });
    },
    on_session_update(update) {
      if ((update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') && update.toolCallId) {
        const prev = seen_tools.get(update.toolCallId) || {};
        const merged = { ...prev, ...update, rawInput: { ...prev.rawInput, ...update.rawInput }, _meta: { ...prev._meta, ...update._meta } };
        seen_tools.set(update.toolCallId, merged);
        if (is_policy_refusal_update(update)) {
          const info = summarize_permission_call({ toolCall: merged });
          record_denial(info.tool, info.detail);
        }
      }
    },
    on_approval(event) {
      if (event.kind === 'approval_requested') {
        pending_approvals += 1;
        if (pending_approvals === 1) limit_timer?.pause();
      } else if (event.kind === 'approval_resolved') {
        pending_approvals = Math.max(0, pending_approvals - 1);
        if (pending_approvals === 0) limit_timer?.resume();
        const meta = pending_approval_meta.get(event.request_id);
        pending_approval_meta.delete(event.request_id);
        if (meta && (event.status === 'denied' || event.status === 'expired')) {
          record_denial(meta.tool, meta.detail);
          last_rejected = meta;
        }
      }
      task.on_approval?.(event);
    },
    on_process(child) {
      const kill = child.kill.bind(child);
      child.kill = (...kill_args) => {
        if (!settled) stopped = true;
        limit_timer?.pause();
        try { if (client.session_id && client.is_transport_writable()) client.cancel(); } catch { /* Transport closing. */ }
        void client.close();
        return kill(...kill_args);
      };
      task.on_process?.(child);
    },
  });

  const base_handle_permission = client.interactions.handle_permission.bind(client.interactions);
  client.interactions.handle_permission = (rpc_id, params) => {
    const info = summarize_permission_call(params);
    if (is_compaction_transcript_write(info.call, active_session_id || params?.sessionId || '', {
      env, home: user_home, cwd, request_meta: params?._meta,
    })) {
      reply_permission_option(client, rpc_id, params?.options, 'allow_once');
      return;
    }
    const kind = info.is_internal_host ? 'internal_write' : info.is_write ? 'write' : 'command';
    const too_long = info.is_shell && [...info.detail].length > APPROVAL_SUBJECT_LIMIT;
    if (!approval_enabled || info.is_internal_host || too_long) {
      if (!info.is_internal_host) record_denial(info.tool, info.detail);
      last_rejected = { kind, tool: info.tool, detail: info.detail };
      reply_permission_option(client, rpc_id, params?.options, 'reject_once');
      return;
    }
    const before = new Set(client.interactions.pending.keys());
    const enriched = {
      ...params,
      toolCall: {
        ...info.call,
        name: info.tool,
        kind: info.is_shell ? 'execute' : info.call.kind,
        title: info.detail,
        ...(info.command ? { rawInput: { ...info.call.rawInput, command: info.command } } : {}),
      },
    };
    base_handle_permission(rpc_id, enriched);
    for (const req_id of client.interactions.pending.keys()) {
      if (!before.has(req_id)) pending_approval_meta.set(req_id, { kind, tool: info.tool, detail: info.detail });
    }
  };

  try {
    await client.attach_transport();
  } catch (error) {
    throw not_sent(error);
  }

  task.on_diagnostic?.({ timeout_limits: { total_ms: max_run_ms } });
  limit_timer = pausable_timeout(() => {
    if (stopped || timed_out || settled) return;
    timed_out = true;
    settled = true;
    task.on_diagnostic?.({ timeout_kind: 'total' });
    const reason = cli_timeout_reason(max_run_ms);
    if (active_session_id) write_log({ type: 'codiscuss.grok_error', sessionId: active_session_id, reason });
    try { if (client.session_id && client.is_transport_writable()) client.cancel(); } catch { /* Transport closing. */ }
    void client.close();
    if (denials.length) task.on_denials?.([...denials]);
    task.on_failure?.(reason, {});
  }, max_run_ms);

  void (async () => {
    const ledger = {
      has_usage: false, input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, model_calls: 0, model_id: config.model || '', context_window: 0,
    };
    try {
      const init = await client.initialize({ client_info: { name: 'codiscuss', version: '0.1.0' } });
      if (init?.authMethods?.some(method => method.id === 'cached_token')) {
        await client.send_request('authenticate', { methodId: 'cached_token', _meta: { headless: true } }, client.command_timeout_ms);
      }
      const mode_meta = level === 'full' ? { yoloMode: true } : level === 'auto' ? { autoMode: true } : {};
      const is_fresh = !binding.session_id && !binding.fork;
      const session_meta = { ...mode_meta, ...(is_fresh && task.system_text ? { rules: task.system_text } : {}) };
      const meta_arg = Object.keys(session_meta).length ? session_meta : undefined;

      let opened;
      if (binding.fork?.from) {
        const forked = await client.send_request('_x.ai/session/fork', {
          sourceSessionId: binding.fork.from, sourceCwd: cwd, newCwd: cwd,
        }, client.command_timeout_ms);
        const forked_id = forked?.newSessionId;
        if (!UUID.test(forked_id) || forked_id.toLowerCase() === binding.fork.from.toLowerCase()) {
          throw new Error(t('Grok 没有确认预期的会话 ID'));
        }
        opened = await client.open_session({ kind: 'resume', session_id: forked_id, cwd, meta: meta_arg });
      } else if (binding.session_id) {
        opened = await client.open_session({ kind: 'resume', session_id: binding.session_id, cwd, meta: meta_arg });
      } else {
        opened = await client.open_session({ kind: 'new', cwd, meta: meta_arg });
      }
      if (!UUID.test(opened?.session_id)) throw new Error(t('Grok 没有确认预期的会话 ID'));

      const model_windows = parse_model_windows(init?._meta?.modelState, opened.models);
      if (ledger.model_id && model_windows.has(ledger.model_id)) {
        ledger.context_window = model_windows.get(ledger.model_id);
      }

      prompt_sent = true;
      last_rejected = null;
      task.on_trace?.('prompt_sent');
      let turn = await client.prompt(task.prompt, { images: task.images });
      accumulate_acp_usage(ledger, turn, model_windows);

      let continuations = 0;
      while (!stopped && !timed_out && is_permission_rejected(turn) && continuations < MAX_PERMISSION_CONTINUATIONS) {
        continuations += 1;
        last_rejected = null;
        turn = await client.prompt(GROK_POST_DENIAL_PROMPT);
        accumulate_acp_usage(ledger, turn, model_windows);
      }

      if (settled || timed_out) return;
      settled = true;
      limit_timer?.pause();
      if (denials.length) task.on_denials?.([...denials]);

      if (stopped) {
        await client.close();
        return;
      }

      if (turn.stop_reason !== 'end_turn') {
        const permission_blocked = turn.stop_reason === 'cancelled' && Boolean(is_permission_rejected(turn) || last_rejected);
        const reason = permission_blocked
          ? format_permission_block_error(last_rejected)
          : t('Grok 回合未正常结束（{reason}）', { reason: turn.stop_reason || 'unknown' });
        write_log({ type: 'codiscuss.grok_error', sessionId: opened.session_id, reason, permission_blocked });
        await client.close();
        const fc = grok_failure_class(reason, { permission_blocked });
        task.on_failure?.(reason, { not_started: false, ...(fc.failure_class ? { retryable: false } : {}), ...fc });
        return;
      }

      const final_text = turn.text?.trim() || '';
      const end_record = {
        type: 'codiscuss.grok_end',
        sessionId: opened.session_id,
        stopReason: 'end_turn',
        text: final_text,
        denied: denials.length > 0,
        ...(ledger.has_usage ? {
          usage: {
            input_tokens: ledger.input_tokens,
            cache_read_input_tokens: ledger.cache_read_input_tokens,
            cache_creation_input_tokens: ledger.cache_creation_input_tokens,
            output_tokens: ledger.output_tokens,
          },
          modelUsage: { [ledger.model_id || 'grok']: { modelCalls: ledger.model_calls || 1 } },
          ...(ledger.context_window > 0 ? { contextWindow: ledger.context_window } : {}),
        } : {}),
      };
      write_log(end_record);
      await client.close();
      if (final_text) task.on_note?.(final_text);
      task.on_exit?.();
    } catch (error) {
      if (settled || timed_out) return;
      settled = true;
      limit_timer?.pause();
      if (denials.length) task.on_denials?.([...denials]);
      await client.close().catch(() => {});
      if (stopped) return;
      const reason = format_acp_error(error);
      if (active_session_id) write_log({ type: 'codiscuss.grok_error', sessionId: active_session_id, reason });
      const fc = grok_failure_class(reason);
      const classified = Boolean(fc.failure_class);
      task.on_failure?.(reason, {
        not_started: !prompt_sent && !classified,
        ...(classified ? { retryable: false } : {}),
        ...fc,
      });
    }
  })();

  return {
    session_id: active_session_id,
    status: 'accepted',
    capabilities: adapter_capabilities('grok_cli').delivery,
    ...(approval_enabled ? { approve: (request_id, decision) => client.approve(request_id, decision) } : {}),
  };
}

function is_legacy_refusal(event) {
  if (event?.type !== 'tool_call_update') return false;
  if (event.rawOutput?.rejected === true) return true;
  return event.status === 'failed' && Array.isArray(event.content) && event.content.some(block =>
    block.type === 'content' && block.content?.type === 'text'
    && /^[\w ]+ permission denied: .+: Denied by permission policy: /.test(block.content.text));
}

function legacy_note(event, responses) {
  if (event.type === 'text' && typeof event.data === 'string') {
    responses.set('text', (responses.get('text') || '') + event.data);
  }
  if (event.type === 'tool_call' || (event.type === 'usage' && event.stopReason === 'tool_use')) responses.delete('text');
}

/** Restore a uniquely terminated ACP invocation (or legacy 2.0.13 streaming-json turn) with the same native session ID. */
function recover_turn(record) {
  if (record?.kind === RECOVERY_KIND) {
    const entries = turn_log_entries(record, RECOVERY_KIND);
    const terminal = entries.filter(entry => entry.type === 'codiscuss.grok_end' || entry.type === 'codiscuss.grok_error');
    const end = terminal[0];
    if (terminal.length !== 1 || entries.at(-1) !== end || end.sessionId !== record.session_id) {
      return { status: 'unknown', exact: false };
    }
    if (end.type === 'codiscuss.grok_error' || end.stopReason !== 'end_turn') {
      const reason = String(end.reason || '');
      const details = grok_failure_class(reason, { permission_blocked: Boolean(end.permission_blocked) });
      return { status: 'failed', exact: true, ...(reason ? { reason } : {}), ...details };
    }
    return {
      status: 'completed',
      exact: true,
      text: typeof end.text === 'string' ? end.text.trim() : '',
      denied: Boolean(end.denied),
    };
  }
  const entries = turn_log_entries(record, LEGACY_RECOVERY_KIND);
  const terminal = entries.filter(entry => entry.type === 'end' || entry.type === 'error');
  const end = terminal[0];
  if (terminal.length !== 1 || entries.at(-1) !== end || end.type !== 'end' || end.sessionId !== record.session_id) {
    return { status: 'unknown', exact: false };
  }
  if (end.stopReason !== 'end_turn' || end.error) {
    const reason = String(end.message || end.error?.message || end.error || '');
    const details = grok_failure_class(reason);
    return { status: 'failed', exact: true, ...(details.failure_class ? { reason, ...details } : {}) };
  }
  const responses = new Map();
  for (const entry of entries) legacy_note(entry, responses);
  return { status: 'completed', exact: true, text: responses.get('text')?.trim() || '', denied: entries.some(is_legacy_refusal) };
}

/** Support both `AcpClient` `codiscuss.entry` logs and historical 2.0.x `streaming-json` logs. */
const events = {
  phase: event => event.type === 'tool_call' && event.kind === 'execute' ? 'command'
    : ({ thought: 'thinking', text: 'writing', tool_call: 'tool', plan: 'thinking' }[event.type] || ''),
  tool: event => event.type === 'tool_call' ? event.toolName || '' : '',
  note: legacy_note,
  timed_detail: true,
  detail(event) {
    if (event?.type === 'codiscuss.entry') return acp_events.detail(event);
    if (['text', 'thought'].includes(event?.type) && typeof event.data === 'string') {
      return [{ kind: event.type === 'text' ? 'message' : 'thinking', body: event.data }];
    }
    if (['tool_call', 'tool_call_update'].includes(event?.type) && event.toolCallId) {
      const kind = event.type === 'tool_call' ? (event.kind === 'execute' ? 'command' : 'tool') : undefined;
      const command = kind === 'command' && typeof event.rawInput?.command === 'string' ? event.rawInput.command : '';
      return [{ id: event.toolCallId, kind, title: command || event.title,
        state: event.status === 'completed' ? 'done' : event.status === 'failed' ? 'failed' : 'running' }];
    }
    if (event?.type === 'error') return [{ kind: 'error', body: String(event.message || '') }];
    return [];
  },
};

/** Locate the Unified CLI's session directory without reading its account configuration. */
function sessions_root({ env = process.env, home = homedir() } = {}) {
  return join(env.GROK_HOME || join(home, '.grok'), 'agent-host', 'sessions');
}

function session_directory(id, options) {
  return UUID.test(id) ? join(sessions_root(options), id) : '';
}

/** Grok Build 2.x's agent-host creates this database for the actual session, including a native fork. */
function session_exists(id, options) {
  const directory = session_directory(id, options);
  return Boolean(directory && existsSync(join(directory, 'session.sqlite')));
}

/** Accept only the native metadata of an unarchived session with one unambiguous workspace. */
function history_entry(id, options) {
  const directory = session_directory(id, options);
  if (!directory) return null;
  const meta = JSON.parse(readFileSync(join(directory, 'meta.json'), 'utf8'));
  if (meta.schemaVersion !== 1 || meta.sessionId !== id || meta.isArchived !== false
    || meta.workspacePaths?.length !== 1 || typeof meta.workspacePaths[0] !== 'string'
    || !isAbsolute(meta.workspacePaths[0]) || !Number.isFinite(meta.updatedAtMs)) return null;
  const cwd = realpathSync(meta.workspacePaths[0]);
  const size = statSync(join(directory, 'session.sqlite')).size;
  return { id, title: typeof meta.title === 'string' ? meta.title : '', cwd, updated_at: new Date(meta.updatedAtMs).toISOString(), size };
}

/** Filter by canonical workspace and the caller's project boundary before returning any metadata. */
function list_sessions({ cwd = '', accept, ...options } = {}) {
  const root = sessions_root(options);
  const ids = existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter(file => file.isDirectory()).map(file => file.name) : [];
  const entries = ids.flatMap(id => { try { return history_entry(id, options) || []; } catch { return []; } })
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  const workspace = cwd ? realpathSync(cwd) : '';
  return page_sessions(entries, entry => entry, { ...options,
    accept: found => (!workspace || same_path(workspace, found)) && (!accept || accept(found)) });
}

/** Read the official Markdown export from the standard installed executable, with a bounded preview. */
function preview_session(id, options = {}) {
  const entry = history_entry(id, options);
  if (!entry) throw new Error(t('找不到目录归属明确的 Grok 会话'));
  const exe = join(options.home || homedir(), '.grok', 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok');
  const raw = execFileSync(exe, [...LEGACY_START_FLAGS, 'export', id], {
    cwd: entry.cwd, env: options.env, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: EXPORT_LIMIT,
  });
  const parts = raw.split(/^## (User|Assistant)\r?$/m);
  const messages = [];
  for (let index = 1; index + 1 < parts.length; index += 2) {
    const text = parts[index + 1].trim();
    if (text) messages.push({ role: parts[index] === 'User' ? 'user' : 'assistant', text, at: '' });
  }
  return { ...entry, ...trim_preview(messages) };
}

/** Run `/compact` over ACP stdio so internal `agent-transcripts/<id>` writes pass the same realpath gate. */
async function compact_session(id, { profile, signal, spawn_process = spawn, env = process.env, home = homedir() } = {}) {
  if (!UUID.test(id) || !profile?.executable || !adapter_profile('grok_cli').access_levels.includes(profile.project_access)) {
    return { status: 'unsupported' };
  }
  if (signal?.aborted) return { status: 'failed' };
  const flags = permissions(profile, {}).filter(arg => arg !== '--always-approve');
  const cwd = profile.cwd || tmpdir();
  let compacted = false;
  const client = new AcpClient({
    executable: profile.executable,
    args: [...START_FLAGS, ...flags, ...AGENT_STDIO_ARGS],
    cwd,
    env,
    spawn_process,
    on_notification(method, params) {
      if (method === '_x.ai/session_notification' && params?.sessionId === id
        && params.update?.sessionUpdate === 'auto_compact_completed') {
        compacted = true;
      }
    },
    on_session_update(update) {
      if (update?.sessionUpdate === 'auto_compact_completed') compacted = true;
    },
  });
  client.interactions.handle_permission = (rpc_id, params) => {
    const call = params?.toolCall || {};
    const allow = is_compaction_transcript_write(call, id, { env, home, cwd, request_meta: params?._meta });
    reply_permission_option(client, rpc_id, params?.options, allow ? 'allow_once' : 'reject_once');
  };

  let aborted = false;
  const abort = () => {
    aborted = true;
    try { if (client.session_id && client.is_transport_writable()) client.cancel(); } catch { /* Closing. */ }
    void client.close();
  };
  const timer = setTimeout(abort, NATIVE_TIMEOUT_MS);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const init = await client.initialize({ client_info: { name: 'codiscuss', version: '0.1.0' } });
    if (init?.authMethods?.some(method => method.id === 'cached_token')) {
      await client.send_request('authenticate', { methodId: 'cached_token', _meta: { headless: true } }, client.command_timeout_ms);
    }
    await client.open_session({ kind: 'resume', session_id: id, cwd });
    const turn = await client.prompt('/compact');
    return { status: !aborted && compacted && turn.stop_reason === 'end_turn' ? 'completed' : 'failed' };
  } catch {
    return { status: 'failed' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    await client.close().catch(() => {});
  }
}

/** Report only the model and matching effort recorded by the software for this session. */
function session_settings(id, options) {
  const directory = session_directory(id, options);
  const file = directory && join(directory, 'grok-session-model');
  const model = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  if (!MODEL_PATTERN.test(model)) return { model: '', effort: '' };
  const effort_file = join(directory, 'grok-session-effort');
  if (!existsSync(effort_file)) return { model, effort: '' };
  const [effort_model, effort] = readFileSync(effort_file, 'utf8').trim().split(/\r?\n/);
  return { model, effort: model === effort_model && grok_efforts().includes(effort) ? effort : '' };
}

function grok_efforts() { return adapter_profile('grok_cli').efforts; }

/** Read the exact invocation's final token buckets (ACP `codiscuss.grok_end`, legacy `end`, or `grok usage <id>` fallback). */
function session_usage(id, { log_path = '', profile, env } = {}) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  if (log_path && existsSync(log_path)) {
    const end = readFileSync(log_path, 'utf8').trimEnd().split(/\r?\n/).map(json_line).filter(Boolean).at(-1);
    if (end && (end.type === 'codiscuss.grok_end' || end.type === 'end')) {
      if (end.sessionId !== id || end.stopReason !== 'end_turn' || end.error || end.usage_is_incomplete || !end.usage) return null;
      const { input_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens } = end.usage;
      const turn = {
        input: count(input_tokens),
        cache_read: count(cache_read_input_tokens),
        cache_write: count(cache_creation_input_tokens),
        output: count(output_tokens),
      };
      const calls = Object.values(end.modelUsage || {}).map(model => model?.modelCalls);
      const used = turn.input + turn.cache_read + turn.cache_write;
      const window = count(end.contextWindow);
      return { turn, ...(calls.length === 1 && calls[0] === 1 && used ? { context: { used, window } } : {}) };
    }
  }
  if (!UUID.test(id) || !profile?.executable) return null;
  try {
    const raw = execFileSync(profile.executable, [...START_FLAGS, 'usage', id], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      timeout: 5000,
      windowsHide: true,
    });
    const data = JSON.parse(raw);
    if (data?.sessionId !== id) return null;
    const latest = Array.isArray(data.turns) && data.turns.length ? data.turns.at(-1) : null;
    if (!latest) return null;
    const cache_read = count(latest.cachedReadTokens);
    const cache_write = count(latest.cacheCreationTokens);
    const full_input = count(latest.inputTokens);
    const turn = {
      input: Math.max(0, full_input - cache_read - cache_write),
      cache_read,
      cache_write,
      output: count(latest.outputTokens),
    };
    if (!Object.values(turn).some(Boolean)) return null;
    const calls = Object.values(latest.modelUsage || {}).map(model => model?.modelCalls);
    const used = turn.input + turn.cache_read + turn.cache_write;
    return { turn, ...(calls.length === 1 && calls[0] === 1 && used ? { context: { used, window: 0 } } : {}) };
  } catch {
    return null;
  }
}

/** Fork a latest session or make a fresh session for a historical room branch. Never copy later turns. */
function branch(_profile, session_id, markers, { always }) {
  if (!always) return null;
  if (markers.length) return { session_id: '' };
  if (!UUID.test(session_id)) throw new Error(t('Grok 会话 ID 必须是 UUID'));
  return { session_id: randomUUID(), fork: { from: session_id } };
}

/** The CLI can exit zero while printing an anonymous placeholder catalog. Discard it. */
function text_models(profile, options) {
  return query_catalog(profile, [...LEGACY_START_FLAGS, 'models'], () => {
    const list = [];
    let signed_out = false;
    let in_list = false;
    return { start() {}, complete: () => signed_out ? [] : list, line(line) {
      if (SIGNED_OUT.test(line)) signed_out = true;
      if (line.trim() === 'Available models:') in_list = true;
      const match = in_list && /^[ \t]+[-*] (\S+?)(?: \(default\))?\s*$/.exec(line);
      if (match && MODEL_PATTERN.test(match[1])) list.push(model_entry(match[1]));
    } };
  }, options);
}

function catalog_entries(catalog) {
  if (!Array.isArray(catalog?.availableModels)) return [];
  return catalog.availableModels.flatMap(model => {
    const levels = model?._meta?.reasoningEfforts;
    const efforts = Array.isArray(levels) ? levels.map(level => level?.value).filter(level => grok_efforts().includes(level)) : [];
    const entry = model_entry(model?.modelId, model?.name, efforts);
    if (!entry) return [];
    return [{ ...entry, ...(entry.id === catalog.currentModelId ? { is_default: true } : {}) }];
  });
}

/** Read model metadata via native ACP discovery. */
async function metadata_models(profile, options = {}) {
  let session_id = '';
  const cwd = options.cwd || tmpdir();
  try {
    return await query_catalog(profile, [...START_FLAGS, ...AGENT_STDIO_ARGS], (send, finish) => {
      let entries = [];
      const request = (id, method, params) => send({ jsonrpc: '2.0', id, method, params });
      const open = () => request(3, 'session/new', { cwd, mcpServers: [] });
      return { start: () => request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} }), complete: () => entries, line(line) {
        const response = json_line(line);
        if (!response?.id) return;
        if (response.id === 4) return finish(null, entries);
        if (response.error) return finish(null, []);
        if (response.id === 1) {
          const init_entries = catalog_entries(response.result?._meta?.modelState);
          if (init_entries.length && !response.result?.authMethods?.some(method => method.id === 'cached_token')) {
            entries = init_entries;
            return finish(null, entries);
          }
          if (response.result?.authMethods?.some(method => method.id === 'cached_token')) {
            request(2, 'authenticate', { methodId: 'cached_token', _meta: { headless: true } });
          } else open();
        }
        if (response.id === 2) open();
        if (response.id === 3) {
          const id = response.result?.sessionId;
          entries = catalog_entries(response.result?.models);
          if (UUID.test(id)) session_id = id;
          if (session_id) request(4, 'session/close', { sessionId: session_id });
          else finish(null, entries);
        }
      } };
    }, { ...options, cwd, timeout_ms: options.timeout_ms ?? CATALOG_TIMEOUT_MS,
      spawn: options.spawn || ((...args) => tree_killable(spawn(...args))) });
  } finally {
    // session/new leaves a local history entry even without a prompt. Delete only the query's own newly issued UUID.
    if (session_id && !options.spawn) {
      await new Promise(resolve => execFile(profile.executable, [...LEGACY_START_FLAGS, 'sessions', 'delete', session_id],
        { cwd, env: options.env, windowsHide: true, timeout: CATALOG_TIMEOUT_MS }, () => resolve()));
    }
  }
}

async function models(profile, options) {
  try {
    const catalog = await metadata_models(profile, options);
    if (catalog.length) return catalog;
  } catch { /* Older builds can still supply basic model IDs. */ }
  return text_models(profile, options);
}

/** Read the official account endpoint through the CLI without a model turn. Free reports no period length. */
function quota(profile, options = {}) {
  return query_catalog(profile, [...LEGACY_START_FLAGS, 'usage', '--json'], () => {
    const lines = [];
    return { start() {}, line: line => lines.push(line), complete() {
      const value = json_line(lines.join('\n'));
      if (value?.status !== 'ok' || !Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100) return null;
      const reset = Date.parse(value.resetsAt || '');
      const period = typeof value.period === 'string' ? value.period.toLowerCase() : '';
      const window = period === 'weekly' ? { kind: 'seven_day', minutes: 10080 } : { kind: 'other', minutes: 0 };
      return { plan: typeof value.plan === 'string' ? value.plan : '',
        windows: [{ ...window, used: value.usedPercent / 100,
          resets_at: Number.isFinite(reset) && reset > 0 ? Math.floor(reset / 1000) : 0 }] };
    } };
  }, { ...options, spawn: options.spawn_process || options.spawn });
}

/** Locate the installed runtime and declare its shared copy. */
function installation(home, env, shared) {
  const program = installed_program(join(home, '.grok', 'bin', 'grok.exe'), 'grok.exe', env);
  // PATH may point at a general-purpose tools folder. Copy only the known distribution members.
  const files = ['grok.exe', 'agent.exe', 'agent-host.exe', 'agent-host.version', 'grove.exe', 'grove-fsmonitor.exe', 'grove-credential.exe'];
  return { source: dirname(program), program, target: join(shared, 'grok'), executable: join(shared, 'grok', 'grok.exe'), folder: true,
    files: files.filter(name => name === 'grok.exe' || existsSync(join(dirname(program), name))) };
}

export const grok_cli = {
  installation,
  login: { key: 'grok_cli', methods: [] },
  id: 'grok_cli', permissions, deliver, invocation, events, recover_turn, recovery_log: true, models: { list: models },
  session: { exists: session_exists, branch, settings: session_settings, usage: session_usage,
    list: list_sessions, preview: preview_session, compact: compact_session },
  quota,
  skills: (profile, options) => directory_skills(profile, {
    ...options,
    global: ['.grok/skills', '.agents/skills'],
    project: ['.grok/skills', '.agents/skills'],
  }),
  failure_class: grok_failure_class,
};

/**
 * Auth stays a sign-in failure; a spent usage limit is `quota` (its "resets in 4 days" names no moment, so no reset_at).
 * An unapproved operation that exhausted continuations is finished and must not be delivered again.
 */
function grok_failure_class(reason, state = {}) {
  if (SIGNED_OUT.test(reason) || /"http_status"\s*:\s*401\b/.test(reason)) return { failure_class: 'auth' };
  if (USAGE_LIMIT.test(reason)) return { failure_class: 'quota' };
  if (state.permission_blocked) return { retryable: false };
  return {};
}
