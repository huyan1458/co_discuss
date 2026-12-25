/**
 * Generic Agent Client Protocol (ACP v1) JSON-RPC 2.0 client over stdio (NDJSON).
 *
 * Uses only Node.js built-in modules and shared adapter helpers. Handles lifecycle
 * convergence for approvals (`session/request_permission`) and structured form
 * questions (`elicitation/create`) without auto-answering by permission tier,
 * live `steer` admission across concurrent `session/prompt` chains, and translation
 * of `session/update` notifications into CoDiscuss adapter callbacks.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

import { EDIT_TOOLS, shell_written_paths, tree_killable } from './common.mjs';

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_COMMAND_TIMEOUT_MS = 30_000;
export const ACP_CLOSE_TIMEOUT_MS = 2_000;
const ACP_STDERR_LIMIT = 32_000;
const ACP_SUBJECT_LIMIT = 1_000;
const ACP_EXTENSION_PREFIX = /^_[a-z0-9_.-]+\//i;
const ACP_SHELL_TOOLS = /^(?:bash|sh|powershell|pwsh|cmd|run_(?:terminal_)?(?:command|cmd)|shell|terminal|execute)$/i;
const ACP_SEARCH_TOOLS = /^(?:web_?search|web_?fetch|search_web)$/i;
const ACP_ALLOW_KINDS = new Set(['allow_once', 'allow_always', 'allow_session']);
const ACP_REJECT_KINDS = new Set(['reject_once', 'reject_always']);
const ACP_PERMISSION_EFFECTS = {
  allow_once: 'allow_once',
  allow_always: 'allow_always',
  allow_session: 'allow_session',
  reject_once: 'deny',
  reject_always: 'deny',
};

/** Structured error thrown by ACP transport and protocol operations. */
export class AcpError extends Error {
  /**
   * @param {string} code Machine-readable failure category.
   * @param {string} message Human-readable error message.
   * @param {object} [details] Optional RPC code, data, or stderr diagnostic tail.
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AcpError';
    this.code = code;
    this.rpc_code = details.rpc_code ?? null;
    this.rpc_data = details.rpc_data ?? null;
    this.diagnostic = details.diagnostic || '';
  }
}

/**
 * Normalize text and optional base64 images into ACP `session/prompt` content blocks.
 *
 * @param {string|Array<object>} input Prompt string or pre-built ACP content blocks.
 * @param {Array<object>} [images] Optional image attachments `{ media_type, data }`.
 * @returns {Array<object>} Non-empty list of ACP prompt blocks.
 */
export function acp_prompt_parts(input, images = []) {
  const parts = Array.isArray(input)
    ? input.map(item => ({ ...item }))
    : [{ type: 'text', text: String(input ?? '') }];
  for (const image of Array.isArray(images) ? images : []) {
    const mime = image?.media_type || image?.mimeType;
    if (mime && image?.data) parts.push({ type: 'image', mimeType: mime, data: image.data });
  }
  return parts;
}

/** Extract plain text from an ACP content block or array of blocks. */
function content_text(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(content_text).filter(Boolean).join('\n');
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  if (content.type === 'content' && content.content) return content_text(content.content);
  return '';
}

/** Normalize an incoming JSON-RPC method name, stripping vendor prefixes on standard callbacks. */
function normalize_incoming_method(method) {
  if (typeof method !== 'string') return '';
  const stripped = method.replace(ACP_EXTENSION_PREFIX, '');
  if (stripped === 'session/request_permission' || stripped === 'elicitation/create') return stripped;
  return method;
}

/** Extract the tool input object from an ACP tool call payload. */
function tool_input_object(call) {
  const raw = call?.rawInput ?? call?.args ?? call?.input;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/** Extract a shell command string from an ACP tool call when present. */
function tool_command_text(call) {
  const input = tool_input_object(call);
  const candidate = input.command ?? input.CommandLine ?? input.cmd ?? call?.rawInput;
  return typeof candidate === 'string' ? candidate : '';
}

/** Summarize an ACP tool call's target argument for execution details and approval cards. */
function tool_subject_text(call, is_command) {
  const command = tool_command_text(call);
  if (command) return command;
  if (typeof call?.title === 'string' && call.title.trim()) return call.title.trim();
  const input = tool_input_object(call);
  const target = input.Path ?? input.file_path ?? input.path ?? input.notebook_path ?? input.query ?? input.url;
  if (typeof target === 'string' && target) return target;
  const serialized = Object.keys(input).length ? JSON.stringify(input) : '';
  if (is_command || serialized.length <= ACP_SUBJECT_LIMIT) return serialized;
  return `${serialized.slice(0, ACP_SUBJECT_LIMIT - 1).toWellFormed()}…`;
}

/** Classify an ACP tool record into CoDiscuss activity phase and detail kind. */
function classify_tool(tool) {
  const name = String(tool.name || tool.title || '');
  const kind = String(tool.kind || '');
  const has_diff = Array.isArray(tool.content) && tool.content.some(item => item?.type === 'diff');
  if (kind === 'execute' || ACP_SHELL_TOOLS.test(name)) return { phase: 'command', detail_kind: 'command' };
  if (kind === 'edit' || kind === 'delete' || has_diff || EDIT_TOOLS.test(name)) {
    return { phase: 'editing', detail_kind: 'edit' };
  }
  if (kind === 'search' || ACP_SEARCH_TOOLS.test(name)) return { phase: 'tool', detail_kind: 'search' };
  return { phase: 'tool', detail_kind: 'tool' };
}

/** Extract readable tool output text from ACP `tool_call_update` fields. */
function tool_output_text(tool) {
  if (typeof tool.rawOutput === 'string' && tool.rawOutput) return tool.rawOutput;
  if (Array.isArray(tool.content)) {
    const pieces = tool.content.map(item => {
      if (item?.type === 'diff' && item.path) return item.path;
      return content_text(item);
    }).filter(Boolean);
    if (pieces.length) return pieces.join('\n');
  }
  if (tool.rawOutput && typeof tool.rawOutput === 'object') return JSON.stringify(tool.rawOutput);
  return '';
}

/** Collect edited file paths from a completed ACP tool call. */
function extract_tool_edits(tool, detail_kind) {
  const output = tool_output_text(tool);
  if (detail_kind === 'command') {
    const failed = /Command exited with code (?!0\b)\d+/i.test(output) || tool.rawOutput?.exitCode > 0;
    return failed ? [] : shell_written_paths(tool_command_text(tool));
  }
  if (detail_kind !== 'edit') return [];
  const paths = new Set();
  for (const item of Array.isArray(tool.content) ? tool.content : []) {
    if (item?.type === 'diff' && typeof item.path === 'string' && item.path) paths.add(item.path);
  }
  for (const loc of Array.isArray(tool.locations) ? tool.locations : []) {
    const path = loc?.path || loc?.uri;
    if (typeof path === 'string' && path) paths.add(path);
  }
  const input = tool_input_object(tool);
  for (const key of ['Path', 'file_path', 'path', 'notebook_path', 'TargetFile']) {
    if (typeof input[key] === 'string' && input[key]) paths.add(input[key]);
  }
  return [...paths];
}

/** Merge incremental `tool_call` / `tool_call_update` payloads by `toolCallId`. */
function merge_tool_state(previous, update) {
  const next = { ...(previous || { id: update.toolCallId }) };
  for (const key of ['name', 'kind', 'title', 'status', 'args', 'rawInput', 'rawOutput', 'locations', 'content']) {
    if (update[key] !== undefined && update[key] !== null) next[key] = update[key];
  }
  return next;
}

/** Track one ACP session's streamed updates and translate them into CoDiscuss callbacks. */
class AcpUpdateTracker {
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.tools = new Map();
    this.notes = [];
    this.message_buffer = '';
    this.message_id = '';
    this.thought_id = '';
    this.sequence = 0;
    this.state = { usage: null, current_mode_id: '', config_options: null, available_commands: null, title: '' };
  }

  /** Reset per-turn text accumulation before a new prompt chain starts. */
  start_turn() {
    this.notes = [];
    this.message_buffer = '';
    this.message_id = '';
    this.thought_id = '';
  }

  /** Flush any accumulated assistant text block as a single `on_note` remark. */
  flush_message() {
    const text = this.message_buffer.trim();
    this.message_buffer = '';
    this.message_id = '';
    if (!text) return '';
    this.notes.push(text);
    this.callbacks.on_note?.(text);
    return text;
  }

  /** Emit one `codiscuss.entry` detail record to `on_detail` and optional `on_output` log. */
  emit_detail(entry) {
    this.callbacks.on_detail?.(entry);
    if (this.callbacks.log_path && this.callbacks.on_output) {
      this.callbacks.on_output(this.callbacks.log_path, `${JSON.stringify({ type: 'codiscuss.entry', entry })}\n`);
    }
  }

  /** Process one `session/update` payload in wire order. */
  handle(update) {
    if (!update || typeof update.sessionUpdate !== 'string') return;
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk') return this.handle_message(update);
    if (kind === 'agent_thought_chunk') return this.handle_thought(update);
    if (kind === 'tool_call' || kind === 'tool_call_update') return this.handle_tool(update);
    this.handle_metadata(kind, update);
  }

  /** Handle `agent_message_chunk` updates. */
  handle_message(update) {
    const text = content_text(update.content);
    if (!text) return;
    this.thought_id = '';
    if (!this.message_id) this.message_id = `acp-msg-${++this.sequence}`;
    this.message_buffer += text;
    this.callbacks.on_activity?.('writing', '', '');
    this.emit_detail({ id: this.message_id, kind: 'message', append: text });
  }

  /** Handle `agent_thought_chunk` updates. */
  handle_thought(update) {
    const text = content_text(update.content);
    this.flush_message();
    this.callbacks.on_activity?.('thinking', '', '');
    if (!text) return;
    if (!this.thought_id) this.thought_id = `acp-thought-${++this.sequence}`;
    this.emit_detail({ id: this.thought_id, kind: 'thinking', append: text });
  }

  /** Handle `tool_call` and `tool_call_update` updates. */
  handle_tool(update) {
    const id = String(update.toolCallId || '');
    if (!id) return;
    this.flush_message();
    this.thought_id = '';
    const tool = merge_tool_state(this.tools.get(id), update);
    this.tools.set(id, tool);
    const { phase, detail_kind } = classify_tool(tool);
    const status = String(tool.status || 'in_progress');
    const terminal = status === 'completed' || status === 'failed' || status === 'cancelled';
    const label = String(tool.name || tool.title || tool.kind || 'tool');
    if (!terminal) this.callbacks.on_activity?.(phase, label, id);
    else this.callbacks.on_activity?.('thinking', '', '');
    if (status === 'completed') {
      const edits = extract_tool_edits(tool, detail_kind);
      if (edits.length) this.callbacks.on_edits?.(edits);
    }
    const body = terminal ? tool_output_text(tool) : '';
    this.emit_detail({
      id: `tool-${id}`, kind: detail_kind,
      ...(detail_kind === 'command' ? {} : { tool: label }),
      title: tool_subject_text(tool, detail_kind === 'command'),
      ...(body ? { body } : {}),
      state: !terminal ? 'running' : status === 'completed' ? 'done' : 'failed',
    });
    this.callbacks.on_session_update?.(update);
  }

  /** Track non-streaming session metadata updates. */
  handle_metadata(kind, update) {
    if (kind === 'usage_update') this.state.usage = { used: update.used, size: update.size };
    else if (kind === 'current_mode_update' && typeof update.currentModeId === 'string') {
      this.state.current_mode_id = update.currentModeId;
    } else if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      this.state.config_options = update.configOptions;
    } else if (kind === 'available_commands_update' && Array.isArray(update.availableCommands)) {
      this.state.available_commands = update.availableCommands;
    } else if (kind === 'session_info_update' && typeof update.title === 'string') {
      this.state.title = update.title;
    }
    this.callbacks.on_session_update?.(update);
  }
}

/** Parse one titled `{ const, title, description }` option list from JSON Schema. */
function parse_titled_options(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const options = [];
  for (const item of list) {
    if (typeof item?.const !== 'string' || !item.const) return null;
    options.push({
      value: item.const,
      label: typeof item.title === 'string' && item.title ? item.title : item.const,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
    });
  }
  return options;
}

/** Parse one string `enum` option list from JSON Schema. */
function parse_enum_options(list) {
  if (!Array.isArray(list) || !list.length || list.some(item => typeof item !== 'string' || !item)) return null;
  return list.map(value => ({ value, label: value }));
}

/** Build a validated question descriptor and answer parser for one form property. */
function build_form_field(id, property, required) {
  if (!property || typeof property !== 'object') return null;
  const prompt = typeof property.title === 'string' && property.title
    ? property.title
    : typeof property.description === 'string' && property.description ? property.description : id;
  const base = { id, prompt, optional: !required };
  if (property.type === 'array') return build_array_field(base, property);
  if (property.type === 'boolean') return build_boolean_field(base);
  if (property.type === 'number' || property.type === 'integer') return build_number_field(base, property);
  if (property.type === 'string') return build_string_field(base, property);
  return null;
}

/** Build a multi-select array question descriptor and validator. */
function build_array_field(base, property) {
  const items = property.items;
  const options = parse_enum_options(items?.enum)
    || parse_titled_options(items?.anyOf)
    || parse_titled_options(items?.oneOf);
  if (!options) return null;
  const allowed = new Set(options.map(item => item.value));
  return {
    question: { ...base, type: 'choice', multiple: true, options, allow_other: false },
    validate(raw) {
      if (!Array.isArray(raw) || raw.some(item => typeof item !== 'string' || !allowed.has(item))) return null;
      if (raw.length < (property.minItems ?? 0) || raw.length > (property.maxItems ?? Infinity)) return null;
      return { value: [...raw] };
    },
  };
}

/** Build a boolean question descriptor and validator. */
function build_boolean_field(base) {
  return {
    question: { ...base, type: 'boolean' },
    validate(raw) {
      return typeof raw === 'boolean' ? { value: raw } : null;
    },
  };
}

/** Build a numeric question descriptor and validator. */
function build_number_field(base, property) {
  const integer = property.type === 'integer';
  return {
    question: { ...base, type: integer ? 'integer' : 'number' },
    validate(raw) {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
      if (integer && !Number.isSafeInteger(raw)) return null;
      if (raw < (property.minimum ?? -Infinity) || raw > (property.maximum ?? Infinity)) return null;
      return { value: raw };
    },
  };
}

/** Build a string or single-choice question descriptor and validator. */
function build_string_field(base, property) {
  const options = parse_titled_options(property.oneOf) || parse_enum_options(property.enum);
  const allowed = options ? new Set(options.map(item => item.value)) : null;
  return {
    question: options
      ? { ...base, type: 'choice', multiple: false, options, allow_other: false }
      : { ...base, type: 'text', ...(typeof property.default === 'string' ? { prefill: property.default } : {}) },
    validate(raw) {
      if (typeof raw !== 'string') return null;
      if (allowed && !allowed.has(raw)) return null;
      const length = Array.from(raw).length;
      if (length < (property.minLength ?? 0) || length > (property.maxLength ?? Infinity)) return null;
      if (property.pattern != null && !new RegExp(property.pattern, 'u').test(raw)) return null;
      return { value: raw };
    },
  };
}

/** Validate an incoming `session/request_permission` option array. */
function parse_permission_options(raw_options) {
  if (!Array.isArray(raw_options) || !raw_options.length) return null;
  const seen = new Set();
  const options = [];
  for (const item of raw_options) {
    const id = typeof item?.optionId === 'string' ? item.optionId.trim() : '';
    const kind = typeof item?.kind === 'string' ? item.kind : '';
    if (!id || seen.has(id) || (!ACP_ALLOW_KINDS.has(kind) && !ACP_REJECT_KINDS.has(kind))) return null;
    seen.add(id);
    options.push({
      option_id: id,
      label: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id,
      kind,
      effect: ACP_PERMISSION_EFFECTS[kind],
    });
  }
  return options;
}

/** Parse and validate an incoming `elicitation/create` form schema. */
function parse_elicitation_fields(params) {
  if (params?.mode !== 'form' || !params.requestedSchema || typeof params.requestedSchema !== 'object') return null;
  const schema = params.requestedSchema;
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
  if (!properties) return null;
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (required.some(key => !Object.hasOwn(properties, key))) return null;
  const fields = new Map();
  for (const [key, prop] of Object.entries(properties)) {
    const field = build_form_field(key, prop, required.includes(key));
    if (!field) return null;
    fields.set(key, field);
  }
  return fields.size ? fields : null;
}

/**
 * Manage turn-bounded approvals and form questions, guaranteeing single delivery,
 * declared-option validation, and closure strictly before turn termination.
 */
class AcpInteractionManager {
  constructor({ on_approval, on_question, approval_timeout_ms = 0, question_timeout_ms = 0, reply }) {
    this.on_approval = on_approval;
    this.on_question = on_question;
    this.approval_timeout_ms = approval_timeout_ms;
    this.question_timeout_ms = question_timeout_ms;
    this.reply = reply;
    this.pending = new Map();
  }

  /** Register an incoming `session/request_permission` server-to-client request. */
  handle_permission(rpc_id, params) {
    const options = parse_permission_options(params?.options);
    if (!options || typeof this.on_approval !== 'function') {
      this.reply(rpc_id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const request_id = randomUUID();
    const call = params?.toolCall || {};
    const tool = String(call.name || call.title || call.kind || 'tool');
    const is_command = call.kind === 'execute' || ACP_SHELL_TOOLS.test(tool);
    const command = tool_subject_text(call, is_command);
    const timeout_ms = this.approval_timeout_ms;
    const expires_at = timeout_ms > 0 ? Date.now() + timeout_ms : 0;
    const timer = timeout_ms > 0 ? setTimeout(() => this.expire_permission(request_id), timeout_ms) : null;
    this.pending.set(request_id, { kind: 'approval', rpc_id, options, expires_at, timer });
    this.on_approval({
      kind: 'approval_requested', request_id, tool, command,
      options: options.map(item => ({ ...item })), expires_at,
    });
  }

  /** Expire a pending approval on timeout, preferring a declared reject option over cancel. */
  expire_permission(request_id) {
    const entry = this.pending.get(request_id);
    if (!entry || entry.kind !== 'approval') return;
    this.pending.delete(request_id);
    const reject = entry.options.find(item => item.kind === 'reject_once')
      || entry.options.find(item => ACP_REJECT_KINDS.has(item.kind));
    const payload = reject
      ? { outcome: { outcome: 'selected', optionId: reject.option_id } }
      : { outcome: { outcome: 'cancelled' } };
    const sent = this.reply(entry.rpc_id, payload);
    this.on_approval?.({
      kind: 'approval_resolved', request_id, status: sent ? 'expired' : 'closed',
      ...(reject ? { option_id: reject.option_id } : {}),
    });
  }

  /** Validate and deliver a caller's approval response by exact declared `option_id`. */
  respond_approval(request_id, selection) {
    const entry = this.pending.get(request_id);
    if (!entry || entry.kind !== 'approval') {
      return { ok: false, code: 'invalid_state', reason: 'Approval is not pending' };
    }
    if (entry.expires_at > 0 && entry.expires_at <= Date.now()) {
      clearTimeout(entry.timer);
      this.expire_permission(request_id);
      return { ok: false, code: 'invalid_state', reason: 'Approval has expired' };
    }
    const option_id = typeof selection === 'string' ? selection : selection?.option_id;
    const chosen = entry.options.find(item => item.option_id === option_id);
    if (!chosen) return { ok: false, code: 'invalid_request', reason: 'Undeclared approval option' };
    this.pending.delete(request_id);
    clearTimeout(entry.timer);
    const sent = this.reply(entry.rpc_id, { outcome: { outcome: 'selected', optionId: chosen.option_id } });
    const status = !sent ? 'closed' : ACP_ALLOW_KINDS.has(chosen.kind) ? 'allowed' : 'denied';
    this.on_approval?.({ kind: 'approval_resolved', request_id, status, option_id: chosen.option_id });
    return sent ? { ok: true, status, option_id: chosen.option_id } : { ok: false, code: 'unavailable' };
  }

  /** Shorthand bridge for CoDiscuss `approve(id, 'allow' | 'deny')` using only non-persistent declared options. */
  approve(request_id, decision) {
    const entry = this.pending.get(request_id);
    if (!entry || entry.kind !== 'approval' || !['allow', 'deny'].includes(decision)) return false;
    const target_kind = decision === 'allow' ? 'allow_once' : 'reject_once';
    const chosen = entry.options.find(item => item.kind === target_kind);
    if (!chosen) return false;
    return this.respond_approval(request_id, chosen.option_id).ok;
  }

  /** Register an incoming `elicitation/create` server-to-client form question. */
  handle_question(rpc_id, params) {
    const fields = parse_elicitation_fields(params);
    if (!fields || typeof this.on_question !== 'function') {
      this.reply(rpc_id, { action: 'cancel' });
      return;
    }
    const request_id = randomUUID();
    const timeout_ms = this.question_timeout_ms;
    const expires_at = timeout_ms > 0 ? Date.now() + timeout_ms : 0;
    const timer = timeout_ms > 0 ? setTimeout(() => this.close_entry(request_id, 'expired'), timeout_ms) : null;
    this.pending.set(request_id, { kind: 'question', rpc_id, fields, expires_at, timer });
    this.on_question({
      kind: 'question_requested', request_id,
      title: String(params.requestedSchema?.title || params.message || ''),
      message: String(params.message || ''),
      questions: [...fields.values()].map(item => ({ ...item.question })),
      expires_at,
    });
  }

  /** Validate and deliver a caller's form question answer or cancellation. */
  respond_question(request_id, response = {}) {
    const entry = this.pending.get(request_id);
    if (!entry || entry.kind !== 'question') {
      return { ok: false, code: 'invalid_state', reason: 'Question is not pending' };
    }
    if (entry.expires_at > 0 && entry.expires_at <= Date.now()) {
      this.close_entry(request_id, 'expired');
      return { ok: false, code: 'invalid_state', reason: 'Question has expired' };
    }
    if (response?.action === 'cancel' || response?.cancelled === true) {
      this.close_entry(request_id, 'cancelled');
      return { ok: true, status: 'cancelled' };
    }
    const validated = validate_question_answers(entry.fields, response?.answers ?? response?.content);
    if (!validated.ok) return validated;
    this.pending.delete(request_id);
    clearTimeout(entry.timer);
    const sent = this.reply(entry.rpc_id, { action: 'accept', content: validated.content });
    const status = sent ? 'answered' : 'closed';
    this.on_question?.({ kind: 'question_resolved', request_id, status, answers: validated.content });
    return sent ? { ok: true, status, content: validated.content } : { ok: false, code: 'unavailable' };
  }

  /** Close one pending interaction and send a cancellation outcome if the transport is still writable. */
  close_entry(request_id, status = 'closed') {
    const entry = this.pending.get(request_id);
    if (!entry) return;
    this.pending.delete(request_id);
    clearTimeout(entry.timer);
    if (entry.kind === 'approval') {
      this.reply(entry.rpc_id, { outcome: { outcome: 'cancelled' } });
      this.on_approval?.({ kind: 'approval_resolved', request_id, status });
    } else {
      this.reply(entry.rpc_id, { action: 'cancel' });
      this.on_question?.({ kind: 'question_resolved', request_id, status });
    }
  }

  /** Close every pending interaction before turn cancellation, turn end, or disconnect. */
  close_all(status = 'closed') {
    for (const id of [...this.pending.keys()]) this.close_entry(id, status);
  }
}

/** Validate caller-supplied form answers against declared schema fields. */
function validate_question_answers(fields, answers) {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    return { ok: false, code: 'invalid_request', reason: 'Answers object required' };
  }
  for (const key of Object.keys(answers)) {
    if (!fields.has(key)) return { ok: false, code: 'invalid_request', reason: `Undeclared question field: ${key}` };
  }
  const content = {};
  for (const [key, field] of fields.entries()) {
    const raw = answers[key];
    if (raw === undefined) {
      if (!field.question.optional) return { ok: false, code: 'invalid_request', reason: `Missing required field: ${key}` };
      continue;
    }
    const parsed = field.validate(raw);
    if (!parsed) return { ok: false, code: 'invalid_request', reason: `Invalid answer for field: ${key}` };
    content[key] = parsed.value;
  }
  return { ok: true, content };
}

/**
 * Pure Node.js ACP v1 client over stdio NDJSON.
 */
export class AcpClient {
  /**
   * @param {object} options Transport, capability, and callback configuration.
   */
  constructor(options = {}) {
    this.options = options;
    this.supports_steer = options.supports_steer === true;
    this.command_timeout_ms = options.command_timeout_ms ?? ACP_COMMAND_TIMEOUT_MS;
    this.close_timeout_ms = options.close_timeout_ms ?? ACP_CLOSE_TIMEOUT_MS;
    this.child = options.child || null;
    this.stdin = options.stdin || null;
    this.stdout = options.stdout || null;
    this.stderr = options.stderr || null;
    this.session_id = null;
    this.agent_info = null;
    this.pending_rpcs = new Map();
    this.next_rpc_id = 1;
    this.opening_updates = null;
    this.active_turn = null;
    this.stderr_tail = '';
    this.closed = false;
    this.fault_error = null;
    this.closing_promise = null;
    this.init_promise = null;
    this.tracker = new AcpUpdateTracker(options);
    this.interactions = new AcpInteractionManager({
      on_approval: options.on_approval,
      on_question: options.on_question,
      approval_timeout_ms: options.approval_timeout_ms ?? 0,
      question_timeout_ms: options.question_timeout_ms ?? 0,
      reply: (id, result) => this.write_frame({ jsonrpc: '2.0', id, result }),
    });
  }

  /** Whether the underlying stdio transport is open, healthy, and writable. */
  is_transport_writable() {
    if (this.closed || this.fault_error || !this.stdin) return false;
    if (this.child && (this.child.exitCode !== null || this.child.signalCode !== null)) return false;
    return !this.stdin.destroyed && !this.stdin.writableEnded;
  }

  /**
   * Evaluate live interjection (`steer`) capability against real-time connection and turn state.
   *
   * @returns {boolean} True only when steering is supported, connection is writable, and a prompt turn is active.
   */
  can_steer() {
    const turn = this.active_turn;
    return Boolean(
      this.supports_steer
      && this.session_id
      && this.is_transport_writable()
      && turn?.started
      && !turn.cancelled
      && turn.accept_callbacks
      && turn.awaiting_responses > 0,
    );
  }

  /** Spawn or attach stdio streams and perform the ACP `initialize` handshake. */
  initialize(params = {}) {
    if (this.closed) return Promise.reject(new AcpError('unavailable', 'ACP client is closed'));
    if (this.fault_error) return Promise.reject(this.fault_error);
    this.init_promise ??= this.start_and_initialize(params);
    return this.init_promise;
  }

  /** Start child/streams if needed and verify ACP protocolVersion 1. */
  async start_and_initialize(params) {
    try {
      await this.attach_transport();
      const capabilities = params.client_capabilities ?? { elicitation: { form: {} } };
      const result = await this.send_request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: capabilities,
        ...(params.client_info ? { clientInfo: params.client_info } : {}),
      }, params.timeout_ms ?? this.command_timeout_ms);
      if (result?.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new AcpError('protocol_error', `Unsupported ACP protocolVersion: ${result?.protocolVersion}`);
      }
      this.agent_info = result;
      return result;
    } catch (error) {
      await this.close();
      throw error instanceof AcpError ? error : new AcpError('unavailable', error.message);
    }
  }

  /** Spawn the configured executable or bind pre-supplied streams. */
  async attach_transport() {
    if (!this.stdin || !this.stdout) {
      const spawn_fn = this.options.spawn_process || spawn;
      if (!this.options.executable) throw new AcpError('not_installed', 'ACP executable is not configured');
      const child = tree_killable(spawn_fn(this.options.executable, this.options.args || [], {
        cwd: this.options.cwd,
        env: this.options.env ?? process.env,
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      }));
      this.child = child;
      this.stdin = child.stdin;
      this.stdout = child.stdout;
      this.stderr = child.stderr;
      this.options.on_process?.(child);
      await this.wait_for_spawn(child);
    }
    if (!this.reader) this.bind_stream_listeners();
  }

  /** Wait for a newly spawned child process to emit `spawn` or fail early. */
  wait_for_spawn(child) {
    if (child.pid && child.exitCode === null) return Promise.resolve();
    return new Promise((resolve_spawn, reject) => {
      child.once('spawn', resolve_spawn);
      child.once('error', error => reject(new AcpError(
        error?.code === 'ENOENT' ? 'not_installed' : 'unavailable',
        error.message,
      )));
    });
  }

  /** Attach stdout NDJSON reader, stderr ring buffer, and fault listeners. */
  bind_stream_listeners() {
    this.stderr?.on('data', chunk => {
      const text = chunk.toString('utf8');
      this.stderr_tail = (this.stderr_tail + text).slice(-ACP_STDERR_LIMIT);
      this.options.on_stderr?.(text);
    });
    this.stdin.on('error', error => {
      this.fault(new AcpError('process_exited', `ACP stdin error: ${error.message}`, { diagnostic: this.stderr_tail }));
    });
    this.child?.on('error', error => {
      this.fault(new AcpError('unavailable', error.message, { diagnostic: this.stderr_tail }));
    });
    this.child?.on('exit', (code, signal) => {
      this.fault(new AcpError('process_exited', `ACP process exited (code ${code}, signal ${signal})`, {
        diagnostic: this.stderr_tail,
      }));
    });
    const reader = createInterface({ input: this.stdout, crlfDelay: Infinity });
    this.reader = reader;
    reader.on('line', line => this.handle_stdout_line(line));
    this.stdout.on('end', () => {
      if (!this.closed && !this.fault_error && !this.child) {
        this.fault(new AcpError('process_exited', 'ACP stdout stream ended', { diagnostic: this.stderr_tail }));
      }
    });
  }

  /**
   * Open a new ACP session (`session/new`) or resume an existing one (`session/resume`).
   *
   * @param {object} input `{ kind?: 'new'|'resume', session_id?, cwd, mcp_servers?, additional_directories? }`.
   * @returns {Promise<object>} `{ session_id, models?, modes?, config_options?, raw }`.
   */
  async open_session(input = {}) {
    await this.initialize();
    if (this.session_id || this.opening_updates || this.active_turn) {
      throw new AcpError('unavailable', 'An ACP session is already open on this client');
    }
    const kind = input.kind || (input.session_id ? 'resume' : 'new');
    if (kind === 'resume' && !input.session_id) {
      throw new AcpError('protocol_error', 'session_id is required for session/resume');
    }
    const buffered = [];
    this.opening_updates = buffered;
    const params = {
      cwd: input.cwd || this.options.cwd || process.cwd(),
      mcpServers: input.mcp_servers || [],
      ...(input.additional_directories?.length ? { additionalDirectories: input.additional_directories } : {}),
      ...(kind === 'resume' ? { sessionId: input.session_id } : {}),
      ...(input.meta && typeof input.meta === 'object' ? { _meta: input.meta } : {}),
    };
    try {
      const method = kind === 'resume' ? 'session/resume' : 'session/new';
      const raw = await this.send_request(method, params, this.command_timeout_ms);
      const resolved_id = raw?.sessionId ?? (kind === 'resume' ? input.session_id : '');
      if (typeof resolved_id !== 'string' || !resolved_id) {
        throw new AcpError('protocol_error', `${method} did not return a valid sessionId`);
      }
      if (kind === 'resume' && resolved_id !== input.session_id) {
        throw new AcpError('protocol_error', `Resumed sessionId ${resolved_id} did not match ${input.session_id}`);
      }
      this.session_id = resolved_id;
      this.options.on_binding?.(resolved_id);
      for (const item of buffered) {
        if (item.sessionId === resolved_id) this.tracker.handle(item.update);
      }
      return {
        session_id: resolved_id,
        ...(raw?.models ? { models: raw.models } : {}),
        ...(raw?.modes ? { modes: raw.modes } : {}),
        ...(raw?.configOptions ? { config_options: raw.configOptions } : {}),
        raw,
      };
    } finally {
      this.opening_updates = null;
    }
  }

  /** Switch the active ACP session mode (`session/set_mode`). */
  async set_mode(mode_id) {
    const session_id = this.require_session();
    return this.send_request('session/set_mode', { sessionId: session_id, modeId: mode_id }, this.command_timeout_ms);
  }

  /** Set a session configuration option (`session/set_config_option`). */
  async set_config_option(config_id, value) {
    const session_id = this.require_session();
    const result = await this.send_request(
      'session/set_config_option',
      { sessionId: session_id, configId: config_id, value },
      this.command_timeout_ms,
    );
    return result?.configOptions || [];
  }

  /**
   * Run a prompt turn (`session/prompt`) and stay open across any concurrent `steer()` prompts.
   *
   * @param {string|Array<object>} input Prompt text or ACP content blocks.
   * @param {object} [options] Optional `{ images, timeout_ms }`.
   * @returns {Promise<object>} `{ stop_reason, usage, text, notes, raw }`.
   */
  async prompt(input, options = {}) {
    const session_id = this.require_session();
    if (this.active_turn) throw new AcpError('unavailable', 'An ACP prompt turn is already active');
    this.tracker.start_turn();
    let resolve_chain, reject_chain;
    const chain_done = new Promise((res, rej) => { resolve_chain = res; reject_chain = rej; });
    const turn = {
      session_id,
      request_ids: new Set(),
      awaiting_responses: 0,
      pending: 0,
      started: false,
      cancelled: false,
      accept_callbacks: true,
      last_result: null,
      chain_error: null,
      resolve_chain,
      reject_chain,
    };
    this.active_turn = turn;
    this.dispatch_prompt_in_chain(turn, acp_prompt_parts(input, options.images), options.timeout_ms ?? null);
    const final_raw = await chain_done;
    const notes = turn.final_notes || [...this.tracker.notes];
    return {
      stop_reason: final_raw?.stopReason || '',
      usage: final_raw?.usage || null,
      text: notes.at(-1) || '',
      notes,
      raw: final_raw,
    };
  }

  /**
   * Send a concurrent `session/prompt` interjection into the active turn if live state allows.
   *
   * @param {string|Array<object>} input Interjection text or ACP content blocks.
   * @param {object} [options] Optional `{ images }`.
   * @returns {object} `{ ok: boolean, code?: string, done?: Promise<object> }`.
   */
  steer(input, options = {}) {
    if (!this.supports_steer) return { ok: false, code: 'unsupported' };
    if (!this.can_steer()) return { ok: false, code: 'invalid_state' };
    const parts = acp_prompt_parts(input, options.images);
    if (this.options.log_path && this.options.on_output) {
      const text = content_text(parts);
      this.options.on_output(this.options.log_path, `${JSON.stringify({ type: 'codiscuss.interjection', text })}\n`);
    }
    const done = this.dispatch_prompt_in_chain(this.active_turn, parts, null);
    void done;
    return { ok: true };
  }

  /** Dispatch one `session/prompt` RPC inside the active prompt chain and settle when all finish. */
  dispatch_prompt_in_chain(turn, prompt_parts, timeout_ms) {
    const rpc_id = this.next_rpc_id++;
    turn.request_ids.add(rpc_id);
    turn.awaiting_responses += 1;
    turn.pending += 1;
    turn.started = true;
    return this.send_request_with_id(
      rpc_id,
      'session/prompt',
      { sessionId: turn.session_id, prompt: prompt_parts },
      timeout_ms,
      false,
    ).then(
      result => { turn.last_result = result; },
      error => { turn.chain_error ??= error; },
    ).finally(() => this.settle_prompt_member(turn, rpc_id));
  }

  /** Account for one finished `session/prompt` member and converge interactions before ending the turn. */
  settle_prompt_member(turn, rpc_id) {
    turn.pending -= 1;
    if (turn.request_ids.delete(rpc_id) && turn.awaiting_responses > 0) {
      turn.awaiting_responses -= 1;
    }
    if (turn.awaiting_responses === 0) turn.accept_callbacks = false;
    if (turn.pending > 0) return;
    this.interactions.close_all('closed');
    this.tracker.flush_message();
    if (this.active_turn === turn) this.active_turn = null;
    if (turn.chain_error) turn.reject_chain(turn.chain_error);
    else turn.resolve_chain(turn.last_result);
  }

  /**
   * Cancel the active turn (`session/cancel` notification), closing pending approvals/questions first.
   */
  cancel() {
    const session_id = this.require_session();
    if (this.active_turn) {
      this.active_turn.cancelled = true;
      this.active_turn.accept_callbacks = false;
    }
    this.interactions.close_all('closed');
    const sent = this.write_frame({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: session_id } });
    if (!sent) throw new AcpError('unavailable', 'ACP transport is not writable for session/cancel');
  }

  /** Deliver a validated approval decision for a pending `request_id`. */
  respond_approval(request_id, selection) {
    return this.interactions.respond_approval(request_id, selection);
  }

  /** CoDiscuss shorthand `approve(request_id, 'allow' | 'deny')` bridge. */
  approve(request_id, decision) {
    return this.interactions.approve(request_id, decision);
  }

  /** Deliver a validated form question response for a pending `request_id`. */
  respond_question(request_id, response) {
    return this.interactions.respond_question(request_id, response);
  }

  /** Explicitly send `session/close` when a caller wants server-side session teardown. */
  async close_session() {
    if (!this.session_id || !this.is_transport_writable()) return;
    const session_id = this.session_id;
    this.session_id = null;
    this.interactions.close_all('closed');
    await this.send_request('session/close', { sessionId: session_id }, this.close_timeout_ms);
  }

  /** Gracefully shut down the client without sending `session/close`, closing interactions first. */
  close() {
    if (this.closing_promise) return this.closing_promise;
    this.closed = true;
    this.closing_promise = this.shutdown_transport();
    return this.closing_promise;
  }

  /** Internal shutdown sequence: converge interactions, reject pending RPCs, end stdin, reap child. */
  async shutdown_transport() {
    if (this.active_turn) this.active_turn.accept_callbacks = false;
    this.interactions.close_all('closed');
    this.reject_all_rpcs(this.fault_error || new AcpError('unavailable', 'ACP client closed'));
    this.reader?.close();
    if (this.stdin && !this.stdin.destroyed && !this.stdin.writableEnded) {
      try { this.stdin.end(); } catch { /* Ignore broken pipe during close. */ }
    }
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise(resolve_exit => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* Process already gone. */ }
        resolve_exit();
      }, this.close_timeout_ms);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve_exit();
      });
    });
  }

  /** Handle unexpected disconnect or child exit: close interactions before rejecting active turns. */
  fault(error) {
    if (this.closed || this.fault_error) return;
    this.fault_error = error;
    if (this.active_turn) this.active_turn.accept_callbacks = false;
    this.interactions.close_all('closed');
    this.reject_all_rpcs(error);
    this.options.on_disconnect?.(error);
  }

  /** Reject and clear all in-flight client-to-server JSON-RPC requests. */
  reject_all_rpcs(error) {
    for (const [id, entry] of this.pending_rpcs.entries()) {
      this.pending_rpcs.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  /** Ensure a session has been opened and the transport is still usable. */
  require_session() {
    if (this.closed) throw new AcpError('unavailable', 'ACP client is closed');
    if (this.fault_error) throw this.fault_error;
    if (!this.session_id) throw new AcpError('unavailable', 'No ACP session is open');
    return this.session_id;
  }

  /** Write one NDJSON frame to `stdin` if writable. */
  write_frame(payload) {
    if (!this.is_transport_writable()) return false;
    try {
      this.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** Send a JSON-RPC 2.0 request with an auto-incremented ID. */
  send_request(method, params, timeout_ms = this.command_timeout_ms) {
    return this.send_request_with_id(this.next_rpc_id++, method, params, timeout_ms, true);
  }

  /** Send a JSON-RPC 2.0 request with a specific ID and optional timeout. */
  send_request_with_id(id, method, params, timeout_ms, close_on_timeout) {
    if (!this.is_transport_writable()) {
      return Promise.reject(this.fault_error || new AcpError('unavailable', `Cannot send ${method}: transport closed`));
    }
    return new Promise((resolve_rpc, reject_rpc) => {
      const timer = timeout_ms && timeout_ms > 0 ? setTimeout(() => {
        this.pending_rpcs.delete(id);
        const error = new AcpError('timeout', `ACP request ${method} timed out after ${timeout_ms}ms`, {
          diagnostic: this.stderr_tail,
        });
        if (close_on_timeout) this.fault(error);
        reject_rpc(error);
      }, timeout_ms) : null;
      this.pending_rpcs.set(id, { method, timer, resolve: resolve_rpc, reject: reject_rpc });
      if (!this.write_frame({ jsonrpc: '2.0', id, method, params })) {
        this.pending_rpcs.delete(id);
        clearTimeout(timer);
        reject_rpc(this.fault_error || new AcpError('unavailable', `Failed to write ${method}`));
      }
    });
  }

  /** Parse and route one stdout line in wire order. */
  handle_stdout_line(line) {
    if (this.closed || this.fault_error) return;
    const trimmed = line.trim();
    if (!trimmed) return;
    let message = null;
    if (trimmed.startsWith('{')) {
      try { message = JSON.parse(trimmed); } catch { message = null; }
    }
    if (!message || message.jsonrpc !== '2.0') {
      this.stderr_tail = `${this.stderr_tail}\n${trimmed}`.slice(-ACP_STDERR_LIMIT);
      this.options.on_stdout_line?.(line);
      return;
    }
    if (typeof message.method === 'string') return this.handle_incoming_rpc(message);
    if (Object.hasOwn(message, 'id')) this.handle_rpc_response(message);
  }

  /** Route server-to-client notifications (`session/update`) and requests (`request_permission`, `elicitation/create`). */
  handle_incoming_rpc(message) {
    const method = normalize_incoming_method(message.method);
    const has_id = Object.hasOwn(message, 'id') && message.id !== null && message.id !== undefined;
    if (method === 'session/update' && !has_id) {
      const params = message.params;
      if (!params || typeof params.sessionId !== 'string' || !params.update) return;
      if (this.opening_updates && !this.session_id) {
        this.opening_updates.push(params);
        return;
      }
      if (params.sessionId === this.session_id) {
        const kind = params.update?.sessionUpdate;
        const is_turn_stream = kind === 'agent_message_chunk' || kind === 'agent_thought_chunk'
          || kind === 'tool_call' || kind === 'tool_call_update';
        if (!is_turn_stream || this.active_turn?.accept_callbacks) this.tracker.handle(params.update);
      }
      return;
    }
    if (!has_id) {
      this.options.on_notification?.(method, message.params);
      return;
    }
    if (!this.can_accept_interaction(message.params)) {
      this.reject_unaccepted_interaction(method, message.id);
      return;
    }
    if (method === 'session/request_permission') return this.interactions.handle_permission(message.id, message.params);
    if (method === 'elicitation/create') return this.interactions.handle_question(message.id, message.params);
    this.write_frame({
      jsonrpc: '2.0', id: message.id,
      error: { code: -32601, message: `Unsupported ACP client method: ${message.method}` },
    });
  }

  /** Check whether an incoming interaction request belongs to the active session and open prompt chain. */
  can_accept_interaction(params) {
    if (!this.session_id || !this.active_turn?.accept_callbacks) return false;
    return !params?.sessionId || params.sessionId === this.session_id;
  }

  /** Immediately cancel or reject a late/out-of-turn interaction request without surfacing it upward. */
  reject_unaccepted_interaction(method, rpc_id) {
    if (method === 'session/request_permission') {
      this.write_frame({ jsonrpc: '2.0', id: rpc_id, result: { outcome: { outcome: 'cancelled' } } });
    } else if (method === 'elicitation/create') {
      this.write_frame({ jsonrpc: '2.0', id: rpc_id, result: { action: 'cancel' } });
    } else {
      this.write_frame({ jsonrpc: '2.0', id: rpc_id, error: { code: -32601, message: 'Unsupported method' } });
    }
  }

  /** Settle a pending client-to-server JSON-RPC request in wire order. */
  handle_rpc_response(message) {
    const entry = this.pending_rpcs.get(message.id);
    if (!entry) return;
    this.pending_rpcs.delete(message.id);
    clearTimeout(entry.timer);
    if (this.active_turn?.request_ids.delete(message.id) && this.active_turn.awaiting_responses > 0) {
      this.tracker.flush_message();
      this.active_turn.awaiting_responses -= 1;
      if (this.active_turn.awaiting_responses === 0) {
        this.active_turn.accept_callbacks = false;
        this.interactions.close_all('closed');
        this.active_turn.final_notes = [...this.tracker.notes];
      }
    }
    if (message.error) {
      entry.reject(new AcpError('rpc_error', message.error.message || `${entry.method} failed`, {
        rpc_code: message.error.code,
        rpc_data: message.error.data,
        diagnostic: this.stderr_tail,
      }));
      return;
    }
    entry.resolve(message.result);
  }
}

/** Shared `events` helper for parsing `codiscuss.entry` lines written by `AcpClient`. */
export const acp_events = {
  detail(event) {
    return event?.type === 'codiscuss.entry' && event.entry ? [event.entry] : [];
  },
};
