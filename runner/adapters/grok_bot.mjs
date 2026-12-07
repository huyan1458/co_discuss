import { createHash, createHmac } from 'node:crypto';

import { t } from '../i18n.mjs';
import { adapter_capabilities } from './profiles.mjs';
import { not_sent } from './common.mjs';

const WEBHOOK_TIMEOUT_MS = 15_000;
const MAX_REMOTE_WAIT_MS = 20 * 60_000;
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

/** Form the one-turn payload from authoritative execution data, not the runner's assembled prompt. */
export function grok_turn_payload(turn) {
  if (!turn?.ticket || !Number.isSafeInteger(turn.message_id) || typeof turn.task !== 'string')
    throw not_sent(new Error('missing_bot_turn'));
  return { ticket: turn.ticket, message_id: turn.message_id, task: turn.task,
    ...(Number.isSafeInteger(turn.reply_to_id) ? { reply_to_id: turn.reply_to_id } : {}),
    read_context_hint: true };
}

/** Build a Routine prompt that uses only the Bot-specific MCP tools. */
export function grok_routine_prompt(mcp_name) {
  return [
    '创建一个由 Webhook 触发的 Routine，每次执行读取 JSON 里的 ticket 和 task。',
    `只使用 MCP 服务器 ${mcp_name} 的以下工具，并始终原样传递本次 ticket。`,
    'task 为 ping 时，调用 codiscuss_submit_answer 提交 pong，不读取房间。',
    '正式任务按需调用 codiscuss_read_context，然后处理 task。',
    '执行耗时操作（如拉代码、读网页或长分析）或切换阶段时，先调用 codiscuss_report_progress 简短汇报当前进度。',
    '需要用户批准时，调用 codiscuss_report_progress 并传 waiting_approval=true。',
    '完成后调用 codiscuss_submit_answer 交回答案，无需另外发送消息。',
    '交卷失败时只重交同一 ticket 和同一答案，不另建会话或发消息。',
  ].join('\n');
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
  const { system_kind, external_bot } = await api(config, '');
  if (system_kind !== 'steward_bot' || external_bot?.adapter !== 'grok_bot') throw new Error('invalid_bot_room_state');
  const settings = moss_bot_delivery(home, external_bot.bot_id, room, external_bot.adapter);
  const request = requests?.find(item => item.status === 'delivering');
  if (!Number.isSafeInteger(request?.id) || !Number.isSafeInteger(request.message_id)) throw new Error('missing_bot_turn');
  const tail = `/executions/${execution_id}`, message = await api(config, `/messages/${request.message_id}`);
  if (message.withdrawn || typeof message.text !== 'string') throw new Error('missing_bot_turn');
  const ticket = createHmac('sha256', settings.mcp_token).update(JSON.stringify([room, execution_id, request.id])).digest('base64url');
  await api(config, tail, { action: 'bot-ticket', request_id: request.id,
    ticket_hash: createHash('sha256').update(ticket).digest('hex') });
  return { settings, status: () => api(config, tail),
    report_failure: error => record_moss_bot_health(home, external_bot.bot_id, error),
    turn: { ticket, message_id: message.id, task: message.text, reply_to_id: message.reply_to } };
}

function record_delivery_failure(remote, error) {
  try { remote.report_failure?.(error); }
  catch { /* Health reporting must not hide the actual delivery outcome. */ }
}

/** Let the existing runner own the lease and report only while the execution remains open. */
function track_remote_turn(remote, task) {
  if (!remote.status) return;
  const after = (delay, callback) => setTimeout(async () => {
    try {
      const state = await remote.status();
      if (LIVE_REMOTE.has(state.status)) callback(state);
    } catch { /* The runner already owns lease and connection recovery. */ }
  }, delay).unref();
  after(adapter_capabilities('grok_bot').remote_approval_wait_seconds * 1000, state => {
    if (!state.external_bot_progress && !state.external_bot_activity_at)
      task.on_note?.(t('外部 Bot 响应时间较长或正在等待批准'));
  });
  after(MAX_REMOTE_WAIT_MS, () => {
    record_delivery_failure(remote, 'mcp_callback_timeout');
    task.on_failure?.(t('等待外部 Bot 超时'), { retryable: false });
    task.on_exit?.();
  });
}

/** Bind a remote turn without launching or exposing the local workspace. */
export const grok_bot = {
  id: 'grok_bot',
  external_url: 'https://grok.com',
  desktop_download_url: 'https://grok.com/bot/download',
  webhook_settings: grok_webhook_settings,
  routine_prompt: grok_routine_prompt,
  webhook: post_grok_webhook,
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
      record_delivery_failure(remote, 'webhook_not_accepted');
      throw new Error(`grok_webhook_rejected (${result.status})`);
    }
    track_remote_turn(remote, task);
    return { capabilities: adapter_capabilities('grok_bot').delivery };
  },
};
