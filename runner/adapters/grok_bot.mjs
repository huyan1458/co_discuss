import { createHash, createHmac } from 'node:crypto';

import { t } from '../i18n.mjs';
import { adapter_capabilities } from './profiles.mjs';
import { not_sent } from './common.mjs';

const WEBHOOK_TIMEOUT_MS = 15_000;
const MAX_REMOTE_WAIT_MS = 60 * 60_000;
const STATUS_RETRY_MS = [15_000, 30_000];
const LIVE_REMOTE = new Set(['dispatched', 'started']);

/** Accept a pasted key or complete Authorization header without retaining the prefix. */
export function clean_webhook_token(value) {
  return typeof value === 'string'
    ? value.trim().replace(/^Authorization:\s*/i, '').replace(/^Bearer\s+/i, '').trim() : '';
}

/** Validate this adapter's private Webhook configuration, not a URL from the Bot. */
export function grok_webhook_settings(input) {
  const url = new URL(input.webhook_url);
  const token = clean_webhook_token(input.webhook_token);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !token || /[^\x21-\x7e]/.test(token))
    throw new Error('invalid_grok_webhook');
  return { webhook_url: url.href, webhook_token: token };
}

/** Send only the current turn or test payload. Never forward credentials across a redirect. */
export async function post_grok_webhook(settings, body, { fetcher = fetch, signal } = {}) {
  const { webhook_url, webhook_token } = grok_webhook_settings(settings);
  const timeout = AbortSignal.timeout(WEBHOOK_TIMEOUT_MS);
  try {
    const response = await fetcher(webhook_url, { method: 'POST', redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { authorization: `Bearer ${webhook_token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    void response.body?.cancel().catch(() => {});
    return { accepted: response.ok, status: response.status };
  } catch {
    // Network errors can contain the private URL, and a lost reply does not imply the wake-up failed.
    return { accepted: false, status: 0 };
  }
}

/** Classify the transport outcome for delivery and connection checks. */
function webhook_failure(status) {
  if (status === 0) return { code: 'webhook_unreachable', message: t('无法连接 Webhook，请检查网络或代理后重试。') };
  if (status === 429) return { code: 'webhook_rate_limited', message: t('Webhook 触发频率达到上限，请稍后重试。') };
  return { code: 'webhook_not_accepted', message: `grok_webhook_rejected (${status})` };
}

/** Form the one-turn payload from authoritative execution data, not the runner's assembled prompt. */
export function grok_turn_payload(turn) {
  if (!turn?.ticket || !Number.isSafeInteger(turn.execution_id) || !Number.isSafeInteger(turn.message_id) || typeof turn.task !== 'string')
    throw not_sent(new Error('missing_bot_turn'));
  const characters = Array.from(turn.task);
  return { ticket: turn.ticket, execution_id: turn.execution_id, sent_at: new Date().toISOString(),
    message_id: turn.message_id, task: characters.length > 6000 ? characters.slice(0, 6000).join('') : turn.task,
    ...(characters.length > 6000 ? { task_truncated: true } : {}),
    ...(Number.isSafeInteger(turn.reply_to_id) ? { reply_to_id: turn.reply_to_id } : {}),
    ...(Number.isSafeInteger(turn.receipt_id) ? { receipt_id: turn.receipt_id } : {}),
    read_context_hint: true };
}

/** Build a Routine prompt that uses only the Bot-specific MCP tools. */
export function grok_routine_prompt(mcp_name) {
  return '创建一个由 Webhook 触发的 Routine。' + routine_rules(mcp_name);
}

/** Update an existing Routine without replacing its webhook. */
export function grok_routine_update_prompt(mcp_name) {
  return '将本 Routine 的指令整体替换为以下内容（保留原 Webhook 不变）：\n' + routine_rules(mcp_name);
}

function routine_rules(mcp_name) {
  return [
    "收到 Webhook 时，读取 JSON 里的 ticket、task、message_id、execution_id、sent_at（UTC）、task_truncated 和 receipt_id。",
    `协作工具都在 MCP 服务器 ${mcp_name.trim()} 上。凡是需要 ticket 的工具，都原样传入本次 ticket。`,
    "没有 execution_id 且 task 为 ping 时，直接调用 codiscuss_submit_answer 提交 pong，其他什么都不做。",
    "正式任务的第一步，调用 codiscuss_report_progress，text 写“开始处理”，prompt_version 传 2。每次都先读完它返回的协作规则，再照规则办事。",
    "task_truncated 为 true 时，先用 codiscuss_message_view 读取 message_id 对应的原文。有 receipt_id 时，用 codiscuss_room_reply 读取回信。需要专项规范时，调用 codiscuss_guide(ticket, topic)。",
    "运行结束前，必须调用 codiscuss_submit_answer，交回最终答案，或者需要用户确认的具体问题。不能只汇报进度就结束。交卷失败时，只用同一 ticket 和同一答案重试。",
    "在 Grok 的运行总结里记录 execution_id 和 sent_at。",
  ].join('\n');
}

/** A scheduled run's window line reads "定时汇报：…"; the Bot gets only the schedule's own prompt as its task. */
export function bot_task_text(message) {
  const events = message.texts?.template === 'steward_scheduled' && message.texts.text?.params?.events;
  return typeof events === 'string' && events ? events : message.text;
}

/** Resolve the already registered local room and issue a stable per-execution ticket. */
async function registered_turn(context) {
  const { configuration_snapshot, read_registry, registered_identity } = await import('../discussion_service.mjs');
  const { api } = await import('../discussion_runner.mjs');
  const { moss_bot_delivery, record_moss_bot_health } = await import('../moss_bots.mjs');
  const { steward_site } = await import('../steward.mjs');
  const { home, room, site, execution_id, requests } = context || {};
  if (!home || site !== steward_site(home) || !Number.isSafeInteger(execution_id)) throw new Error('missing_bot_turn');
  const path = read_registry(home).find(item => {
    const identity = registered_identity(item);
    return identity?.site === site && identity.room === room;
  });
  if (!path) throw new Error('missing_bot_room');
  const { config } = configuration_snapshot(path);
  if (config.site !== site || config.room !== room) throw new Error('invalid_bot_room_state');
  const tail = `/executions/${execution_id}`;
  const { system_kind, external_bot } = await api(config, '');
  if (system_kind !== 'steward_bot' || external_bot?.adapter !== 'grok_bot') throw new Error('invalid_bot_room_state');
  const bot_id = external_bot.bot_id;
  const settings = moss_bot_delivery(home, bot_id, room, 'grok_bot');
  const request = requests?.find(item => item.status === 'delivering');
  if (!Number.isSafeInteger(request?.id) || !Number.isSafeInteger(request.message_id)) throw new Error('missing_bot_turn');
  const message = typeof request.source_question === 'string' && request.source_question
    ? { id: request.message_id, text: request.source_question }
    : await api(config, `/messages/${request.message_id}`);
  if (message.withdrawn || typeof message.text !== 'string') throw new Error('missing_bot_turn');
  const ticket = createHmac('sha256', settings.mcp_token).update(JSON.stringify([room, execution_id, request.id])).digest('base64url');
  await api(config, tail, { action: 'bot-ticket', request_id: request.id,
    ticket_hash: createHash('sha256').update(ticket).digest('hex') });
  return { settings, status: () => api(config, tail),
    report_failure: error => record_moss_bot_health(home, bot_id, error),
    turn: { ticket, execution_id, message_id: message.id, task: bot_task_text(message), reply_to_id: message.reply_to,
      receipt_id: request.purpose === 'notice' && message.relay_review_message_id === message.id ? message.id : undefined } };
}

function record_delivery_failure(remote, error) {
  try { remote.report_failure?.(error); }
  catch { /* Health reporting must not hide the actual delivery outcome. */ }
}

/** Let the existing runner own the lease and report only while the execution remains open. */
function track_remote_turn(remote, task) {
  if (!remote.status) return;
  const after = (delay, callback, retries = 0) => setTimeout(async () => {
    let state;
    try { state = await remote.status(); }
    catch {
      if (callback === check_timeout) {
        if (retries < STATUS_RETRY_MS.length) after(STATUS_RETRY_MS[retries], callback, retries + 1);
        else {
          task.on_failure?.(t('无法确认外部 Bot 执行状态'), { retryable: false });
          task.on_exit?.();
        }
      }
      return;
    }
    if (LIVE_REMOTE.has(state.status)) callback(state);
  }, delay).unref();
  after(adapter_capabilities('grok_bot').remote_approval_wait_seconds * 1000, state => {
    if (!state.external_bot_progress && !state.external_bot_activity_at)
      task.on_note?.(t('外部 Bot 处理时间较长，或在等待你批准'));
  });
  function check_timeout(state) {
    // This timestamp only advances on progress reports, including explicit requests for approval.
    const progress_at = (state.external_bot_progress?.updated_at ?? 0) * 1000;
    const remaining = progress_at + MAX_REMOTE_WAIT_MS - Date.now();
    if (progress_at && remaining > 0) {
      after(remaining, check_timeout);
      return;
    }
    record_delivery_failure(remote, 'remote_execution_timeout');
    task.on_failure?.(t('等待外部 Bot 回传超时'), { retryable: false });
    task.on_exit?.();
  }
  after(MAX_REMOTE_WAIT_MS, check_timeout);
}

/** Bind a remote turn without launching or exposing the local workspace. */
export const grok_bot = {
  id: 'grok_bot',
  external_url: 'https://grok.com',
  desktop_download_url: 'https://grok.com/bot/download',
  webhook_settings: grok_webhook_settings,
  routine_prompt: grok_routine_prompt,
  routine_update_prompt: grok_routine_update_prompt,
  webhook: post_grok_webhook,
  webhook_failure,
  async deliver(_config, _binding, task) {
    let remote;
    try { remote = task.remote_bot || await registered_turn(task.api_context); }
    catch (error) { throw not_sent(error); }
    const payload = grok_turn_payload(remote?.turn);
    let result;
    try { result = await post_grok_webhook(remote.settings, payload, { signal: remote.signal }); }
    catch (error) {
      record_delivery_failure(remote, 'webhook_not_accepted');
      throw error;
    }
    if (!result.accepted) {
      const failure = webhook_failure(result.status);
      record_delivery_failure(remote, failure.code);
      throw new Error(failure.message);
    }
    track_remote_turn(remote, task);
    return { capabilities: adapter_capabilities('grok_bot').delivery };
  },
};
