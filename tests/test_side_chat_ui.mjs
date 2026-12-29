import assert from "node:assert/strict";
import test from "node:test";
import {
  _reset_side_chat_sessions_for_test,
  can_create_side_chat,
  close_side_chat,
  create_side_chat,
  dismiss_side_chat_float,
  load_side_chat_detail,
  load_side_chats,
  open_side_chat_draft,
  parse_side_chat_command,
  quote_to_main_composer,
  resolve_latest_member_answer,
  resolve_side_chat_parent,
  select_side_chat_tab,
  send_side_chat_message,
  side_chat_float_target,
  side_chat_session,
  side_chat_status_label,
} from "../frontend/side-chat.js";

test.beforeEach(() => {
  _reset_side_chat_sessions_for_test();
});

test("parse_side_chat_command parses /btw and /side and ignores normal messages", () => {
  assert.deepEqual(parse_side_chat_command("/btw 这个报错什么意思？"), {
    command: "btw",
    question: "这个报错什么意思？",
  });
  assert.deepEqual(parse_side_chat_command("  /SIDE   第一行\n第二行  "), {
    command: "side",
    question: "第一行\n第二行",
  });
  assert.deepEqual(parse_side_chat_command("/btw"), {
    command: "btw",
    question: "",
  });
  assert.equal(parse_side_chat_command("普通消息 /btw 不该拦截"), null);
  assert.equal(parse_side_chat_command("/between 不是侧聊"), null);
});

test("can_create_side_chat blocks while first turn is running with no completed reply", () => {
  const room = {
    free: {
      host: "host-a",
      members: [{ id: 1, name: "host-a", access: "runner", execution: { status: "started" } }],
      executions: [{ id: 10, member: "host-a", status: "started", answer_id: null }],
    },
  };
  const parent = resolve_side_chat_parent(room);
  assert.equal(parent.id, 1);
  assert.deepEqual(can_create_side_chat(room, parent, []), {
    ok: false,
    fork_after_message_id: null,
    reason: "first_turn_running",
  });

  room.free.executions.push({ id: 9, member: "host-a", status: "completed", answer_id: 42590 });
  assert.deepEqual(can_create_side_chat(room, parent, []), {
    ok: true,
    fork_after_message_id: 42590,
    reason: "",
  });
});

test("multi-tab creation, switching, and cache-first reload preserve messages", async () => {
  const key = '["scope","room-1"]';
  let next_id = 1;
  const bridge = {
    async create_side_chat(_room_id, body) {
      const id = next_id++;
      return {
        id,
        room_id: "room-1",
        parent_member_id: body.parent_member_id,
        fork_after_message_id: body.fork_after_message_id ?? null,
        mode: body.mode,
        fallback_reason: body.fallback_reason || "",
        title: body.title || "",
        message_count: 0,
        messages: [],
      };
    },
    async read_side_chats() {
      return {
        side_chats: [
          { id: 1, room_id: "room-1", mode: "native", fork_after_message_id: 42590, message_count: 1 },
          { id: 2, room_id: "room-1", mode: "portable", fork_after_message_id: 42590, message_count: 0 },
        ],
      };
    },
    async send_side_chat_message(_room_id, side_chat_id, text, submission_id) {
      return {
        id: 100 + side_chat_id,
        side_chat_id,
        role: "user",
        text,
        reply: "",
        status: "pending",
        reason: "",
        submission_id,
        created_at: 10,
        updated_at: 10,
      };
    },
  };

  const c1 = await create_side_chat(bridge, "room-1", { parent_member_id: 1, mode: "native", fork_after_message_id: 42590 }, { key });
  const c2 = await create_side_chat(bridge, "room-1", { parent_member_id: 1, mode: "portable", fork_after_message_id: 42590 }, { key });
  const session = side_chat_session(key);
  assert.deepEqual(session.open_ids, [c1.id, c2.id]);
  assert.equal(session.active_id, c2.id);

  select_side_chat_tab(c1.id, { key });
  assert.equal(session.active_id, c1.id);

  await send_side_chat_message(bridge, "room-1", c1.id, "解释一下这段", { key, submission_id: "sub-1" });
  assert.equal(session.details.get(c1.id).messages.length, 1);
  assert.equal(session.details.get(c1.id).messages[0].id, 101);

  await load_side_chats(bridge, "room-1", { key });
  // Cached messages stay intact across list refresh.
  assert.equal(session.details.get(c1.id).messages.length, 1);
  assert.equal(session.active_id, c1.id);
});

test("close_side_chat deletes empty tab with only_if_unused=true and keeps used or 409 tabs", async () => {
  const key = '["scope","room-2"]';
  const deleted_calls = [];
  const bridge = {
    async create_side_chat(_room_id, body) {
      return { id: body.title === "empty" ? 10 : body.title === "conflict" ? 11 : 12, mode: "portable", messages: [], message_count: 0 };
    },
    async delete_side_chat(room_id, side_chat_id, options) {
      deleted_calls.push({ room_id, side_chat_id, options });
      if (side_chat_id === 11) {
        throw Object.assign(new Error("already used"), { status: 409 });
      }
      return { deleted: true, id: side_chat_id };
    },
    async send_side_chat_message(_room_id, side_chat_id, text, submission_id) {
      return { id: 200, side_chat_id, role: "user", text, reply: "", status: "pending", submission_id };
    },
  };

  await create_side_chat(bridge, "room-2", { parent_member_id: 1, title: "empty" }, { key });
  await create_side_chat(bridge, "room-2", { parent_member_id: 1, title: "conflict" }, { key });
  await create_side_chat(bridge, "room-2", { parent_member_id: 1, title: "used" }, { key });
  await send_side_chat_message(bridge, "room-2", 12, "hi", { key, submission_id: "sub-used" });

  const r_empty = await close_side_chat(bridge, "room-2", 10, { key });
  assert.deepEqual(r_empty, { closed: true, deleted: true });
  assert.deepEqual(deleted_calls[0], { room_id: "room-2", side_chat_id: 10, options: { only_if_unused: true } });

  const r_conflict = await close_side_chat(bridge, "room-2", 11, { key });
  assert.deepEqual(r_conflict, { closed: true, deleted: false, kept: true });

  const r_used = await close_side_chat(bridge, "room-2", 12, { key });
  assert.deepEqual(r_used, { closed: true, deleted: false });
  assert.equal(deleted_calls.length, 2);
});

test("quote_to_main_composer adds draft excerpt without sending", () => {
  const captured = [];
  let sent_called = false;
  const excerpt = quote_to_main_composer("  这是侧聊结论  ", {
    side_chat: { id: 7, fork_after_message_id: 42590 },
    room_id: "room-1",
    shown_room_id: "room-1",
    add_excerpt: (room_id, shown_room_id, excerpts) => {
      captured.push({ room_id, shown_room_id, excerpts });
    },
  });
  assert.equal(sent_called, false);
  assert.equal(excerpt.text, "这是侧聊结论");
  assert.equal(excerpt.side_chat_id, 7);
  assert.equal(excerpt.message_id, 42590);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].excerpts[0].text, "这是侧聊结论");
});

test("side_chat_status_label formats native and portable states", () => {
  const t = (tpl, params = {}) => tpl.replace(/\{(\w+)\}/g, (_, k) => params[k] ?? "");
  assert.equal(side_chat_status_label({ mode: "native", fork_after_message_id: 42590 }, t), "基于 #42590 · 原生分叉");
  assert.equal(side_chat_status_label({ mode: "portable", fork_after_message_id: 42590 }, t), "基于 #42590 · 文本交接");
  assert.equal(side_chat_status_label({ mode: "portable", fork_after_message_id: null }, t), "文本交接");
});

test("load_side_chat_detail deduplicates concurrent reads by side chat id", async () => {
  const key = '["scope","room-dedup"]';
  let calls = 0;
  let release;
  const bridge = {
    read_side_chat(_room_id, id) {
      calls += 1;
      return new Promise((resolve) => {
        release = () => resolve({ id, mode: "native", messages: [] });
      });
    },
  };

  const p1 = load_side_chat_detail(bridge, "room-dedup", 42, { key });
  const p2 = load_side_chat_detail(bridge, "room-dedup", 42, { key });
  assert.equal(calls, 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.id, 42);
  assert.equal(r2.id, 42);

  // Subsequent read after settlement runs again.
  const p3 = load_side_chat_detail(bridge, "room-dedup", 42, { key });
  assert.equal(calls, 2);
  release();
  await p3;
});

test("resolve_latest_member_answer anchors /btw and /side to latest member reply card", () => {
  const room = {
    free: {
      members: [
        { id: 1, name: "alpha", access: "runner" },
        { id: 2, name: "beta", access: "runner" },
      ],
      executions: [],
    },
  };
  assert.equal(resolve_latest_member_answer(room, [{ id: 10, author: "用户", text: "hi" }]), null);
  const messages = [
    { id: 10, author: "用户", text: "hi" },
    { id: 11, author: "alpha", text: "first reply" },
    { id: 12, author: "beta", text: "latest reply" },
    { id: 13, author: "alpha", text: "withdrawn", withdrawn: "reason" },
  ];
  const latest = resolve_latest_member_answer(room, messages);
  assert.equal(latest.member.id, 2);
  assert.equal(latest.message_id, 12);
});

test("lazy draft side chat skips create/delete until first message send", async () => {
  const key = '["scope","room-draft"]';
  const calls = [];
  const bridge = {
    async create_side_chat(_room_id, body) {
      calls.push({ op: "create", body });
      return {
        id: 77,
        room_id: "room-draft",
        parent_member_id: body.parent_member_id,
        fork_after_message_id: body.fork_after_message_id ?? null,
        mode: body.mode,
        status: "active",
        message_count: 0,
        messages: [],
      };
    },
    async delete_side_chat(_room_id, side_chat_id, options) {
      calls.push({ op: "delete", side_chat_id, options });
      return { deleted: true, id: side_chat_id };
    },
    async send_side_chat_message(_room_id, side_chat_id, text, submission_id) {
      calls.push({ op: "send", side_chat_id, text, submission_id });
      return {
        id: 501,
        side_chat_id,
        role: "user",
        text,
        reply: "",
        status: "pending",
        submission_id,
      };
    },
  };

  // 1. Opening a draft and closing it makes zero network requests.
  const d1 = open_side_chat_draft({ room_id: "room-draft", parent_member_id: 2, fork_after_message_id: 12 }, { key });
  const closed = await close_side_chat(bridge, "room-draft", d1.id, { key });
  assert.deepEqual(closed, { closed: true, deleted: true, draft: true });
  assert.equal(calls.length, 0);

  // 2. Sending the first message on a draft calls create -> send and swaps the tab ID in place.
  const d2 = open_side_chat_draft({ room_id: "room-draft", parent_member_id: 2, fork_after_message_id: 12 }, { key });
  const session = side_chat_session(key);
  assert.deepEqual(session.open_ids, [d2.id]);
  assert.equal(session.active_id, d2.id);

  const saved = await send_side_chat_message(bridge, "room-draft", d2.id, "第一条追问", { key, submission_id: "draft-sub-1" });
  assert.equal(saved.side_chat_id, 77);
  assert.deepEqual(calls.map((item) => item.op), ["create", "send"]);
  assert.equal(calls[0].body.parent_member_id, 2);
  assert.equal(calls[0].body.fork_after_message_id, 12);
  assert.deepEqual(session.open_ids, [77]);
  assert.equal(session.active_id, 77);
  assert.equal(session.details.has(d2.id), false);
  assert.equal(session.details.get(77).messages[0].id, 501);
});

test("side chat float capsule visibility, dismiss, and reopen", () => {
  const key = '["scope","room-float"]';
  const session = side_chat_session(key);
  // Hidden when empty.
  assert.equal(side_chat_float_target(session, { is_share: false, pane_visible: false }), null);

  // Unsent drafts and empty side chats never create a floating capsule.
  const draft = open_side_chat_draft({ room_id: "room-float", parent_member_id: 1, fork_after_message_id: 99 }, { key });
  assert.equal(side_chat_float_target(session, { is_share: false, pane_visible: false }), null);
  session.chats.push({ id: 54, mode: "native", fork_after_message_id: 98, message_count: 0 });
  assert.equal(side_chat_float_target(session, { is_share: false, pane_visible: false }), null);

  // Shows once a persisted side chat actually has sent messages and pane is hidden.
  session.chats.push({ id: 55, mode: "native", fork_after_message_id: 99, message_count: 1 });
  const t1 = side_chat_float_target(session, { is_share: false, pane_visible: false });
  assert.equal(t1.id, 55);
  assert.equal(t1.count, 1);

  // Hidden when share page or side chat pane is visible.
  assert.equal(side_chat_float_target(session, { is_share: true, pane_visible: false }), null);
  assert.equal(side_chat_float_target(session, { is_share: false, pane_visible: true }), null);

  // Dismiss drops draft and keeps persisted history intact.
  dismiss_side_chat_float({ key });
  assert.equal(side_chat_float_target(session, { is_share: false, pane_visible: false }), null);
  assert.equal(session.details.has(draft.id), false);
  assert.equal(session.chats.length, 2);

  // Reopening a sent history tab clears dismissed flag and restores the capsule when hidden again.
  select_side_chat_tab(55, { key });
  const t2 = side_chat_float_target(session, { is_share: false, pane_visible: false });
  assert.equal(t2.id, 55);
  assert.equal(t2.count, 1);
});
