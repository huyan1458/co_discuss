import { randomUUID } from 'node:crypto';

const READ_SELECTION = 'icube.chat.localThread.readSelection';
const SELECTION_DEADLINE_MS = 5_000;
const MAX_MODEL_FUNCTIONS = 32;
const MAX_SELECTION_LENGTH = 1_024;

function selection_text(value) {
  return typeof value === 'string' && value.length <= MAX_SELECTION_LENGTH ? value.trim() : '';
}

function selected_model(selection) {
  if (selection?.mode === 'auto') return { mode: 'auto' };
  if (selection?.mode !== 'manual') return null;
  const model = selection_text(selection.model?.modelName);
  if (!model) return null;
  const config_name = selection_text(selection.model?.configName);
  const effort = selection_text(selection.thinking);
  return { mode: 'manual', model, ...(config_name && { config_name }), ...(effort && { effort }),
    ...(typeof selection.maxMode === 'boolean' && { max_mode: selection.maxMode }) };
}

/**
 * Read the saved model selection for a room-owned TRAE CN thread.
 * Call from its dedicated extension host, with the session ID already verified by the desktop adapter.
 * Returns metadata keyed by TRAE's model function, or null when unavailable.
 */
export async function read_trae_selection(execute_command, session_id) {
  if (typeof execute_command !== 'function' || selection_text(session_id) !== session_id || !session_id) return null;
  const connection_id = randomUUID();
  const deadline = Date.now() + SELECTION_DEADLINE_MS;
  let response;
  let timer;
  try {
    response = await Promise.race([
      execute_command(READ_SELECTION, { threadId: session_id, connectionId: connection_id, deadline }),
      new Promise(resolve => { timer = setTimeout(resolve, SELECTION_DEADLINE_MS); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  const data = response?.data;
  if (response?.code !== 0 || data?.threadId !== session_id || data.connectionId !== connection_id
      || Date.now() >= deadline || !data.models || Array.isArray(data.models) || typeof data.models !== 'object') return null;
  const functions = Object.entries(data.models);
  if (functions.length > MAX_MODEL_FUNCTIONS) return null;
  const selections = functions.filter(([label]) => /^[a-z][a-z0-9_]{0,63}$/.test(label) && label !== 'constructor')
    .map(([label, selection]) => [label, selected_model(selection)]).filter(([, selection]) => selection);
  return selections.length ? Object.fromEntries(selections) : null;
}

function token_count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Normalize TRAE CN's raw model_config and token_usage payloads for one bound turn.
 * The producer must bind both payloads to the same room-owned session and turn before passing them in.
 */
export function normalize_trae_turn(model_config, token_usage) {
  const model = selection_text(model_config?.model_name) || selection_text(model_config?.config_name);
  const used = token_count(token_usage?.last_turn_total_tokens);
  const window = token_count(token_usage?.max_tokens);
  const context = used !== undefined ? { used, ...(window > 0 && { window }) } : null;
  const turn = Object.fromEntries(Object.entries({
    input: token_count(token_usage?.input),
    output: token_count(token_usage?.output),
    cache_read: token_count(token_usage?.cache_read_input_tokens),
    cache_write: token_count(token_usage?.cache_creation_input_tokens),
  }).filter(([, value]) => value !== undefined));
  const usage = context || Object.keys(turn).length ? { ...(context && { context }),
    ...(Object.keys(turn).length > 0 && { turn }) } : null;
  return { settings: { ...(model && { model }) }, usage };
}
