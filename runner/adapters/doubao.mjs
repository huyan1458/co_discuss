/** Doubao CLI 2.40.2, native stream-json with one process per turn. */
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, dirname, join } from 'node:path';

import { t } from '../i18n.mjs';
import { claude } from './claude.mjs';
import { cli_delivery } from './cli.mjs';
import { delivery_policy, json_line, launch_directory, model_entry, page_sessions, query_catalog, same_path, trim_preview } from './common.mjs';
import { adapter_profile } from './profiles.mjs';

const PROFILE = adapter_profile('doubao');
const HISTORY_TIMEOUT_MS = 10000;
const HISTORY_LIMIT = 8 * 1024 * 1024;
const SESSION_ID = /^\d{8,128}$/;

/** Resolve the official npm shim without passing user input to a command shell. */
function command(executable, args, environment = process.env) {
  const env = { ...environment, ...PROFILE.setup_probe.env };
  if (process.platform !== 'win32' || !/\.cmd$/i.test(executable)) return { executable, args, env };
  const entry = join(dirname(executable), 'node_modules', '@bytedance', 'doubao-cli', 'scripts', 'run.cjs');
  if (!existsSync(entry)) throw new Error(t('找不到 doubao.cmd 对应的官方 npm 入口，请重新安装 @bytedance/doubao-cli'));
  return { executable: process.execPath, args: [entry, ...args], env };
}

function models(profile, options = {}) {
  const { executable, args, env } = command(profile.executable, ['model', 'list', '--json'], options.env);
  return query_catalog({ executable }, args, (_send, finish) => ({
    start() {},
    line(line) {
      const event = json_line(line);
      if (event?.type !== 'result' || event.subtype !== 'success' || event.is_error || event.result?.type !== 'model_list') return;
      finish(null, event.result.models.flatMap(model => {
        const entry = model_entry(model.id, model.name, model.efforts);
        if (!entry) return [];
        if (model.is_default) entry.is_default = true;
        if (entry.efforts?.includes(model.default_effort)) entry.default_effort = model.default_effort;
        return [entry];
      }));
    },
  }), { ...options, env });
}

function restricted_access() {
  return { supported: false, reason: t('豆包 CLI 无头模式无法强制只读，请显式选择全放开') };
}

/** Only an explicit unrestricted grant can start the headless client. */
function permissions(config, task, policy = delivery_policy(config, task)) {
  if (policy.grant !== 'all') throw new Error(restricted_access().reason);
  return ['--dangerously-bypass-approvals-and-sandbox'];
}

function invocation(config, binding, task) {
  const flags = task.translate_permissions?.() ?? permissions(config, task);
  const args = ['-C', launch_directory(config, task), '-p', '-', '--output-format', 'stream-json', ...flags];
  if (binding.session_id) args.push('--resume', binding.session_id);
  if (config.model) args.push('--model', config.model);
  if (config.effort) args.push('--effort', config.effort);
  return { ...command(config.executable, args), input: task.prompt };
}

function version_command(executable, environment = process.env) {
  return command(executable, ['--version'], environment);
}

// Doubao may repeat one assistant block, then emit the same text again as the result.
const events = {
  ...claude.events,
  timed_detail: true,
  note(event, responses) {
    const text = claude.events.note(event);
    if (!text || responses?.get('last') === text) return '';
    responses?.set('last', text);
    return text;
  },
  phase(event) {
    if (event.type === 'stream_event' && event.event?.delta?.type === 'text_delta') return 'writing';
    return claude.events.phase(event);
  },
};

function lifecycle(state, event, task, bind) {
  if (event.type === 'system' && event.subtype === 'init') bind(event.session_id);
  if (event.type !== 'result') return;
  if (event.is_error || event.subtype !== 'success') {
    state.error = event.error?.code === 'login_required' ? 'login_required'
      : event.error?.message || event.result?.content || JSON.stringify(event.error || event.result || event.subtype);
    return;
  }
  if (!state.initialized || event.session_id !== state.session_id || event.result?.type !== 'text'
    || typeof event.result.content !== 'string') return;
  state.completed = true;
  const text = event.result.content.trim();
  if (text && text !== state.responses.get('last')) task.on_note?.(text);
}

/** Only use stdout. CLI diagnostics may include account information. */
function history_query(args, { env = process.env, executable, run = execFileSync } = {}) {
  try {
    const native = join(env.LOCALAPPDATA || '', 'doubao_cli', 'app', 'current', 'doubao.exe');
    const program = executable || (process.platform !== 'win32' ? 'doubao'
      : env.APPDATA && existsSync(join(env.APPDATA, 'npm', 'doubao.cmd')) ? join(env.APPDATA, 'npm', 'doubao.cmd') : native);
    const invocation = command(program, args, env);
    return JSON.parse(run(invocation.executable, invocation.args, {
      env: invocation.env, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      timeout: HISTORY_TIMEOUT_MS, maxBuffer: HISTORY_LIMIT,
    }));
  } catch { throw history_error(); }
}

function history_error() {
  return new Error(t('无法读取豆包会话，请检查本机登录状态和 CLI 安装。'));
}

/** Cross-device entries may have no local directory. Never infer it from the requested project. */
function history(options) {
  const data = history_query(['--list', '--all', '--json'], options);
  if (data?.subtype !== 'success' || data.is_error || !Array.isArray(data.result?.sessions)) throw history_error();
  return data.result.sessions.flatMap(({ session_id: id, title, cwd, updated_at }) => {
    if (typeof id !== 'string' || !SESSION_ID.test(id) || !cwd || !isAbsolute(cwd) || !Number.isFinite(Date.parse(updated_at))) return [];
    try {
      if (!statSync(cwd).isDirectory()) return [];
      return [{ id, title: title || '', cwd: realpathSync(cwd), updated_at: new Date(updated_at).toISOString() }];
    } catch { return []; }
  });
}

function list_sessions({ cwd, accept, ...options } = {}) {
  const root = cwd && realpathSync(cwd);
  return page_sessions(history(options), entry => entry, { ...options,
    accept: directory => (!root || same_path(root, directory)) && (!accept || accept(directory)) });
}

function session_exists(id, options) {
  return SESSION_ID.test(id) && history(options).some(entry => entry.id === id);
}

function preview_session(id, options = {}) {
  const entry = history(options).find(item => item.id === id);
  if (!entry) throw new Error(t('找不到目录归属明确的豆包会话'));
  const turns = history_query(['--export', id], options);
  if (!Array.isArray(turns)) throw history_error();
  const messages = turns.flatMap(turn => [
    { role: 'user', text: turn.query, at: '' }, { role: 'assistant', text: turn.response, at: '' },
  ]).filter(item => typeof item.text === 'string' && item.text.trim());
  return { ...entry, ...trim_preview(messages) };
}

/** The npm wrapper starts a separate native distribution in the installing user's app data. */
function installation(home, env, shared) {
  const source = join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'doubao_cli', 'app', 'current');
  const target = join(shared, 'doubao');
  return { source, target, folder: true, program: join(source, 'doubao.exe'), executable: join(target, 'doubao.exe') };
}

export const doubao = {
  installation, login: { key: 'doubao', methods: [] },
  version_command,
  id: 'doubao', permissions, invocation, lifecycle, events, restricted_access, models: { list: models },
  session: { list: list_sessions, preview: preview_session, exists: session_exists },
  deliver: (config, binding, task, spawn_process) => cli_delivery(doubao, config, binding, task, spawn_process),
  on_stderr(state, text) {
    if (/\blogin_required\b/i.test(text)) state.login_required = true;
  },
  exit_error: state => state.login_required && (!state.completed || state.child.exitCode !== 0) ? 'login_required' : '',
  failure_class: reason => /\blogin_required\b/i.test(reason) ? { failure_class: 'auth' } : {},
};
