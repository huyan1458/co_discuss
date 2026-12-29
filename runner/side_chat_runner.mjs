/**
 * Independent multi-turn side chat runner (`backend/side_chat.py`).
 *
 * - Polls active side chats and runs pending questions without blocking main room deliveries.
 * - Serializes turns per `side_chat_id`, allowing different side chats to run concurrently.
 * - On a side chat's first turn (no `session_id` and no answered message yet), calls the adapter
 *   layer's `side_chat_fork` and writes back `mode`, `session_id`, and `fallback_reason` via `start`.
 * - Subsequent turns reuse the side chat's own `session_id` without calling `side_chat_fork` again.
 * - Always enforces read-only permissions (`project_access: 'read'`).
 * - Strictly follows red line 9: no branching by software name.
 */
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { side_chat_fork as default_side_chat_fork } from './adapters/index.mjs';

export const SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT =
  '你是旁路多轮侧聊，主任务可能仍在推进，只回答问题，不要继续或重做主任务，也不要修改项目文件。';
export const SIDE_CHAT_PORTABLE_NOTE =
  '文本交接模式，不含未输出内部状态。以下是基于最近已完成轮次的上下文摘录，仅供参考：';
export const SIDE_CHAT_REPLY_LIMIT = 20000;
export const SIDE_CHAT_REASON_LIMIT = 500;

/**
 * Determine whether this turn is the first turn of a side chat.
 * Once a side chat has a `session_id` or at least one answered message, subsequent turns continue it.
 */
export function is_first_side_chat_turn(side_chat) {
  if (!side_chat) return true;
  if (typeof side_chat.session_id === 'string' && side_chat.session_id.trim()) return false;
  const messages = Array.isArray(side_chat.messages) ? side_chat.messages : [];
  return !messages.some(item => item?.status === 'answered');
}

/**
 * Force read-only permissions for side chat delivery without mutating the original profile.
 */
export function readonly_side_chat_profile(profile) {
  if (!profile || typeof profile !== 'object') return { project_access: 'read', ask_on_exceed: false };
  return { ...profile, project_access: 'read', ask_on_exceed: false };
}

/**
 * Build the prompt sent to the adapter for a side chat message.
 * Always leads with `boundary_prompt`. On the first turn in `portable` mode with context,
 * appends the completed-turn excerpt and states that internal unprinted state is not included.
 */
export function build_side_chat_prompt({ side_chat, message, mode, portable_context, first_turn }) {
  const boundary = (side_chat?.boundary_prompt || SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT).trim();
  const parts = [boundary];
  const is_first = first_turn !== undefined ? Boolean(first_turn) : is_first_side_chat_turn(side_chat);
  const context_text = typeof portable_context?.text === 'string' ? portable_context.text.trim() : '';
  if (is_first && mode === 'portable' && context_text) {
    parts.push(`${SIDE_CHAT_PORTABLE_NOTE}\n\n${context_text}`);
  }
  const question = typeof message?.text === 'string' ? message.text.trim() : '';
  if (question) parts.push(question);
  return parts.join('\n\n');
}

function default_stop(child) {
  if (!child || typeof child.kill !== 'function') return;
  try { child.kill(); } catch { /* Already exited. */ }
}

function clip(value, limit) {
  return String(value ?? '').slice(0, limit);
}

/**
 * Manages polling, serial-per-chat execution, fork/portable fallback, and lifecycle reporting
 * for independent side chats in one room.
 */
export class SideChatRunner {
  constructor({
    config,
    store = null,
    api,
    deliver,
    side_chat_fork = default_side_chat_fork,
    request_stop = default_stop,
    log = () => {},
    home = homedir(),
    env = process.env,
  }) {
    this.config = config;
    this.store = store;
    this.api = api;
    this.deliver = deliver;
    this.side_chat_fork = side_chat_fork;
    this.request_stop = request_stop;
    this.log = log;
    this.home = home;
    this.env = env;
    /** @type {Map<number, { side_chat_id: number, message_id: number, child: any, stopping: boolean, stop_reason: string, promise: Promise<void>, finish_stopped: (() => void)|null }>} */
    this.turns = new Map();
    this.polling = false;
  }

  /** Stop a running side chat turn by `side_chat_id`. Returns true if a live turn was signaled. */
  stop_side_chat(side_chat_id, reason = '已停止') {
    const turn = this.turns.get(side_chat_id);
    if (!turn) return false;
    turn.stopping = true;
    turn.stop_reason = reason;
    if (turn.child) this.request_stop(turn.child);
    else turn.finish_stopped?.();
    return true;
  }

  /** Stop any live turns whose side chat is no longer active or whose message is no longer running. */
  stop_voided(active_chats = []) {
    const active_ids = new Set(active_chats.map(chat => chat.id));
    for (const [chat_id, turn] of this.turns) {
      if (!active_ids.has(chat_id)) this.stop_side_chat(chat_id, '侧聊已关闭或归档');
    }
  }

  /** Send a lifecycle action (`start`, `reply`, `fail`, `stop`) for one side chat message. */
  async report(side_chat_id, message_id, payload) {
    try {
      await this.api(this.config, `/side-chats/${side_chat_id}/messages/${message_id}`, payload);
      return true;
    } catch (error) {
      this.log(`侧聊 #${side_chat_id} 消息 #${message_id} ${payload.action} 未能上报：${error.message}`);
      return false;
    }
  }

  /** Await all currently running side chat turns. */
  async wait_idle() {
    while (this.turns.size > 0) {
      await Promise.allSettled([...this.turns.values()].map(turn => turn.promise));
    }
  }

  /**
   * Poll active side chats and dispatch at most one pending message per idle `side_chat_id`.
   * Different side chats execute concurrently without blocking the caller.
   */
  async tick(members = []) {
    if (this.polling) return [];
    this.polling = true;
    const started = [];
    try {
      const list_res = await this.api(this.config, '/side-chats?status=active');
      const chats = Array.isArray(list_res?.side_chats) ? list_res.side_chats : [];
      this.stop_voided(chats);
      const member_by_id = new Map(
        (Array.isArray(members) ? members : []).map(member => [member.id, member]),
      );
      for (const summary of chats) {
        if (this.turns.has(summary.id)) continue;
        let detail;
        try {
          detail = await this.api(this.config, `/side-chats/${summary.id}`);
        } catch (error) {
          this.log(`读取侧聊 #${summary.id} 失败：${error.message}`);
          continue;
        }
        const messages = Array.isArray(detail?.messages) ? detail.messages : [];
        // Any message still marked `running` without a live turn was interrupted by a restart.
        for (const msg of messages) {
          if (msg?.status === 'running') {
            await this.report(summary.id, msg.id, {
              action: 'fail',
              reason: '本机服务重启，这轮侧聊已中断',
            });
          }
        }
        const next = messages.find(msg => msg?.status === 'pending');
        if (!next) continue;
        const member = member_by_id.get(detail.parent_member_id);
        const promise = this.run_turn(detail, next, member);
        started.push(promise);
      }
      return started;
    } finally {
      this.polling = false;
    }
  }

  /** Execute one side chat message inside the reserved `side_chat_id` slot. */
  async run_turn(side_chat, message, member) {
    const turn = {
      side_chat_id: side_chat.id,
      message_id: message.id,
      child: null,
      stopping: false,
      stop_reason: '',
      finish_stopped: null,
      promise: null,
    };
    this.turns.set(side_chat.id, turn);
    const work = this._execute_turn(side_chat, message, member, turn).finally(() => {
      if (this.turns.get(side_chat.id) === turn) this.turns.delete(side_chat.id);
    });
    turn.promise = work;
    return work;
  }

  async _execute_turn(side_chat, message, member, turn) {
    const profile = member ? this.config.participants?.[member.name] : null;
    if (!member || !profile) {
      await this.report(side_chat.id, message.id, {
        action: 'fail',
        reason: '找不到侧聊关联的成员配置',
      });
      return;
    }

    const ro_profile = readonly_side_chat_profile(profile);
    const first_turn = is_first_side_chat_turn(side_chat);
    let mode = side_chat.mode === 'native' ? 'native' : 'portable';
    let session_id = typeof side_chat.session_id === 'string' ? side_chat.session_id : '';
    let fork = null;
    let fallback_reason = typeof side_chat.fallback_reason === 'string' ? side_chat.fallback_reason : '';

    if (first_turn) {
      const parent_session_id = side_chat.parent_session_id
        || this.store?.binding?.(member.name)?.session_id
        || '';
      let forked;
      try {
        forked = await this.side_chat_fork(ro_profile, parent_session_id, {
          always: true,
          home: this.home,
          env: this.env,
          executions: [],
        });
      } catch (error) {
        forked = {
          mode: 'portable',
          session_id: '',
          fork: null,
          based_on: 'last_completed_turn',
          fallback_reason: String(error?.message || error || 'branch_failed'),
        };
      }
      mode = forked?.mode === 'native' ? 'native' : 'portable';
      session_id = typeof forked?.session_id === 'string' ? forked.session_id : '';
      fork = forked?.fork || null;
      fallback_reason = mode === 'native'
        ? ''
        : clip(forked?.fallback_reason || 'unsupported', SIDE_CHAT_REASON_LIMIT);
    }

    if (turn.stopping) {
      await this.report(side_chat.id, message.id, {
        action: 'stop',
        reason: clip(turn.stop_reason || '已停止', SIDE_CHAT_REASON_LIMIT),
        mode,
        session_id,
        fallback_reason,
      });
      return;
    }

    const started = await this.report(side_chat.id, message.id, {
      action: 'start',
      mode,
      session_id,
      fallback_reason,
    });
    if (!started) return;

    const prompt = build_side_chat_prompt({
      side_chat,
      message,
      mode,
      portable_context: side_chat.portable_context,
      first_turn,
    });
    const chat_history = (Array.isArray(side_chat.messages) ? side_chat.messages : [])
      .filter(item => item.id !== message.id && item.status === 'answered')
      .map(item => ({ text: item.text, reply: item.reply }));

    const base_dir = this.config.directory ? join(this.config.directory, 'side-chats', String(side_chat.id)) : '';
    if (base_dir) {
      try { mkdirSync(base_dir, { recursive: true }); } catch { /* Best-effort runtime dir. */ }
    }

    const notes = [];
    let observed_session_id = session_id;
    let settled = false;
    let settle_fn;
    const ended = new Promise(resolve => { settle_fn = resolve; });
    const settle = outcome => {
      if (settled) return;
      settled = true;
      settle_fn(outcome || {});
    };
    turn.finish_stopped = () => settle({ stopped: true });

    const binding = { session_id, ...(fork ? { fork } : {}) };
    const task = {
      id: `side-chat-${side_chat.id}-${message.id}`,
      participant: member.name,
      directory: this.config.directory || '',
      member_directory: base_dir,
      draft_directory: base_dir,
      extra_directories: [],
      attachment_directories: [],
      skill_roots: [],
      skill_directories: [],
      access_path: '',
      scene: 'chat',
      chat: true,
      chat_history,
      side_chat: true,
      prompt,
      inbox: false,
      profile: ro_profile,
      role: 'member',
      on_binding: next_session => {
        if (typeof next_session === 'string' && next_session) observed_session_id = next_session;
        else if (typeof next_session?.session_id === 'string' && next_session.session_id) {
          observed_session_id = next_session.session_id;
        }
      },
      on_process: child => {
        turn.child = child;
        child?.once?.('close', () => {
          if (turn.stopping) settle({ stopped: true });
        });
        if (turn.stopping) this.request_stop(child);
      },
      on_output: () => {},
      on_activity: () => {},
      on_note: text => {
        if (typeof text === 'string' && text) notes.push(text);
      },
      on_edits: () => {},
      on_failure: error => settle({ error }),
      on_exit: reason => settle(reason ? { error: reason } : {}),
      on_denials: () => {},
    };

    try {
      const result = await this.deliver(ro_profile, binding, task);
      if (typeof result?.session_id === 'string' && result.session_id) {
        observed_session_id = result.session_id;
      }
      if (turn.stopping) {
        settle({ stopped: true });
      } else if (!settled && !turn.child && result?.status === 'sidecar_pending') {
        settle({ error: '侧聊不支持异步回执模式' });
      }
    } catch (error) {
      settle({ error: error?.message || String(error) });
    }

    const outcome = await ended;
    const final_session_id = clip(observed_session_id || session_id, 200);
    if (outcome.stopped || turn.stopping) {
      await this.report(side_chat.id, message.id, {
        action: 'stop',
        reason: clip(turn.stop_reason || '已停止', SIDE_CHAT_REASON_LIMIT),
        session_id: final_session_id,
      });
      return;
    }
    const reply = notes.at(-1) || '';
    if (!outcome.error && reply) {
      await this.report(side_chat.id, message.id, {
        action: 'reply',
        text: clip(reply, SIDE_CHAT_REPLY_LIMIT),
        session_id: final_session_id,
      });
    } else {
      await this.report(side_chat.id, message.id, {
        action: 'fail',
        reason: clip(outcome.error || '它没有给出文字回复', SIDE_CHAT_REASON_LIMIT),
        session_id: final_session_id,
      });
    }
  }
}
