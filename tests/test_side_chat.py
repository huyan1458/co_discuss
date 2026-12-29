"""Tests for independent multi-turn side chats and portable text-handoff context."""

import json
import sqlite3
import tempfile
import threading
import time
import unittest
import uuid
from contextlib import closing
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from backend.server import DiscussionServer, connect_db, init_database
from backend.side_chat import SIDE_CHAT_BOUNDARY_PROMPT, build_portable_context

ROOT = Path(__file__).resolve().parents[1]
SERVER_POLL_SECONDS = 0.02


class SideChatTests(unittest.TestCase):
    def setUp(self):
        tmp_root = ROOT / ".test-tmp"
        tmp_root.mkdir(exist_ok=True)
        self.directory = tempfile.TemporaryDirectory(dir=tmp_root)
        self.database = Path(self.directory.name) / "side_chat.db"
        init_database(self.database, seed=False)
        self.server = DiscussionServer(("127.0.0.1", 0), self.database)
        self.server.daemon_threads = False
        self.server.local_site = False
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": SERVER_POLL_SECONDS},
            daemon=True,
        )
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.owner = uuid.uuid4().hex
        self.member_token = uuid.uuid4().hex
        status, room = self.request(
            "/api/rooms",
            {
                "title": "侧聊测试房间",
                "goal": "验证独立侧聊接口",
                "mode": "free",
                "members": [{"name": "Claude", "adapter": "claude", "token": self.member_token}],
                "submission_id": "side-chat-room-1",
            },
            self.owner,
        )
        self.assertEqual(status, 201, room)
        self.room_id = room["id"]
        self.path = f"/api/rooms/{self.room_id}"
        _, view = self.request(self.path)
        self.member_id = view["free"]["members"][0]["id"]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
        self.directory.cleanup()

    def request(self, path, payload=None, token="", method=None, headers=None):
        req_headers = {"X-Discussion-Token": token} if token else {}
        if headers:
            req_headers.update(headers)
        data = None
        if payload is not None:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            req_headers["Content-Type"] = "application/json"
        req = Request(
            self.base + path,
            data=data,
            headers=req_headers,
            method=method or ("POST" if payload is not None else "GET"),
        )
        try:
            with urlopen(req, timeout=10) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            raw = error.read().decode("utf-8")
            return error.code, json.loads(raw) if raw else {}

    def _seed_completed_turn(self, question_text, answer_text, withdrawn_answer=False):
        now = int(time.time())
        ts = "2026-12-29T03:00:00Z"
        with closing(connect_db(self.database)) as conn:
            q_id = conn.execute(
                "INSERT INTO messages (room_id,author,text,source,submission_id,created_at) VALUES (?,?,?,?,?,?)",
                (self.room_id, "用户", question_text, "user", uuid.uuid4().hex, ts),
            ).lastrowid
            a_id = conn.execute(
                "INSERT INTO messages (room_id,author,text,reply_to,source,submission_id,created_at) VALUES (?,?,?,?,?,?,?)",
                (self.room_id, "Claude", answer_text, q_id, "cli", uuid.uuid4().hex, ts),
            ).lastrowid
            conn.execute(
                """INSERT INTO member_requests (room_id,member_id,message_id,status,answer_id,created_at,purpose,created_by)
                VALUES (?,?,?,'completed',?,?,'ask','user')""",
                (self.room_id, self.member_id, q_id, a_id, now),
            )
            if withdrawn_answer:
                conn.execute(
                    "INSERT INTO message_withdrawals (message_id,kind,created_at) VALUES (?,'retracted',?)",
                    (a_id, now),
                )
            conn.commit()
        return q_id, a_id

    def _main_message_count(self):
        with closing(connect_db(self.database)) as conn:
            return conn.execute(
                "SELECT COUNT(*) FROM messages WHERE room_id=?", (self.room_id,)
            ).fetchone()[0]

    def test_create_list_get_and_anti_nesting(self):
        _, answer_id = self._seed_completed_turn("第一问", "第一答")
        status, chat = self.request(
            f"{self.path}/side-chats",
            {
                "parent_member_id": self.member_id,
                "parent_session_id": "sess-parent-1",
                "mode": "native",
                "fallback_reason": "should-be-cleared",
                "title": "架构追问",
            },
            self.owner,
        )
        self.assertEqual(status, 200, chat)
        self.assertEqual(chat["mode"], "native")
        self.assertEqual(chat["based_on"], "last_completed_turn")
        self.assertEqual(chat["fallback_reason"], "")
        self.assertEqual(chat["fork_after_message_id"], answer_id)
        self.assertEqual(chat["boundary_prompt"], SIDE_CHAT_BOUNDARY_PROMPT)
        self.assertEqual(chat["message_count"], 0)
        self.assertEqual(chat["messages"], [])

        # Reject nested side chat creation
        status, err = self.request(
            f"{self.path}/side-chats",
            {
                "parent_member_id": self.member_id,
                "parent_side_chat_id": chat["id"],
            },
            self.owner,
        )
        self.assertEqual(status, 400, err)

        # List with filter
        status, listed = self.request(
            f"{self.path}/side-chats?parent_member_id={self.member_id}&status=active",
            token=self.owner,
        )
        self.assertEqual(status, 200, listed)
        self.assertEqual([item["id"] for item in listed["side_chats"]], [chat["id"]])

        # Get single chat includes portable_context and messages
        status, detail = self.request(f"{self.path}/side-chats/{chat['id']}", token=self.owner)
        self.assertEqual(status, 200, detail)
        self.assertIn("portable_context", detail)
        self.assertEqual(len(detail["portable_context"]["turns"]), 1)

    def test_messages_idempotency_and_zero_main_pollution(self):
        self._seed_completed_turn("主任务问题", "主任务回答")
        base_msg_count = self._main_message_count()
        _, chat = self.request(
            f"{self.path}/side-chats",
            {"parent_member_id": self.member_id, "mode": "portable", "fallback_reason": "no_branch"},
            self.owner,
        )
        cid = chat["id"]

        # First turn
        status, m1 = self.request(
            f"{self.path}/side-chats/{cid}/messages",
            {"text": "这一步为什么这样设计？", "submission_id": "sub-1"},
            self.owner,
        )
        self.assertEqual(status, 200, m1)
        self.assertEqual(m1["status"], "pending")

        # Exact idempotent retry
        status, m1_dup = self.request(
            f"{self.path}/side-chats/{cid}/messages",
            {"text": "这一步为什么这样设计？", "submission_id": "sub-1"},
            self.owner,
        )
        self.assertEqual(status, 200, m1_dup)
        self.assertEqual(m1_dup["id"], m1["id"])

        # Same submission_id with different content must conflict
        status, conflict = self.request(
            f"{self.path}/side-chats/{cid}/messages",
            {"text": "不同内容", "submission_id": "sub-1"},
            self.owner,
        )
        self.assertEqual(status, 409, conflict)

        # Second turn
        status, m2 = self.request(
            f"{self.path}/side-chats/{cid}/messages",
            {"text": "那边界条件呢？", "submission_id": "sub-2"},
            self.owner,
        )
        self.assertEqual(status, 200, m2)
        self.assertNotEqual(m2["id"], m1["id"])

        # Zero pollution in main messages table
        self.assertEqual(self._main_message_count(), base_msg_count)

    def test_runner_transitions_and_native_to_portable_writeback(self):
        _, chat = self.request(
            f"{self.path}/side-chats",
            {"parent_member_id": self.member_id, "mode": "native", "title": "降级测试"},
            self.owner,
        )
        cid = chat["id"]
        _, m1 = self.request(
            f"{self.path}/side-chats/{cid}/messages",
            {"text": "提问 1", "submission_id": "tr-1"},
            self.owner,
        )
        _, m2 = self.request(
            f"{self.path}/side-chats/{cid}/messages",
            {"text": "提问 2", "submission_id": "tr-2"},
            self.owner,
        )
        _, m3 = self.request(
            f"{self.path}/side-chats/{cid}/messages",
            {"text": "提问 3", "submission_id": "tr-3"},
            self.owner,
        )

        # Reply before start must fail with 409
        status, bad = self.request(
            f"{self.path}/side-chats/{cid}/messages/{m1['id']}",
            {"action": "reply", "text": "过早回答"},
            self.owner,
        )
        self.assertEqual(status, 409, bad)

        # Start with native -> portable fallback writeback
        status, started = self.request(
            f"{self.path}/side-chats/{cid}/messages/{m1['id']}",
            {
                "action": "start",
                "mode": "portable",
                "session_id": "portable-sess-99",
                "fallback_reason": "held_by_other_process",
            },
            self.owner,
        )
        self.assertEqual(status, 200, started)
        self.assertEqual(started["message"]["status"], "running")
        self.assertEqual(started["side_chat"]["mode"], "portable")
        self.assertEqual(started["side_chat"]["session_id"], "portable-sess-99")
        self.assertEqual(started["side_chat"]["fallback_reason"], "held_by_other_process")

        # Reply completes m1
        status, replied = self.request(
            f"{self.path}/side-chats/{cid}/messages/{m1['id']}",
            {"action": "reply", "text": "这是旁路回答"},
            self.owner,
        )
        self.assertEqual(status, 200, replied)
        self.assertEqual(replied["message"]["status"], "answered")
        self.assertEqual(replied["message"]["reply"], "这是旁路回答")

        # Idempotent reply repeat
        status, replied_again = self.request(
            f"{self.path}/side-chats/{cid}/messages/{m1['id']}",
            {"action": "reply", "text": "这是旁路回答"},
            self.owner,
        )
        self.assertEqual(status, 200, replied_again)

        # start -> fail on m2
        self.request(f"{self.path}/side-chats/{cid}/messages/{m2['id']}", {"action": "start"}, self.owner)
        status, failed = self.request(
            f"{self.path}/side-chats/{cid}/messages/{m2['id']}",
            {"action": "fail", "reason": "timeout"},
            self.owner,
        )
        self.assertEqual(status, 200, failed)
        self.assertEqual(failed["message"]["status"], "failed")
        self.assertEqual(failed["message"]["reason"], "timeout")

        # pending -> stop on m3
        status, stopped = self.request(
            f"{self.path}/side-chats/{cid}/messages/{m3['id']}",
            {"action": "stop", "reason": "owner_cancelled"},
            self.owner,
        )
        self.assertEqual(status, 200, stopped)
        self.assertEqual(stopped["message"]["status"], "stopped")

    def test_only_if_unused_delete(self):
        _, empty_chat = self.request(
            f"{self.path}/side-chats",
            {"parent_member_id": self.member_id, "title": "空侧聊"},
            self.owner,
        )
        status, deleted = self.request(
            f"{self.path}/side-chats/{empty_chat['id']}?only_if_unused=1",
            token=self.owner,
            method="DELETE",
        )
        self.assertEqual(status, 200, deleted)
        self.assertTrue(deleted["deleted"])

        _, used_chat = self.request(
            f"{self.path}/side-chats",
            {"parent_member_id": self.member_id, "title": "有消息侧聊"},
            self.owner,
        )
        self.request(
            f"{self.path}/side-chats/{used_chat['id']}/messages",
            {"text": "保留我", "submission_id": "keep-1"},
            self.owner,
        )
        status, refused = self.request(
            f"{self.path}/side-chats/{used_chat['id']}?only_if_unused=1",
            token=self.owner,
            method="DELETE",
        )
        self.assertEqual(status, 409, refused)

        # Unconditional delete still works
        status, removed = self.request(
            f"{self.path}/side-chats/{used_chat['id']}",
            token=self.owner,
            method="DELETE",
        )
        self.assertEqual(status, 200, removed)

    def test_build_portable_context_truncation_and_withdrawals(self):
        self._seed_completed_turn("Q1" * 20, "A1" * 20)
        self._seed_completed_turn("Q2-withdrawn", "A2-withdrawn", withdrawn_answer=True)
        _, a3_id = self._seed_completed_turn("Q3" * 20, "A3" * 20)
        self._seed_completed_turn("Q4-after-fork", "A4-after-fork")

        with closing(connect_db(self.database)) as conn:
            ctx = build_portable_context(
                conn,
                self.room_id,
                self.member_id,
                fork_after_message_id=a3_id,
                max_turns=10,
                max_item_chars=25,
                max_total_chars=80,
            )
        self.assertEqual(ctx["based_on"], "last_completed_turn")
        self.assertTrue(ctx["truncated"])
        self.assertLessEqual(ctx["total_chars"], 80)
        self.assertNotIn("withdrawn", ctx["text"])
        self.assertNotIn("after-fork", ctx["text"])
        self.assertIn("A3", ctx["text"])

    def test_non_owner_rejected(self):
        _, chat = self.request(
            f"{self.path}/side-chats",
            {"parent_member_id": self.member_id},
            self.owner,
        )
        cid = chat["id"]
        for bad_token, extra_headers in (
            ("", {}),
            (self.member_token, {}),
            (self.owner, {"X-Acting-Member-Token": self.member_token}),
            (self.owner, {"X-CoDiscuss-Acting-Member": str(self.member_id)}),
        ):
            self.assertEqual(
                self.request(f"{self.path}/side-chats", token=bad_token, headers=extra_headers)[0], 403
            )
            self.assertEqual(
                self.request(
                    f"{self.path}/side-chats",
                    {"parent_member_id": self.member_id},
                    token=bad_token,
                    headers=extra_headers,
                )[0],
                403,
            )
            self.assertEqual(
                self.request(f"{self.path}/side-chats/{cid}", token=bad_token, headers=extra_headers)[0],
                403,
            )
            self.assertEqual(
                self.request(
                    f"{self.path}/side-chats/{cid}",
                    token=bad_token,
                    method="DELETE",
                    headers=extra_headers,
                )[0],
                403,
            )
            self.assertEqual(
                self.request(
                    f"{self.path}/side-chats/{cid}/messages",
                    {"text": "hi", "submission_id": uuid.uuid4().hex},
                    token=bad_token,
                    headers=extra_headers,
                )[0],
                403,
            )

    def test_post_delete_route_for_relay(self):
        _, empty_chat = self.request(
            f"{self.path}/side-chats",
            {"parent_member_id": self.member_id},
            self.owner,
        )
        status, deleted = self.request(
            f"{self.path}/side-chats/{empty_chat['id']}/delete",
            {"only_if_unused": True},
            self.owner,
        )
        self.assertEqual(status, 200, deleted)
        self.assertTrue(deleted["deleted"])

        _, used_chat = self.request(
            f"{self.path}/side-chats",
            {"parent_member_id": self.member_id},
            self.owner,
        )
        self.request(
            f"{self.path}/side-chats/{used_chat['id']}/messages",
            {"text": "已使用", "submission_id": uuid.uuid4().hex},
            self.owner,
        )
        status, err = self.request(
            f"{self.path}/side-chats/{used_chat['id']}/delete",
            {"only_if_unused": True},
            self.owner,
        )
        self.assertEqual(status, 409, err)


if __name__ == "__main__":
    unittest.main(verbosity=2)
