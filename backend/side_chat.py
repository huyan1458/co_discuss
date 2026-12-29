"""
Independent multi-turn side chats branched from a member's last completed turn.

Side chats never write to the main `messages` table, never trigger main room executions,
and never take filesystem snapshots. Nested side chats are rejected.
"""
import time

from .runtime import begin_write, require_owner
from .texts import Text

VALID_MODES = ("native", "portable")
VALID_STATUSES = ("active", "archived")
VALID_BASED_ON = ("last_completed_turn",)
MAX_TITLE_LENGTH = 200
MAX_MESSAGE_LENGTH = 4000
MAX_REPLY_LENGTH = 20000
MAX_REASON_LENGTH = 500
MAX_SESSION_ID_LENGTH = 200
MAX_SUBMISSION_ID_LENGTH = 100
MAX_PORTABLE_TURNS = 12
MAX_PORTABLE_ITEM_CHARS = 600
MAX_PORTABLE_TOTAL_CHARS = 4800
SHOWN_CHATS = 100
SHOWN_MESSAGES = 200
SIDE_CHAT_BOUNDARY_PROMPT = (
    "你是旁路多轮侧聊，主任务可能仍在推进，只回答问题，不要继续或重做主任务，也不要修改项目文件。"
)
TRANSITIONS = {
    "start": ("pending", "running"),
    "reply": ("running", "answered"),
    "fail": (("pending", "running"), "failed"),
    "stop": (("pending", "running"), "stopped"),
}


def _truncate_text(value, limit):
    text = (value or "").strip()
    if limit <= 0 or len(text) <= limit:
        return text, False
    if limit == 1:
        return "…", True
    return text[: limit - 1] + "…", True


def _validate_mode(value, default="portable"):
    if value is None:
        return default
    if not isinstance(value, str) or value not in VALID_MODES:
        raise ValueError(Text("side_chat mode 须为 native 或 portable"))
    return value


def _validate_optional_str(value, field, limit):
    if value is None:
        return ""
    if not isinstance(value, str) or len(value) > limit:
        raise ValueError(Text("{value1} 须为不超过 {value2} 字的字符串", value1=field, value2=limit))
    return value


def _validate_positive_int(value, field):
    if type(value) is not int or value <= 0:
        raise ValueError(Text("{value1} 须为正整数", value1=field))
    return value


def _require_side_chat(connection, room_id, side_chat_id):
    row = connection.execute(
        "SELECT * FROM side_chats WHERE room_id=? AND id=?", (room_id, side_chat_id)
    ).fetchone()
    if not row:
        raise LookupError(Text("侧聊不存在"))
    return row


def _public_message(row):
    return {
        key: row[key]
        for key in (
            "id",
            "side_chat_id",
            "role",
            "text",
            "reply",
            "status",
            "reason",
            "submission_id",
            "created_at",
            "updated_at",
        )
    }


def _latest_completed_answer_id(connection, room_id, member_id):
    row = connection.execute(
        """SELECT r.answer_id FROM member_requests r
        JOIN messages m_a ON m_a.id=r.answer_id
        WHERE r.room_id=? AND r.member_id=? AND r.status='completed' AND r.answer_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM message_withdrawals w WHERE w.message_id=m_a.id)
        ORDER BY r.answer_id DESC LIMIT 1""",
        (room_id, member_id),
    ).fetchone()
    return row["answer_id"] if row else None


def build_portable_context(
    connection,
    room_id,
    parent_member_id,
    fork_after_message_id=None,
    max_turns=MAX_PORTABLE_TURNS,
    max_item_chars=MAX_PORTABLE_ITEM_CHARS,
    max_total_chars=MAX_PORTABLE_TOTAL_CHARS,
):
    """Build a bounded excerpt of completed turns for portable text-handoff side chats."""
    sql = """SELECT r.id AS request_id,
        r.message_id AS question_message_id,
        r.answer_id AS answer_message_id,
        m_q.text AS question_text,
        m_a.text AS answer_text
        FROM member_requests r
        JOIN messages m_q ON m_q.id=r.message_id AND m_q.room_id=r.room_id
        JOIN messages m_a ON m_a.id=r.answer_id AND m_a.room_id=r.room_id
        WHERE r.room_id=? AND r.member_id=? AND r.status='completed' AND r.answer_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM message_withdrawals w WHERE w.message_id=m_q.id)
        AND NOT EXISTS (SELECT 1 FROM message_withdrawals w WHERE w.message_id=m_a.id)"""
    args = [room_id, parent_member_id]
    if fork_after_message_id is not None:
        sql += " AND r.answer_id<=?"
        args.append(fork_after_message_id)
    sql += " ORDER BY r.answer_id DESC LIMIT ?"
    args.append(max(0, int(max_turns)))
    rows = connection.execute(sql, args).fetchall()

    truncated = False
    turns_newest_first = []
    used_chars = 0
    for row in rows:
        question, q_cut = _truncate_text(row["question_text"], max_item_chars)
        answer, a_cut = _truncate_text(row["answer_text"], max_item_chars)
        block = f"Q#{row['question_message_id']}: {question}\nA#{row['answer_message_id']}: {answer}"
        block_len = len(block) + (2 if turns_newest_first else 0)
        if turns_newest_first and used_chars + block_len > max_total_chars:
            truncated = True
            break
        if not turns_newest_first and block_len > max_total_chars:
            block, _ = _truncate_text(block, max_total_chars)
            block_len = len(block)
            truncated = True
        if q_cut or a_cut:
            truncated = True
        used_chars += block_len
        turns_newest_first.append(
            (
                {
                    "request_id": row["request_id"],
                    "question_message_id": row["question_message_id"],
                    "answer_message_id": row["answer_message_id"],
                    "question": question,
                    "answer": answer,
                },
                block,
            )
        )

    turns_newest_first.reverse()
    turns = [item[0] for item in turns_newest_first]
    text = "\n\n".join(item[1] for item in turns_newest_first)
    return {
        "based_on": "last_completed_turn",
        "turns": turns,
        "text": text,
        "truncated": truncated,
        "total_chars": len(text),
    }


def public_side_chat(connection, row, include_messages=False, include_portable_context=False):
    message_count = connection.execute(
        "SELECT COUNT(*) FROM side_chat_messages WHERE side_chat_id=?", (row["id"],)
    ).fetchone()[0]
    data = {
        key: row[key]
        for key in (
            "id",
            "room_id",
            "parent_member_id",
            "parent_session_id",
            "fork_after_message_id",
            "mode",
            "based_on",
            "fallback_reason",
            "session_id",
            "title",
            "status",
            "created_at",
            "updated_at",
        )
    }
    data["message_count"] = message_count
    data["boundary_prompt"] = SIDE_CHAT_BOUNDARY_PROMPT
    if include_messages:
        rows = connection.execute(
            """SELECT * FROM (
                SELECT * FROM side_chat_messages WHERE side_chat_id=? ORDER BY id DESC LIMIT ?
            ) ORDER BY id""",
            (row["id"], SHOWN_MESSAGES),
        ).fetchall()
        data["messages"] = [_public_message(item) for item in rows]
    if include_portable_context:
        data["portable_context"] = build_portable_context(
            connection, row["room_id"], row["parent_member_id"], row["fork_after_message_id"]
        )
    return data


def _apply_chat_meta_updates(connection, side_chat_id, payload, now):
    row = connection.execute("SELECT * FROM side_chats WHERE id=?", (side_chat_id,)).fetchone()
    if not row:
        return
    mode = row["mode"]
    session_id = row["session_id"]
    fallback_reason = row["fallback_reason"]
    changed = False
    if "mode" in payload and payload.get("mode") is not None:
        new_mode = _validate_mode(payload.get("mode"), mode)
        if new_mode != mode:
            mode = new_mode
            changed = True
    if "session_id" in payload and payload.get("session_id") is not None:
        new_session_id = _validate_optional_str(payload.get("session_id"), "session_id", MAX_SESSION_ID_LENGTH)
        if new_session_id != session_id:
            session_id = new_session_id
            changed = True
    if "fallback_reason" in payload and payload.get("fallback_reason") is not None:
        new_reason = _validate_optional_str(payload.get("fallback_reason"), "fallback_reason", MAX_REASON_LENGTH)
        if new_reason != fallback_reason:
            fallback_reason = new_reason
            changed = True
    if mode == "native" and fallback_reason:
        fallback_reason = ""
        changed = True
    if changed:
        connection.execute(
            "UPDATE side_chats SET mode=?,session_id=?,fallback_reason=?,updated_at=? WHERE id=?",
            (mode, session_id, fallback_reason, now, side_chat_id),
        )


def create_side_chat(connection, room_id, token, payload):
    """Create a new independent side chat anchored to a room member."""
    require_owner(connection, room_id, token)
    if not isinstance(payload, dict):
        raise ValueError(Text("请求体须为对象"))
    if payload.get("parent_side_chat_id") not in (None, "", 0):
        raise ValueError(Text("侧聊不能再开启嵌套侧聊"))
    parent_member_id = _validate_positive_int(payload.get("parent_member_id"), "parent_member_id")
    mode = _validate_mode(payload.get("mode"), default="portable")
    based_on = payload.get("based_on") or "last_completed_turn"
    if based_on not in VALID_BASED_ON:
        raise ValueError(Text("based_on 须为 last_completed_turn"))
    fallback_reason = _validate_optional_str(payload.get("fallback_reason"), "fallback_reason", MAX_REASON_LENGTH)
    if mode == "native":
        fallback_reason = ""
    title = _validate_optional_str(payload.get("title"), "title", MAX_TITLE_LENGTH)
    parent_session_id = _validate_optional_str(payload.get("parent_session_id"), "parent_session_id", MAX_SESSION_ID_LENGTH)
    session_id = _validate_optional_str(payload.get("session_id"), "session_id", MAX_SESSION_ID_LENGTH)
    fork_after_message_id = payload.get("fork_after_message_id")
    if fork_after_message_id is not None:
        fork_after_message_id = _validate_positive_int(fork_after_message_id, "fork_after_message_id")

    begin_write(connection)
    member = connection.execute(
        "SELECT id FROM room_members WHERE room_id=? AND id=? AND status<>'removed'",
        (room_id, parent_member_id),
    ).fetchone()
    if not member:
        raise LookupError(Text("成员不存在或已离开"))
    if fork_after_message_id is not None:
        msg = connection.execute(
            "SELECT id FROM messages WHERE room_id=? AND id=?",
            (room_id, fork_after_message_id),
        ).fetchone()
        if not msg:
            raise LookupError(Text("指定的分叉消息不存在"))
    else:
        fork_after_message_id = _latest_completed_answer_id(connection, room_id, parent_member_id)

    now = int(time.time())
    cursor = connection.execute(
        """INSERT INTO side_chats (
            room_id, parent_member_id, parent_session_id, fork_after_message_id,
            mode, based_on, fallback_reason, session_id, title, status, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,'active',?,?)""",
        (
            room_id,
            parent_member_id,
            parent_session_id,
            fork_after_message_id,
            mode,
            based_on,
            fallback_reason,
            session_id,
            title,
            now,
            now,
        ),
    )
    row = _require_side_chat(connection, room_id, cursor.lastrowid)
    return public_side_chat(
        connection, row, include_messages=True, include_portable_context=(mode == "portable")
    )


def list_side_chats(connection, room_id, token, params=None):
    """List side chats for a room, optionally filtered by parent_member_id or status."""
    require_owner(connection, room_id, token)
    params = params or {}
    sql = "SELECT * FROM side_chats WHERE room_id=?"
    args = [room_id]
    member_param = params.get("parent_member_id")
    if member_param not in (None, ""):
        try:
            member_id = int(member_param)
        except (TypeError, ValueError):
            raise ValueError(Text("parent_member_id 须为正整数"))
        if member_id <= 0:
            raise ValueError(Text("parent_member_id 须为正整数"))
        sql += " AND parent_member_id=?"
        args.append(member_id)
    status_param = params.get("status")
    if status_param not in (None, "", "all"):
        if status_param not in VALID_STATUSES:
            raise ValueError(Text("status 须为 active、archived 或 all"))
        sql += " AND status=?"
        args.append(status_param)
    sql += " ORDER BY updated_at DESC, id DESC LIMIT ?"
    args.append(SHOWN_CHATS)
    rows = connection.execute(sql, args).fetchall()
    return {"side_chats": [public_side_chat(connection, row) for row in rows]}


def get_side_chat(connection, room_id, side_chat_id, token):
    """Read one side chat with its messages and bounded portable context."""
    require_owner(connection, room_id, token)
    row = _require_side_chat(connection, room_id, side_chat_id)
    return public_side_chat(connection, row, include_messages=True, include_portable_context=True)


def delete_side_chat(connection, room_id, side_chat_id, token, only_if_unused=False):
    """Delete a side chat; when only_if_unused is true, refuse if any message exists."""
    require_owner(connection, room_id, token)
    begin_write(connection)
    _require_side_chat(connection, room_id, side_chat_id)
    if only_if_unused:
        count = connection.execute(
            "SELECT COUNT(*) FROM side_chat_messages WHERE side_chat_id=?", (side_chat_id,)
        ).fetchone()[0]
        if count > 0:
            raise FileExistsError(Text("侧聊已有消息，不能按空侧聊清理"))
    connection.execute("DELETE FROM side_chats WHERE room_id=? AND id=?", (room_id, side_chat_id))
    return {"deleted": True, "id": side_chat_id}


def post_side_chat_message(connection, room_id, side_chat_id, token, payload):
    """Queue a user question inside a side chat with idempotent submission_id."""
    require_owner(connection, room_id, token)
    if not isinstance(payload, dict):
        raise ValueError(Text("请求体须为对象"))
    text = payload.get("text")
    submission_id = payload.get("submission_id")
    if not isinstance(text, str) or not text.strip() or len(text.strip()) > MAX_MESSAGE_LENGTH:
        raise ValueError(Text("侧聊内容须为 1–{value1} 字", value1=MAX_MESSAGE_LENGTH))
    if not isinstance(submission_id, str) or not 0 < len(submission_id) <= MAX_SUBMISSION_ID_LENGTH:
        raise ValueError(Text("侧聊提问须带 submission_id；重试沿用原编号"))

    begin_write(connection)
    chat = _require_side_chat(connection, room_id, side_chat_id)
    if chat["status"] != "active":
        raise FileExistsError(Text("侧聊已归档，不能继续提问"))

    earlier = connection.execute(
        "SELECT * FROM side_chat_messages WHERE room_id=? AND submission_id=?",
        (room_id, submission_id),
    ).fetchone()
    if earlier:
        if earlier["side_chat_id"] != side_chat_id or earlier["text"] != text:
            raise FileExistsError(Text("submission_id 已用于另一条侧聊消息"))
        return _public_message(earlier)

    now = int(time.time())
    cursor = connection.execute(
        """INSERT INTO side_chat_messages (
            side_chat_id, room_id, role, text, reply, status, reason, submission_id, created_at, updated_at
        ) VALUES (?,?,'user',?,'','pending','',?,?,?)""",
        (side_chat_id, room_id, text, submission_id, now, now),
    )
    connection.execute("UPDATE side_chats SET updated_at=? WHERE id=?", (now, side_chat_id))
    row = connection.execute(
        "SELECT * FROM side_chat_messages WHERE id=?", (cursor.lastrowid,)
    ).fetchone()
    return _public_message(row)


def side_chat_message_action(connection, room_id, side_chat_id, message_id, token, payload):
    """Handle runner lifecycle updates (start, reply, fail, stop) and optional mode/session writeback."""
    require_owner(connection, room_id, token)
    if not isinstance(payload, dict):
        raise ValueError(Text("请求体须为对象"))
    action = payload.get("action")
    if action not in TRANSITIONS:
        raise ValueError(Text("action 须为 {value1}", value1="、".join(TRANSITIONS)))
    reply = payload.get("text", payload.get("reply", ""))
    reason = payload.get("reason", "")
    if not isinstance(reply, str) or len(reply) > MAX_REPLY_LENGTH:
        raise ValueError(Text("text 最多 {value1} 字", value1=MAX_REPLY_LENGTH))
    if not isinstance(reason, str) or len(reason) > MAX_REASON_LENGTH:
        raise ValueError(Text("reason 最多 {value1} 字", value1=MAX_REASON_LENGTH))

    begin_write(connection)
    _require_side_chat(connection, room_id, side_chat_id)
    row = connection.execute(
        "SELECT * FROM side_chat_messages WHERE room_id=? AND side_chat_id=? AND id=?",
        (room_id, side_chat_id, message_id),
    ).fetchone()
    if not row:
        raise LookupError(Text("侧聊消息不存在"))

    now = int(time.time())
    _apply_chat_meta_updates(connection, side_chat_id, payload, now)

    allowed, target = TRANSITIONS[action]
    if row["status"] == target:
        return {
            "message": _public_message(row),
            "side_chat": public_side_chat(connection, _require_side_chat(connection, room_id, side_chat_id)),
        }
    if row["status"] not in (allowed if isinstance(allowed, tuple) else (allowed,)):
        raise FileExistsError(
            Text("这条侧聊消息当前为 {value1}，不能 {value2}", value1=row["status"], value2=action)
        )

    connection.execute(
        "UPDATE side_chat_messages SET status=?,reply=?,reason=?,updated_at=? WHERE id=?",
        (target, reply if action == "reply" else row["reply"], reason, now, message_id),
    )
    connection.execute("UPDATE side_chats SET updated_at=? WHERE id=?", (now, side_chat_id))
    updated_msg = connection.execute(
        "SELECT * FROM side_chat_messages WHERE id=?", (message_id,)
    ).fetchone()
    return {
        "message": _public_message(updated_msg),
        "side_chat": public_side_chat(connection, _require_side_chat(connection, room_id, side_chat_id)),
    }


def handle_side_chat(connection, room_id, rest, params, method, token, payload=None):
    """Dispatch /api/rooms/<room_id>/side-chats/* routes."""
    if not rest:
        if method == "GET":
            return list_side_chats(connection, room_id, token, params)
        if method == "POST":
            return create_side_chat(connection, room_id, token, payload)
        raise LookupError(Text("地址不存在"))
    if len(rest) == 1 and rest[0].isdigit():
        side_chat_id = int(rest[0])
        if method == "GET":
            return get_side_chat(connection, room_id, side_chat_id, token)
        if method == "DELETE":
            flag = str((params or {}).get("only_if_unused", "")).strip().lower()
            only_if_unused = flag in ("1", "true", "yes")
            return delete_side_chat(connection, room_id, side_chat_id, token, only_if_unused=only_if_unused)
        raise LookupError(Text("地址不存在"))
    if len(rest) == 2 and rest[0].isdigit() and rest[1] == "delete" and method == "POST":
        raw_flag = (payload or {}).get("only_if_unused", False) if isinstance(payload, dict) else False
        only_if_unused = raw_flag is True or str(raw_flag).strip().lower() in ("1", "true", "yes")
        return delete_side_chat(connection, room_id, int(rest[0]), token, only_if_unused=only_if_unused)
    if len(rest) == 2 and rest[0].isdigit() and rest[1] == "messages" and method == "POST":
        return post_side_chat_message(connection, room_id, int(rest[0]), token, payload)
    if (
        len(rest) == 3
        and rest[0].isdigit()
        and rest[1] == "messages"
        and rest[2].isdigit()
        and method == "POST"
    ):
        return side_chat_message_action(connection, room_id, int(rest[0]), int(rest[2]), token, payload)
    raise LookupError(Text("地址不存在"))
