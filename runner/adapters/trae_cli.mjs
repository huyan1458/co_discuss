import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { t } from '../i18n.mjs';
import { cli_delivery, turn_log_entries } from './cli.mjs';
import { delivery_policy, json_line, model_entry, query_catalog } from './common.mjs';

const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const RECOVERY_KIND = 'trae_cli_exec';
const CLEAN_EXIT = 'codiscuss.trae_exec_exit';
const AUTH_ERROR = /headless Codebase Git authentication failed|(?:TRAE enterprise )?authentication required|not logged in/i;
const SANDBOX_ERROR = /windows sandbox failed: CreateRestrictedToken failed/i;
const TERMINAL_EVENTS = new Set(['turn.completed', 'turn.failed', 'turn.interrupted']);
const LOGIN_MESSAGE = 'TRAE CLI authentication failed. Run `traecli login` on the computer running CoDiscuss.';

function unsupported_access() {
  return t('{software} 不支持此档位', { software: 'TRAE CLI' });
}

/** Resolve the Windows distribution's official launcher to its native executable. */
function native_executable(executable) {
  if (process.platform !== 'win32') return executable;
  if (typeof executable !== 'string' || !executable) throw new Error('TRAE CLI: traex.exe is required.');
  const shim = basename(executable).toLowerCase() === 'traecli.cmd';
  const native = shim ? join(dirname(executable), 'traex.exe') : executable;
  if (basename(native).toLowerCase() !== 'traex.exe' || !statSync(native, { throwIfNoEntry: false })?.isFile()
    || basename(realpathSync(native)).toLowerCase() !== 'traex.exe')
    throw new Error('TRAE CLI: traex.exe is required.');
  return native;
}

/** Restricted Windows sandbox behavior is still unverified. Never upgrade the requested tier. */
function permissions(config, task, policy = delivery_policy(config, task)) {
  if (policy.grant !== 'all') throw new Error(unsupported_access());
  return ['--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--json',
    '-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"'];
}

/** Pass the prompt over stdin and resume only the exact session bound by CoDiscuss. */
function invocation(config, binding, task) {
  const flags = task.translate_permissions?.() ?? permissions(config, task);
  const session_id = binding.session_id;
  if (binding.fork || (session_id && !valid_session_id(session_id))) throw new Error('TRAE CLI: invalid session binding.');
  const args = ['exec'];
  if (session_id) args.push('resume');
  args.push(...flags);
  if (config.model) args.push('--model', config.model);
  if (session_id) args.push(session_id);
  return { executable: native_executable(config.executable), args: [...args, '-'], input: task.prompt };
}

function valid_session_id(id) {
  return typeof id === 'string' && SESSION_ID.test(id);
}

/** Bind the native UUID and record where this invocation started in the execution log. */
function lifecycle(state, event, task, bind) {
  if (state.stopped || state.error) return;
  if (state.completed) {
    if (event.type === 'thread.started' || TERMINAL_EVENTS.has(event.type)) state.error = event.type;
    return;
  }
  if (event.type === 'thread.started') {
    if (!valid_session_id(event.thread_id) || state.initialized) throw new Error('TRAE CLI: invalid session ID.');
    bind(event.thread_id);
    task.on_recovery?.({ kind: RECOVERY_KIND, session_id: event.thread_id, log_path: state.log_path, offset: state.log_offset });
  } else if (state.initialized && event.type === 'item.completed' && event.item?.type === 'agent_message') {
    state.reply = typeof event.item.text === 'string' ? event.item.text : '';
  } else if (event.type === 'turn.completed' && state.initialized) {
    state.completed = true;
    if (state.reply?.trim()) task.on_note?.(state.reply);
  } else if (event.type === 'turn.failed' || event.type === 'turn.interrupted') {
    state.error = failure_reason(event);
    state.interrupted = event.type === 'turn.interrupted';
  } else if (event.type === 'error' && (AUTH_ERROR.test(event.message || '') || SANDBOX_ERROR.test(event.message || ''))) {
    state.error = failure_reason(event);
  }
}

function failure_reason(event) {
  const message = event.error?.message || event.message || event.type;
  return AUTH_ERROR.test(message) ? LOGIN_MESSAGE : message;
}

function failure_class(reason, state = {}) {
  if (reason === LOGIN_MESSAGE || AUTH_ERROR.test(reason)) return { failure_class: 'auth' };
  if (state.interrupted || SANDBOX_ERROR.test(reason)) return { retryable: false };
  return null;
}

/** Accept a single invocation with one matching thread and a final, unambiguous terminal event. */
function terminal_turn(record) {
  if (!valid_session_id(record?.session_id)) return null;
  const entries = turn_log_entries(record, RECOVERY_KIND);
  const threads = entries.filter(event => event.type === 'thread.started');
  const terminal = entries.filter(event => TERMINAL_EVENTS.has(event.type));
  if (threads.length !== 1 || threads[0].thread_id !== record.session_id || terminal.length !== 1) return null;
  const result = terminal[0];
  const end = entries.indexOf(result);
  const start = entries.indexOf(threads[0]);
  const clean_exit = result.type === 'turn.completed';
  if (end <= start || end !== entries.length - (clean_exit ? 2 : 1)
    || (clean_exit && entries.at(-1).type !== CLEAN_EXIT)) return null;
  return { terminal: result, events: entries.slice(start + 1, end) };
}

/** Read an already recorded result after restart without launching or resuming the CLI. */
function recover_turn(record) {
  const turn = terminal_turn(record);
  if (!turn) return { status: 'unknown', exact: false };
  const { terminal, events } = turn;
  if (terminal.type === 'turn.interrupted') return { status: 'interrupted', exact: true };
  if (terminal.type === 'turn.failed') {
    const reason = failure_reason(terminal);
    return { status: 'failed', exact: true, reason, ...failure_class(reason) };
  }
  const reply = events.findLast(event => event.type === 'item.completed' && event.item?.type === 'agent_message')?.item.text;
  return { status: 'completed', exact: true, text: typeof reply === 'string' ? reply.trim() : '' };
}

/** Publish a turn's usage only when all four counters were actually reported. */
function session_usage(session_id, { log_path } = {}) {
  const observed = terminal_turn({ kind: RECOVERY_KIND, session_id, log_path, offset: 0 });
  if (observed?.terminal.type !== 'turn.completed') return null;
  const { input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens } = observed.terminal.usage || {};
  if (![input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens]
    .every(value => Number.isSafeInteger(value) && value >= 0) || cached_input_tokens > input_tokens) return null;
  return { turn: { input: input_tokens - cached_input_tokens, cache_read: cached_input_tokens,
    cache_write: cache_creation_input_tokens, output: output_tokens } };
}

/** Read the native catalog without starting a model turn. An empty catalog leaves the default model available. */
function models(profile, options = {}) {
  const lines = [];
  return query_catalog({ ...profile, executable: native_executable(profile.executable) }, ['models', '--json'], () => ({
    start() {},
    line(line) { lines.push(line); },
    complete() {
      const catalog = json_line(lines.join('\n'));
      if (!Array.isArray(catalog)) return [];
      return catalog.map(model => typeof model === 'string' ? model_entry(model) : model_entry(model?.id, model?.name)).filter(Boolean);
    },
  }), { ...options, spawn: options.spawn_process || options.spawn });
}

function phase(event) {
  if (event.type === 'turn.started') return 'thinking';
  if (event.type !== 'item.started' && event.type !== 'item.updated') return '';
  if (event.item?.type === 'command_execution') return 'command';
  if (event.item?.type === 'file_change') return 'editing';
  return event.item?.type === 'agent_message' ? 'writing' : '';
}

/** Only hand a captured remark to the runner after the shared process monitor confirms a clean exit. */
function deliver(config, binding, task, spawn_process) {
  let stopped = false;
  let reply = '';
  let recovery;
  return cli_delivery(trae_cli, config, binding, {
    ...task,
    on_process(child) {
      const stop = child.kill.bind(child);
      child.kill = (...args) => {
        stopped = true;
        return stop(...args);
      };
      task.on_process(child);
    },
    on_recovery: task.on_recovery && (record => {
      recovery = record;
      task.on_recovery(record);
    }),
    on_note(text) { reply = text; },
    on_exit(denial) {
      if (stopped) return;
      if (recovery) task.on_output(recovery.log_path, JSON.stringify({ type: CLEAN_EXIT }) + '\n');
      if (reply) task.on_note?.(reply);
      task.on_exit?.(denial);
    },
  }, spawn_process);
}

/** Deliver one headless TRAE CLI turn using its own child process. */
export const trae_cli = {
  id: 'trae_cli', permissions, invocation, lifecycle, deliver, recover_turn, recovery_log: true, failure_class,
  models: { list: models },
  session: { usage: session_usage },
  validate: profile => native_executable(profile.executable),
  valid_executable: path => {
    try { return Boolean(native_executable(path)); } catch { return false; }
  },
  restricted_access: () => ({ supported: false, reason: unsupported_access() }),
  events: { phase, tool: event => event.item?.command || '', note: () => '' },
  on_stderr(state, text) {
    if (!state.initialized && AUTH_ERROR.test(text)) state.abandon = LOGIN_MESSAGE;
    else if (!state.error && SANDBOX_ERROR.test(text)) state.error = text.trim();
  },
};
