/** Unit tests for `runner/side_chat_runner.mjs`. */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  build_side_chat_prompt,
  is_first_side_chat_turn,
  readonly_side_chat_profile,
  SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT,
  SideChatRunner,
} from '../runner/side_chat_runner.mjs';

function make_mock_api(initial_chats = []) {
  const chats = new Map(initial_chats.map(chat => [chat.id, structuredClone(chat)]));
  const actions = [];
  const api = async (_config, path, payload) => {
    if (path === '/side-chats?status=active') {
      return {
        side_chats: [...chats.values()].filter(chat => chat.status === 'active').map(chat => ({
          id: chat.id,
          parent_member_id: chat.parent_member_id,
          status: chat.status,
          mode: chat.mode,
          session_id: chat.session_id,
        })),
      };
    }
    const detail_match = /^\/side-chats\/(\d+)$/.exec(path);
    if (detail_match && payload === undefined) {
      const chat = chats.get(Number(detail_match[1]));
      if (!chat) throw new Error('HTTP 404: 侧聊不存在');
      return structuredClone(chat);
    }
    const msg_match = /^\/side-chats\/(\d+)\/messages\/(\d+)$/.exec(path);
    if (msg_match && payload) {
      const chat_id = Number(msg_match[1]);
      const msg_id = Number(msg_match[2]);
      const chat = chats.get(chat_id);
      const msg = chat?.messages.find(item => item.id === msg_id);
      if (!chat || !msg) throw new Error('HTTP 404: 侧聊消息不存在');
      actions.push({ chat_id, msg_id, payload: structuredClone(payload) });
      if (payload.mode !== undefined) chat.mode = payload.mode;
      if (payload.session_id !== undefined) chat.session_id = payload.session_id;
      if (payload.fallback_reason !== undefined) chat.fallback_reason = payload.fallback_reason;
      if (payload.mode === 'native') chat.fallback_reason = '';
      if (payload.action === 'start') msg.status = 'running';
      if (payload.action === 'reply') { msg.status = 'answered'; msg.reply = payload.text || ''; }
      if (payload.action === 'fail') { msg.status = 'failed'; msg.reason = payload.reason || ''; }
      if (payload.action === 'stop') { msg.status = 'stopped'; msg.reason = payload.reason || ''; }
      return { message: structuredClone(msg), side_chat: structuredClone(chat) };
    }
    throw new Error(`Unexpected API call: ${path}`);
  };
  return { api, chats, actions };
}

const base_config = (access = 'full') => ({
  site: 'http://127.0.0.1:8765',
  room: 'test-room',
  token: 'owner-token',
  directory: '',
  participants: {
    MemberA: { adapter: 'fake_adapter', project_access: access, ask_on_exceed: true },
  },
});

test('first turn native fork writes back session_id, keeps boundary_prompt, and enforces read-only', async () => {
  const original_config = base_config('full');
  const { api, actions, chats } = make_mock_api([
    {
      id: 1,
      parent_member_id: 7,
      parent_session_id: 'parent-sess-1',
      fork_after_message_id: 42590,
      mode: 'portable',
      fallback_reason: '',
      session_id: '',
      status: 'active',
      boundary_prompt: SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT,
      portable_context: { text: 'Q#1: old\nA#2: answer' },
      messages: [
        { id: 10, role: 'user', text: '解释一下这段设计', reply: '', status: 'pending', reason: '' },
      ],
    },
  ]);

  const fork_calls = [];
  const deliver_calls = [];
  const runner = new SideChatRunner({
    config: original_config,
    api,
    side_chat_fork: async (profile, parent_session_id, opts) => {
      fork_calls.push({ profile, parent_session_id, opts });
      return {
        mode: 'native',
        session_id: 'forked-sess-1',
        fork: { from: parent_session_id },
        based_on: 'last_completed_turn',
        fallback_reason: '',
      };
    },
    deliver: async (profile, binding, task) => {
      deliver_calls.push({ profile, binding, task });
      task.on_note('这是旁路解释');
      task.on_exit();
      return { session_id: 'forked-sess-1-updated' };
    },
  });

  await runner.tick([{ id: 7, name: 'MemberA' }]);
  await runner.wait_idle();

  assert.equal(fork_calls.length, 1);
  assert.equal(fork_calls[0].parent_session_id, 'parent-sess-1');
  assert.equal(fork_calls[0].profile.project_access, 'read');
  assert.equal(original_config.participants.MemberA.project_access, 'full');

  assert.equal(deliver_calls.length, 1);
  assert.equal(deliver_calls[0].profile.project_access, 'read');
  assert.equal(deliver_calls[0].profile.ask_on_exceed, false);
  assert.equal(deliver_calls[0].binding.session_id, 'forked-sess-1');
  assert.deepEqual(deliver_calls[0].binding.fork, { from: 'parent-sess-1' });
  assert.ok(deliver_calls[0].task.prompt.startsWith(SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT));
  assert.ok(!deliver_calls[0].task.prompt.includes('文本交接模式'));
  assert.ok(deliver_calls[0].task.prompt.includes('解释一下这段设计'));

  assert.deepEqual(actions[0].payload, {
    action: 'start',
    mode: 'native',
    session_id: 'forked-sess-1',
    fallback_reason: '',
  });
  assert.deepEqual(actions[1].payload, {
    action: 'reply',
    text: '这是旁路解释',
    session_id: 'forked-sess-1-updated',
  });
  assert.equal(chats.get(1).mode, 'native');
  assert.equal(chats.get(1).session_id, 'forked-sess-1-updated');
});

test('first turn portable fallback injects portable_context and writes back fallback_reason', async () => {
  const { api, actions, chats } = make_mock_api([
    {
      id: 2,
      parent_member_id: 7,
      parent_session_id: 'parent-sess-2',
      mode: 'portable',
      fallback_reason: '',
      session_id: '',
      status: 'active',
      boundary_prompt: SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT,
      portable_context: { text: 'Q#100: 上轮问题\nA#101: 上轮结论' },
      messages: [
        { id: 20, role: 'user', text: '继续解释', reply: '', status: 'pending', reason: '' },
      ],
    },
  ]);

  let captured_prompt = '';
  const runner = new SideChatRunner({
    config: base_config('write'),
    api,
    side_chat_fork: async () => ({
      mode: 'portable',
      session_id: '',
      fork: null,
      based_on: 'last_completed_turn',
      fallback_reason: 'held_by_other_process',
    }),
    deliver: async (_profile, _binding, task) => {
      captured_prompt = task.prompt;
      task.on_note('文本交接回答');
      task.on_exit();
      return { session_id: 'portable-sess-2' };
    },
  });

  await runner.tick([{ id: 7, name: 'MemberA' }]);
  await runner.wait_idle();

  assert.ok(captured_prompt.startsWith(SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT));
  assert.ok(captured_prompt.includes('文本交接模式，不含未输出内部状态'));
  assert.ok(captured_prompt.includes('Q#100: 上轮问题\nA#101: 上轮结论'));
  assert.ok(captured_prompt.includes('继续解释'));

  assert.deepEqual(actions[0].payload, {
    action: 'start',
    mode: 'portable',
    session_id: '',
    fallback_reason: 'held_by_other_process',
  });
  assert.equal(chats.get(2).mode, 'portable');
  assert.equal(chats.get(2).fallback_reason, 'held_by_other_process');
  assert.equal(chats.get(2).session_id, 'portable-sess-2');
});

test('multi-turn continuation reuses side chat session_id without calling side_chat_fork again', async () => {
  const { api, actions } = make_mock_api([
    {
      id: 3,
      parent_member_id: 7,
      parent_session_id: 'parent-sess-3',
      mode: 'native',
      fallback_reason: '',
      session_id: 'side-sess-3',
      status: 'active',
      boundary_prompt: SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT,
      portable_context: { text: 'should not be re-injected' },
      messages: [
        { id: 30, role: 'user', text: '第一问', reply: '第一答', status: 'answered', reason: '' },
        { id: 31, role: 'user', text: '第二问', reply: '', status: 'pending', reason: '' },
      ],
    },
  ]);

  let fork_count = 0;
  let captured_binding = null;
  let captured_history = null;
  let captured_prompt = '';
  const runner = new SideChatRunner({
    config: base_config('full'),
    api,
    side_chat_fork: async () => {
      fork_count += 1;
      throw new Error('must not fork again');
    },
    deliver: async (_profile, binding, task) => {
      captured_binding = binding;
      captured_history = task.chat_history;
      captured_prompt = task.prompt;
      task.on_note('第二答');
      task.on_exit();
      return { session_id: 'side-sess-3' };
    },
  });

  await runner.tick([{ id: 7, name: 'MemberA' }]);
  await runner.wait_idle();

  assert.equal(fork_count, 0);
  assert.deepEqual(captured_binding, { session_id: 'side-sess-3' });
  assert.deepEqual(captured_history, [{ text: '第一问', reply: '第一答' }]);
  assert.ok(captured_prompt.startsWith(SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT));
  assert.ok(!captured_prompt.includes('should not be re-injected'));
  assert.equal(actions[1].payload.action, 'reply');
  assert.equal(actions[1].payload.text, '第二答');
});

test('fail and stop reporting work cleanly including orphaned running messages', async () => {
  const { api, actions, chats } = make_mock_api([
    {
      id: 4,
      parent_member_id: 7,
      mode: 'portable',
      session_id: 's4',
      status: 'active',
      boundary_prompt: SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT,
      messages: [
        { id: 40, role: 'user', text: '遗留运行中', reply: '', status: 'running', reason: '' },
        { id: 41, role: 'user', text: '会失败', reply: '', status: 'pending', reason: '' },
      ],
    },
    {
      id: 5,
      parent_member_id: 7,
      mode: 'portable',
      session_id: 's5',
      status: 'active',
      boundary_prompt: SIDE_CHAT_DEFAULT_BOUNDARY_PROMPT,
      messages: [
        { id: 50, role: 'user', text: '会被停止', reply: '', status: 'pending', reason: '' },
      ],
    },
  ]);

  let stopped_child = false;
  const runner = new SideChatRunner({
    config: base_config('read'),
    api,
    request_stop: child => {
      stopped_child = true;
      child.kill();
    },
    deliver: async (_profile, _binding, task) => {
      if (task.id === 'side-chat-4-41') {
        task.on_failure('模型调用超时');
        return {};
      }
      const child = new EventEmitter();
      child.kill = () => { child.emit('close'); };
      task.on_process(child);
      return {};
    },
  });

  await runner.tick([{ id: 7, name: 'MemberA' }]);
  await delay(20);
  assert.equal(runner.stop_side_chat(5, '用户停止'), true);
  await runner.wait_idle();

  assert.equal(stopped_child, true);
  assert.equal(chats.get(4).messages[0].status, 'failed');
  assert.match(chats.get(4).messages[0].reason, /重启/);
  assert.equal(chats.get(4).messages[1].status, 'failed');
  assert.equal(chats.get(4).messages[1].reason, '模型调用超时');
  assert.equal(chats.get(5).messages[0].status, 'stopped');
  assert.equal(chats.get(5).messages[0].reason, '用户停止');
  assert.ok(actions.some(item => item.chat_id === 5 && item.payload.action === 'stop'));
});

test('helpers handle read-only profile cloning and first-turn detection', () => {
  const original = { adapter: 'fake', project_access: 'full', ask_on_exceed: true };
  const ro = readonly_side_chat_profile(original);
  assert.equal(ro.project_access, 'read');
  assert.equal(ro.ask_on_exceed, false);
  assert.equal(original.project_access, 'full');

  assert.equal(is_first_side_chat_turn({ session_id: '', messages: [] }), true);
  assert.equal(is_first_side_chat_turn({ session_id: 'abc', messages: [] }), false);
  assert.equal(is_first_side_chat_turn({ session_id: '', messages: [{ status: 'answered' }] }), false);

  const prompt = build_side_chat_prompt({
    side_chat: { boundary_prompt: 'BOUNDARY', session_id: '', messages: [] },
    message: { text: 'Q?' },
    mode: 'portable',
    portable_context: { text: 'CTX' },
  });
  assert.equal(
    prompt,
    'BOUNDARY\n\n文本交接模式，不含未输出内部状态。以下是基于最近已完成轮次的上下文摘录，仅供参考：\n\nCTX\n\nQ?',
  );
});
