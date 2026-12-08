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

/** Form the one-turn payload from authoritative execution data, not the runner's assembled prompt. */
export function grok_turn_payload(turn) {
  if (!turn?.ticket || !Number.isSafeInteger(turn.execution_id) || !Number.isSafeInteger(turn.message_id) || typeof turn.task !== 'string')
    throw not_sent(new Error('missing_bot_turn'));
  return { ticket: turn.ticket, execution_id: turn.execution_id, sent_at: new Date().toISOString(),
    message_id: turn.message_id, task: turn.task,
    ...(Number.isSafeInteger(turn.reply_to_id) ? { reply_to_id: turn.reply_to_id } : {}),
    ...(Number.isSafeInteger(turn.receipt_id) ? { receipt_id: turn.receipt_id } : {}),
    read_context_hint: true };
}

/** Build a Routine prompt that uses only the Bot-specific MCP tools. */
export function grok_routine_prompt(mcp_name) {
  return [
    '创建一个由 Webhook 触发的 Routine。读取 JSON 里的 ticket、task、execution_id 和 sent_at（UTC）。',
    `共议回传使用 MCP 服务器 ${mcp_name}；凡需要 ticket 的工具都必须原样传递本次 ticket。`,
    '没有 execution_id 且 task 为 ping 时，直接调用 codiscuss_submit_answer 提交 pong，不读房间、不报进度。',
    '正式任务第一步先调用 codiscuss_report_progress 简短汇报已开始处理，再按需调用 codiscuss_read_context。',
    '按消息编号查原文用 codiscuss_message_view；按作者、关键词和类型查用 codiscuss_message_list；点名前用 codiscuss_room_view 查显示名。',
    '用 codiscuss_task_view 查看讨论题目、阅读截止点和排队请求。可用 codiscuss_decline_requests 拒接自己的未开始请求。交卷可用 also_request_ids 一并关闭已回答的请求；等用户时传 awaiting_user=true。',
    '从专窗跨房时，用 codiscuss_list_rooms 列出可访问的协作房间。用 codiscuss_room_ask 向目标主持人提问，重试沿用相同 submission_id。收到带 receipt_id 的回信任务后，用 codiscuss_room_reply 读取回执和答复。可沿用目标房间编号继续提问。',
    '需要读取消息附件时，用本次 ticket、附件所在 room_id 和查询返回的 attachment_id 调用 codiscuss_read_attachment；有 next_offset 时按它继续读。',
    '需要回传文件时，调用 codiscuss_upload_attachment(ticket, file_name, content_type, data_base64)，单个文件最多 90 KiB。将返回的 attachment_id 按引用顺序放进 codiscuss_submit_answer 的 attachment_ids，正文可引用返回的 placeholder。',
    '只有独立主动推送才调用 codiscuss_post_proactive，无需 ticket；不能用它代替任务交卷。',
    '执行耗时操作（如拉代码、读网页或长分析）或切换阶段时，先调用 codiscuss_report_progress 简短汇报当前进度。',
    '只有 Grok 系统弹出工具审批并挂起，必须等用户点击时，才在 codiscuss_report_progress 传 waiting_approval=true。',
    '运行结束前必须调用 codiscuss_submit_answer，交回最终答案或需要用户用文字确认、批准的具体问题。绝不能只调用 codiscuss_report_progress 就结束。',
    '交卷失败时只重交同一 ticket 和同一答案，不另建会话或发消息。',
    '在 Grok 的运行总结记录 execution_id 和 sent_at，方便核对本次触发。',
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
    turn: { ticket, execution_id, message_id: message.id, task: message.text, reply_to_id: message.reply_to,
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
