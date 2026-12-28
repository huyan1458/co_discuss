"""Authenticate external Bot connectors and bind MCP tool calls to a room execution."""

import base64
import codecs
import hashlib
import hmac
import json
import os
import re
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit

from . import bot_guide, bot_schedules
from .admin import valid_avatar
from .free_room import bump_room_revision, lease_expired
from .runtime import begin_write, require_owner
from .texts import Text

KIND = "steward_bot"
BOT_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
TICKET_HASH = re.compile(r"[0-9a-f]{64}")
MAX_UPLOAD_BYTES = 3 * 1024 * 1024
MAX_BASE64_LENGTH = 4 * ((MAX_UPLOAD_BYTES + 2) // 3)
MAX_BODY = MAX_BASE64_LENGTH + 16 * 1024  # JSON-RPC metadata; also bounded by the public Worker.
MAX_CONTEXT = 8000
MAX_PROGRESS = 1000
MAX_IMAGE_BYTES = 512 * 1024
MAX_ANSWER = 32000
MAX_FILES = 10
MAX_TEXT_PAGE = 32 * 1024
MAX_PROACTIVE_TEXT = 8000
PROACTIVE_PER_HOUR = 12
PROACTIVE_INTERVAL_SECONDS = 60
PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")
IDENTITY_FIELDS = ("bot_id", "adapter", "display_name", "external_url", "avatar")
TICKET_PROPERTY = {"type": "string", "maxLength": 256}
READ_ONLY_TOOLS = frozenset("codiscuss_" + name for name in (
    "guide", "read_context", "read_attachment", "list_rooms", "room_view", "message_view",
    "message_list", "task_view", "room_reply", "schedule_list"))
DESTRUCTIVE_TOOLS = frozenset({"codiscuss_schedule_remove"})
TOOL_ARGUMENTS = {
    "codiscuss_guide": (("ticket",), {"topic": {"type": "string", "enum": list(bot_guide.TOPICS), "default": "default"}},
                        "Read the collaboration rules, HTML guide or cross-room instructions."),
    "codiscuss_read_context": (("ticket",), {
        "limit": {"type": "integer", "minimum": 1, "maximum": 10, "default": 6},
        "before_id": {"type": "integer", "minimum": 1},
    }, "Read recent visible messages for this task. Use before_id to page back."),
    "codiscuss_report_progress": (("ticket", "text"), {
        "text": {"type": "string", "maxLength": MAX_PROGRESS},
        "prompt_version": {"type": "integer", "minimum": 1},
        "waiting_approval": {"type": "boolean", "default": False},
    }, "Report progress or a wait for approval. Include your Routine prompt_version on each report. The first successful report returns the default guide."),
    "codiscuss_submit_answer": (("ticket", "answer"), {
        "answer": {"type": "string", "maxLength": MAX_ANSWER},
        "attachment_ids": {"type": "array", "maxItems": MAX_FILES, "uniqueItems": True, "items": {"type": "string"}},
    }, "Submit this task's final answer. Retry with the same ticket and answer."),
    "codiscuss_upload_attachment": (("ticket", "file_name", "content_type", "data_base64"), {
        "file_name": {"type": "string", "maxLength": 255},
        "content_type": {"type": "string"},
        "data_base64": {"type": "string", "maxLength": MAX_BASE64_LENGTH},
    }, "Upload any file type, including standalone interactive .html/.htm pages (sandboxed webpage preview in the room), source code, documents, images, PDF and ZIP. Maximum 3 MiB or the room attachment limit, whichever is smaller. Use the returned attachment_id when submitting this task's answer."),
    "codiscuss_read_attachment": (("ticket", "attachment_id"), {
        "attachment_id": {"type": "string"},
        "offset": {"type": "integer", "minimum": 0},
        "limit": {"type": "integer", "minimum": 4, "maximum": MAX_TEXT_PAGE},
    }, "Read a visible room image or one page of a UTF-8 text attachment. Continue using next_offset."),
    "codiscuss_post_proactive": (("text",), {
        "text": {"type": "string", "maxLength": MAX_PROACTIVE_TEXT},
        "idempotency_key": {"type": "string", "minLength": 1, "maxLength": 128},
    }, "Post an independent update to this Bot's bound room. Never use this instead of submitting a task's answer."),
}


IDENTIFIER = {"type": "integer", "minimum": 1}
ROOM_ARGUMENT = {"room_id": {"type": "string", "maxLength": 100}}
REQUEST_IDS = {"type": "array", "items": IDENTIFIER, "maxItems": 50, "uniqueItems": True}
TOOL_ARGUMENTS.update({
    "codiscuss_list_rooms": (("ticket",), {
        "query": {"type": "string", "maxLength": 256},
        "include_archived": {"type": "boolean", "default": False},
        "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 50},
        "offset": {"type": "integer", "minimum": 0, "default": 0},
    }, "List same-site collaboration rooms visible from this Bot window. Excludes archived rooms by default; use query, offset and limit to page."),
    "codiscuss_room_view": (("ticket",), ROOM_ARGUMENT, "Read the room and member display names; defaults to the task room."),
    "codiscuss_message_view": (("ticket", "message_id"), {**ROOM_ARGUMENT, "message_id": IDENTIFIER},
                              "Read the exact numbered message within the discussion boundary."),
    "codiscuss_message_list": (("ticket",), {**ROOM_ARGUMENT, "after": IDENTIFIER, "before": IDENTIFIER,
        "limit": {"type": "integer", "minimum": 1, "maximum": 10},
        **{key: {"type": "string", "maxLength": 256} for key in ("author", "query", "kind")}},
        "List visible messages by cursor, author, keyword or kind. Cursor bounds are exclusive."),
    "codiscuss_task_view": (("ticket",), {}, "Read the current task, discussion question and queued requests."),
    "codiscuss_decline_requests": (("ticket", "request_ids"), {"request_ids": REQUEST_IDS},
                                  "Decline only your own pending requests by number from task_view."),
    "codiscuss_room_ask": (("ticket", "room_id", "text", "submission_id"), {**ROOM_ARGUMENT,
        "text": {"type": "string", "maxLength": MAX_ANSWER}, "submission_id": {"type": "string", "minLength": 8, "maxLength": 64},
        "attachment_ids": {"type": "array", "maxItems": MAX_FILES, "uniqueItems": True, "items": {"type": "string"}}},
        "Ask the host of another permitted room. Reuse submission_id on retries and save receipt_id. attachment_ids may name files visible in this window or uploaded in this task; the other room receives its own copy."),
    "codiscuss_room_reply": (("ticket", "receipt_id"), {"receipt_id": IDENTIFIER},
                            "Read the status or answer for your own cross-room receipt."),
})
TOOL_ARGUMENTS["codiscuss_read_attachment"][1].update(ROOM_ARGUMENT)
TOOL_ARGUMENTS.update(bot_schedules.TOOL_ARGUMENTS)
TOOL_ARGUMENTS["codiscuss_submit_answer"][1].update({
    "also_request_ids": REQUEST_IDS, "awaiting_user": {"type": "boolean"},
})


def metadata(value):
    """Validate the public metadata before creating or updating a Bot window."""
    if not isinstance(value, dict) or set(value) - set(IDENTITY_FIELDS):
        raise ValueError(Text("external_bot 须为有效对象"))
    bot_id, adapter, name, url, avatar = (value.get(key, "") for key in IDENTITY_FIELDS)
    if not isinstance(bot_id, str) or not BOT_ID.fullmatch(bot_id):
        raise ValueError(Text("bot_id 无效"))
    if not isinstance(adapter, str) or not BOT_ID.fullmatch(adapter):
        raise ValueError(Text("adapter 无效"))
    if not isinstance(name, str) or not name.strip() or len(name.strip()) > 80:
        raise ValueError(Text("display_name 须为 1–80 字"))
    if not isinstance(url, str) or len(url) > 2048 or any(ord(char) <= 32 for char in url):
        raise ValueError(Text("external_url 须为 HTTPS 链接"))
    if url:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username is not None or parsed.password is not None:
            raise ValueError(Text("external_url 须为 HTTPS 链接"))
    return dict(zip(IDENTITY_FIELDS, (bot_id, adapter, name.strip(), url, valid_avatar(avatar))))


def public_metadata(connection, room_id):
    """Return the window's non-secret binding."""
    row = connection.execute("""SELECT bot_id,adapter,display_name,external_url,avatar
        FROM moss_external_bots WHERE room_id=?""", (room_id,)).fetchone()
    return dict(row) if row else None


def window_bindings(connection):
    """Return all public Bot window bindings for a directory projection."""
    return {row["room_id"]: {key: row[key] for key in IDENTITY_FIELDS} for row in connection.execute(
        "SELECT room_id,bot_id,adapter,display_name,external_url,avatar FROM moss_external_bots")}


def sync_member_label(connection, room_id, bot):
    """Use the Bot display name as its member label without changing the runner identity."""
    connection.execute("""INSERT INTO member_labels (room_id,name,label,updated_at)
        SELECT room_id,name,?,? FROM room_members
        WHERE room_id=? AND adapter=? AND access='runner' AND status<>'removed'
        ON CONFLICT(room_id,name) DO UPDATE SET label=excluded.label,updated_at=excluded.updated_at""",
                       (bot["display_name"], int(time.time()), room_id, bot["adapter"]))


def update_metadata(connection, room_id, payload):
    """Change the window title and public Bot metadata, preserving its identity."""
    current = public_metadata(connection, room_id)
    if not current:
        raise LookupError(Text("外部 Bot 窗口不存在"))
    updated = metadata({**current, **payload})
    if any(updated[key] != current[key] for key in ("bot_id", "adapter")):
        raise ValueError(Text("不能修改外部 Bot 的绑定"))
    connection.execute("UPDATE moss_external_bots SET display_name=?,external_url=?,avatar=? WHERE room_id=?",
                       (updated["display_name"], updated["external_url"], updated["avatar"], room_id))
    connection.execute("UPDATE rooms SET title=? WHERE id=?", (updated["display_name"], room_id))
    if "display_name" in payload:
        sync_member_label(connection, room_id, updated)
    bump_room_revision(connection, room_id)
    return updated


def bot_settings(home, bot_id):
    """Load only this Bot's private runner settings."""
    try:
        data = json.loads((home / "notify" / "moss-bots.json").read_text(encoding="utf-8-sig"))
        bots = data.get("bots", data) if isinstance(data, dict) else {}
        entry = bots.get(bot_id) if isinstance(bots, dict) else None
    except (OSError, ValueError):
        return {}
    return entry if isinstance(entry, dict) else {}


def authorized(home, bot_id, authorization):
    """Validate the distinct Bot credential using the runner's private settings."""
    if not home or not BOT_ID.fullmatch(bot_id) or not authorization.startswith("Bearer "):
        return False
    entry = bot_settings(home, bot_id)
    token = entry.get("mcp_token") if isinstance(entry, dict) else None
    supplied = authorization.removeprefix("Bearer ")
    return (isinstance(token, str) and bool(token) and entry.get("enabled", True) is True
            and hmac.compare_digest(token.encode(), supplied.encode()))


def accept_probe(home, bot_id, digest, args):
    """A setup probe can acknowledge pong only, without a room, execution or answer."""
    directory = home / "notify" / "moss-bot-probes"
    path = directory / f"{digest}.json"
    try:
        probe = json.loads(path.read_text(encoding="utf-8"))
        if (not isinstance(probe, dict) or probe.get("bot_id") != bot_id or args.get("answer") != "pong"
                or type(probe.get("expires_at")) is not int or probe["expires_at"] <= int(time.time() * 1000)):
            return False
        (directory / f"{digest}.received").touch(exist_ok=True)
    except (OSError, ValueError):
        return False
    return True


def linked_request(connection, room_id, execution_id, request_id):
    """Read the authoritative request, execution and Bot-window association."""
    return connection.execute("""SELECT r.status AS request_status,r.message_id,r.execution_id,
        e.status AS execution_status,e.lease_until,m.status AS member_status,e.member_id,b.bot_id,d.archived
        FROM member_requests r JOIN member_executions e ON e.id=? AND e.room_id=r.room_id AND e.member_id=r.member_id
        JOIN room_members m ON m.id=e.member_id
        JOIN room_directory d ON d.room_id=r.room_id AND d.system_kind=?
        JOIN moss_external_bots b ON b.room_id=r.room_id AND b.adapter=m.adapter
        WHERE r.room_id=? AND r.id=? AND m.access='runner' AND m.role='host'""",
        (execution_id, KIND, room_id, request_id)).fetchone()


def live_request(link):
    """Only an active Bot window and its attached delivering request can use a ticket."""
    return (link and not link["archived"] and link["member_status"] == "active"
            and link["request_status"] == "delivering" and link["execution_status"] in ("dispatched", "started")
            and not lease_expired(link["lease_until"], int(time.time())))


def issue_ticket(connection, room_id, execution_id, token, payload):
    """Register the runner's ticket hash without receiving or storing its secret."""
    begin_write(connection)
    require_owner(connection, room_id, token)
    request_id, digest = payload.get("request_id"), payload.get("ticket_hash")
    if (type(request_id) is not int or not 0 < request_id < 2**63
            or not isinstance(digest, str) or not TICKET_HASH.fullmatch(digest)):
        raise ValueError(Text("request_id 或 ticket_hash 无效"))
    link = linked_request(connection, room_id, execution_id, request_id)
    if not live_request(link) or link["execution_id"] != execution_id:
        raise FileExistsError(Text("执行已结束或请求不属于该执行"))
    found = connection.execute("SELECT * FROM bot_turn_tickets WHERE execution_id=? OR ticket_hash=?",
                               (execution_id, digest)).fetchall()
    if found:
        saved = found[0]
        if (len(found) != 1 or saved["execution_id"] != execution_id or saved["ticket_hash"] != digest
                or saved["request_id"] != request_id or saved["status"] != "active"):
            raise FileExistsError(Text("本次执行已有其他任务票据"))
    else:
        now = int(time.time())
        connection.execute("""INSERT INTO bot_turn_tickets
            (ticket_hash,bot_id,room_id,execution_id,request_id,status,created_at,updated_at)
            VALUES(?,?,?,?,?,'active',?,?)""", (digest, link["bot_id"], room_id, execution_id, request_id, now, now))
    return {"status": "active", "execution_id": execution_id, "request_id": request_id}


def ticket_status(connection, room_id, execution_id):
    """Expose the ticket state to its room owner without exposing credential material."""
    row = connection.execute("""SELECT request_id,status FROM bot_turn_tickets
        WHERE room_id=? AND execution_id=?""", (room_id, execution_id)).fetchone()
    return dict(row) if row else None


def tool_error(code):
    """Return a stable tool error without exposing room data or credentials."""
    return {"isError": True, "content": [{"type": "text", "text": code}]}


def tool_result(data):
    """Emit the JSON both as structured output and as text for older MCP clients."""
    return {"structuredContent": data, "content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False)}]}


def tools_list():
    """Describe the tools and their argument bounds."""
    return {"tools": [
        {"name": name, "description": description,
         "annotations": {"readOnlyHint": name in READ_ONLY_TOOLS, "destructiveHint": name in DESTRUCTIVE_TOOLS}, "inputSchema": {
            "type": "object", "required": required, "additionalProperties": False,
            "properties": ({"ticket": TICKET_PROPERTY} if "ticket" in required else {}) | properties,
        }} for name, (required, properties, description) in TOOL_ARGUMENTS.items()
    ]}


def context_cutoff(connection, ticket, before=2**63 - 1):
    from .session_room import session_message_access
    boundary = connection.execute("""SELECT MIN(s.read_until) FROM session_requests s
        JOIN member_requests r ON r.id=s.member_request_id
        WHERE r.execution_id=? AND s.purpose='discuss'""", (ticket["execution_id"],)).fetchone()[0]
    current = session_message_access(connection, ticket["room_id"], {})
    return min([before, *(value + 1 for value in (boundary, current) if value is not None)])


def context_attachments(connection, room_id, message_id):
    """Return only published attachment metadata, with the room's numbering."""
    first = connection.execute("SELECT COUNT(*) FROM attachments WHERE room_id=? AND message_id<?",
                               (room_id, message_id)).fetchone()[0] + 1
    rows = connection.execute("""SELECT id,file_name,content_type,size,position FROM attachments
        WHERE room_id=? AND message_id=? AND private_scope=0 AND private_chat_id IS NULL
        ORDER BY position,id""", (room_id, message_id))
    return [{**{key: row[key] for key in ("id", "file_name", "content_type", "size")},
             "number": first + row["position"]} for row in rows]


def context(connection, ticket, args):
    """Page through unwithdrawn messages up to the execution's discussion cutoff."""
    limit, before = args.get("limit", 6), args.get("before_id", 2**63 - 1)
    if type(limit) is not int or not 1 <= limit <= 10 or type(before) is not int or not 1 <= before < 2**63:
        return tool_error("invalid_context_range")
    before = context_cutoff(connection, ticket, before)
    rows = connection.execute("""SELECT m.id,m.author,substr(m.text,1,?) AS text FROM messages m JOIN message_details d ON d.message_id=m.id
        WHERE m.room_id=? AND m.id<? AND d.kind='chat' AND m.source<>'system'
        AND NOT EXISTS (SELECT 1 FROM message_withdrawals w WHERE w.message_id=m.id)
        ORDER BY m.id DESC LIMIT ?""", (MAX_CONTEXT, ticket["room_id"], before, limit)).fetchall()
    remaining = MAX_CONTEXT
    messages = []
    for row in rows:
        text = row["text"][:remaining]
        messages.append({"id": row["id"], "author": row["author"], "text": text,
                         "attachments": context_attachments(connection, ticket["room_id"], row["id"])})
        remaining -= len(text)
        if not remaining:
            break
    return tool_result({"messages": list(reversed(messages))})


def read_attachment(connection, ticket, args, load, *, room_id=None, before=None):
    """Resolve only visible published attachments before making any byte read."""
    identifier, offset, limit = args["attachment_id"], args.get("offset", 0), args.get("limit", MAX_TEXT_PAGE)
    if (not isinstance(identifier, str) or not BOT_ID.fullmatch(identifier)
            or type(offset) is not int or not 0 <= offset < 2**63
            or type(limit) is not int or not 4 <= limit <= MAX_TEXT_PAGE):
        return tool_error("invalid_attachment_range")
    row = connection.execute("""SELECT a.* FROM attachments a JOIN messages m ON m.id=a.message_id AND m.room_id=a.room_id
        JOIN message_details d ON d.message_id=m.id AND d.kind='chat'
        WHERE a.id=? AND a.room_id=? AND m.id<? AND a.private_scope=0 AND a.private_chat_id IS NULL
        AND m.source<>'system' AND NOT EXISTS (SELECT 1 FROM message_withdrawals w WHERE w.message_id=m.id)
        AND NOT EXISTS (SELECT 1 FROM internal_task_messages t WHERE t.message_id=m.id)""",
                             (identifier, room_id or ticket["room_id"], before if before is not None else context_cutoff(connection, ticket))).fetchone()
    if not row or row["cleared_at"] is not None:
        return tool_error("attachment_unavailable")
    content_type = row["content_type"].lower().split(";", 1)[0].strip()
    if content_type.startswith("image/"):
        if offset:
            return tool_error("invalid_attachment_range")
        return image_attachment(row, content_type, load)
    if not content_type.startswith("text/") and content_type not in ("application/json", "application/xml", "application/x-ndjson"):
        if content_type == "application/pdf" or content_type.startswith(("audio/", "video/")):
            return tool_error("unsupported_attachment_type")
        # Ordinary uploads store unrecognized formats as downloads, including HTML and source code.
        sample = load(row, 0, min(row["size"], 4096)) if row["size"] else b""
        if sample is None:
            return tool_error("attachment_unavailable")
        try:
            codecs.getincrementaldecoder("utf-8")().decode(sample, final=len(sample) == row["size"])
        except UnicodeDecodeError:
            return tool_error("unsupported_attachment_type")
        if any(byte < 32 and byte not in (9, 10, 12, 13) for byte in sample):
            return tool_error("unsupported_attachment_type")
    if offset > row["size"]:
        return tool_error("invalid_attachment_range")
    return text_attachment(row, offset, limit, load)


def image_attachment(row, content_type, load):
    """Return one image block, never a base64 duplicate or an outsize frame."""
    thumbnail = row["size"] > MAX_IMAGE_BYTES
    data = load(row, 0, MAX_IMAGE_BYTES + 1, thumbnail=thumbnail)
    if not data:
        return tool_error("attachment_image_too_large" if thumbnail else "attachment_unavailable")
    if len(data) > MAX_IMAGE_BYTES:
        return tool_error("attachment_image_too_large")
    return {"content": [{"type": "image", "mimeType": ("image/jpeg" if data.startswith(b"\xff\xd8\xff") else row["thumbnail_type"] or "image/jpeg") if thumbnail else content_type,
                         "data": base64.b64encode(data).decode("ascii")}]}


def text_attachment(row, offset, limit, load):
    """Page in source bytes, never split a UTF-8 character between returned pages."""
    count = min(limit, row["size"] - offset)
    data = load(row, offset, count) if count else b""
    if data is None or len(data) < count:
        return tool_error("attachment_unavailable")
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    text = decoder.decode(data, final=offset + len(data) >= row["size"])
    end = offset + len(data) - len(decoder.getstate()[0])
    return tool_result({"text": text, "offset": offset, "next_offset": end if end < row["size"] else None})


def post_proactive(connection, bot_id, args):
    """Post without executing, closing, or starting a request chain."""
    text = args.get("text")
    if not isinstance(text, str) or not text.strip() or len(text.strip()) > MAX_PROACTIVE_TEXT:
        return tool_error("invalid_proactive_text")
    begin_write(connection)
    member = connection.execute("""SELECT b.room_id,m.name FROM moss_external_bots b
        JOIN room_directory d ON d.room_id=b.room_id AND d.system_kind=? AND NOT d.archived
        JOIN room_members m ON m.room_id=b.room_id AND m.adapter=b.adapter AND m.status='active' AND m.access='runner'
        WHERE b.bot_id=?""", (KIND, bot_id)).fetchone()
    if not member:
        return tool_error("bot_room_unavailable")
    room, name = member["room_id"], member["name"]
    key = args.get("idempotency_key")
    if "idempotency_key" in args and (not isinstance(key, str) or not 1 <= len(key) <= 128):
        return tool_error("invalid_idempotency_key")
    submission = "bot-proactive-" + (hashlib.sha256(json.dumps([bot_id, key]).encode()).hexdigest() if key else uuid.uuid4().hex)
    if key:
        previous = connection.execute("""SELECT m.id,m.text FROM messages m JOIN proactive_messages p ON p.message_id=m.id
            WHERE m.room_id=? AND m.submission_id=? AND m.author=?""", (room, submission, name)).fetchone()
        if previous:
            if previous["text"] != text.strip():
                return tool_error("proactive_conflict")
            return tool_result({"ok": True, "message_id": previous["id"], "duplicate": True})
    now = datetime.now(timezone.utc)
    cutoff = datetime.fromtimestamp(now.timestamp() - 3600, timezone.utc).isoformat(timespec="seconds")
    count, latest = connection.execute("""SELECT COUNT(*),MAX(m.created_at) FROM messages m
        JOIN proactive_messages p ON p.message_id=m.id WHERE m.room_id=? AND m.author=? AND m.created_at>?""",
                                        (room, name, cutoff)).fetchone()
    if count >= PROACTIVE_PER_HOUR or (latest and now.timestamp() - datetime.fromisoformat(latest).timestamp() < PROACTIVE_INTERVAL_SECONDS):
        return tool_error("proactive_rate_limited")
    message_id = connection.execute("""INSERT INTO messages(room_id,author,text,source,submission_id,created_at)
        VALUES(?,?,?,'api',?,?)""", (room, name, text.strip(), submission,
                                  now.isoformat(timespec="seconds"))).lastrowid
    connection.execute("INSERT INTO message_details(message_id,kind,submitted_by) VALUES(?,'chat',?)", (message_id, name))
    connection.execute("INSERT INTO proactive_messages(message_id) VALUES(?)", (message_id,))
    connection.moss_updates.add(room)
    return tool_result({"ok": True, "message_id": message_id})


def has_progress(connection, ticket):
    """Check the execution rather than an individual ticket for the first successful report."""
    return connection.execute("SELECT 1 FROM bot_execution_progress WHERE execution_id=?",
                              (ticket["execution_id"],)).fetchone() is not None


def guide(home, bot_id, topic):
    """Build rules using the same private settings the owner edits through the runner."""
    custom = bot_settings(home, bot_id).get("custom_prompt", "") if topic == "default" else ""
    return bot_guide.guide_payload(topic, custom)


def progress(connection, ticket, args, home):
    """Save the current remote progress for the original execution."""
    text, waiting = args.get("text"), args.get("waiting_approval", False)
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_PROGRESS or type(waiting) is not bool:
        return tool_error("invalid_progress")
    version = args.get("prompt_version", 1)
    if type(version) is not int or version < 1:
        return tool_error("invalid_prompt_version")
    first = not has_progress(connection, ticket)
    if first or "prompt_version" in args:
        connection.bot_prompt_version = version
    connection.execute("""INSERT INTO bot_execution_progress(execution_id,text,waiting_approval,updated_at)
        VALUES(?,?,?,?) ON CONFLICT(execution_id) DO UPDATE SET text=excluded.text,
        waiting_approval=excluded.waiting_approval,updated_at=excluded.updated_at""",
        (ticket["execution_id"], text.strip(), int(waiting), int(time.time())))
    connection.execute("UPDATE member_executions SET activity=?,activity_at=? WHERE id=?",
                       ("waiting_approval" if waiting else "thinking", int(time.time()), ticket["execution_id"]))
    bump_room_revision(connection, ticket["room_id"])
    connection.moss_updates.add(ticket["room_id"])
    return tool_result({"ok": True, "waiting_approval": waiting, **(guide(home, ticket["bot_id"], "default") if first else {})})


def answer_files(connection, ticket, identifiers, answer):
    """Map upload placeholders to the submitted order before native room numbering."""
    placeholders = {}
    for position, identifier in enumerate(identifiers, 1):
        row = connection.execute("""SELECT u.number,a.content_type FROM bot_turn_uploads u JOIN attachments a
            ON a.id=u.attachment_id WHERE u.ticket_hash=? AND a.id=? AND a.room_id=? AND a.message_id IS NULL
            AND a.private_chat_id IS NULL AND a.private_scope=0 AND a.cleared_at IS NULL""",
            (ticket["ticket_hash"], identifier, ticket["room_id"])).fetchone()
        if not row:
            return None
        kind = "图片" if row["content_type"].startswith("image/") else "文件"
        placeholders[f"[{kind} #{row['number']}]"] = f"[{kind} #{position}]"
    missing = [value for key, value in placeholders.items() if key not in answer]
    answer = re.sub(r"\[(?:图片|文件) #\d+\]", lambda m: placeholders.get(m[0], m[0]), answer)
    return "\n".join([answer, *missing]).strip()


def submit_answer(connection, ticket, link, args, append):
    """Persist one canonical room answer and a matching replay receipt."""
    answer = args.get("answer")
    ids = args.get("attachment_ids", [])
    if (not isinstance(ids, list) or len(ids) > MAX_FILES or any(not isinstance(i, str) for i in ids)
            or len(set(ids)) != len(ids)):
        return tool_error("invalid_attachment_ids")
    if not isinstance(answer, str) or len(answer) > MAX_ANSWER or (not answer.strip() and not ids):
        return tool_error("invalid_answer")
    also = args.get("also_request_ids", [])
    waiting = args.get("awaiting_user", False)
    if (type(waiting) is not bool or not isinstance(also, list) or len(also) > 50
            or any(type(item) is not int or not 0 < item < 2**63 for item in also) or len(set(also)) != len(also)):
        return tool_error("invalid_answer_options")
    options = {"also_request_ids": also, "awaiting_user": waiting}
    digest = hashlib.sha256(answer.encode()).hexdigest()
    if ticket["status"] == "completed":
        receipt = json.loads(ticket["receipt_json"])
        if (digest != receipt.pop("answer_hash") or ids != receipt.pop("attachment_ids", [])
                or options != receipt.pop("options", {"also_request_ids": [], "awaiting_user": False})):
            return tool_error("answer_conflict")
        return tool_result({**receipt, "duplicate": True})
    if ids:
        answer = answer_files(connection, ticket, ids, answer)
        if answer is None:
            return tool_error("attachment_unavailable")
        if len(answer) > MAX_ANSWER:
            return tool_error("invalid_answer")
    member = connection.execute("SELECT * FROM room_members WHERE id=?", (link["member_id"],)).fetchone()
    message = append(ticket["room_id"], member, {"author": member["name"], "text": answer, "source": "api", "attachment_ids": ids,
        "execution_id": ticket["execution_id"], "submission_id": f"bot-turn-{ticket['execution_id']}",
        **{key: value for key, value in options.items() if value}})
    receipt = {"ok": True, "message_id": message["id"], "execution_id": ticket["execution_id"], "duplicate": False}
    connection.execute("""UPDATE bot_turn_tickets SET status='completed',receipt_json=?,updated_at=? WHERE ticket_hash=?""",
                       (json.dumps({**receipt, "answer_hash": digest, "attachment_ids": ids, "options": options}), int(time.time()), ticket["ticket_hash"]))
    return tool_result(receipt)


def call_tool(connection, bot_id, params, append, home, load, upload, room_tools, handoff=None):
    """Dispatch one allowlisted tool with execution authorization under the writer lock.

    `handoff(ticket, link, answer_id)` runs once after a task's answer is first saved, to pass it on if the owner asked."""
    name, args = params.get("name"), params.get("arguments")
    if not isinstance(name, str) or name not in TOOL_ARGUMENTS or not isinstance(args, dict):
        return tool_error("invalid_tool")
    required, properties, _ = TOOL_ARGUMENTS[name]
    if set(required) - args.keys() or args.keys() - (properties.keys() | set(required)):
        return tool_error("invalid_arguments")
    if name == "codiscuss_post_proactive":
        return post_proactive(connection, bot_id, args)
    secret = args["ticket"]
    if not isinstance(secret, str) or not 1 <= len(secret) <= 256:
        return tool_error("invalid_ticket")
    digest = hashlib.sha256(secret.encode()).hexdigest()
    if name == "codiscuss_submit_answer" and accept_probe(home, bot_id, digest, args):
        return tool_result({"ok": True, "probe": True})
    if name in ("codiscuss_guide", "codiscuss_read_attachment", "codiscuss_list_rooms", "codiscuss_room_view",
                "codiscuss_message_view", "codiscuss_message_list", "codiscuss_task_view", "codiscuss_schedule_list"):
        connection.execute("BEGIN")
    else:
        begin_write(connection)
    ticket = connection.execute("SELECT * FROM bot_turn_tickets WHERE bot_id=? AND ticket_hash=?",
                                (bot_id, digest)).fetchone()
    if not ticket or ticket["status"] == "cancelled":
        return tool_error("invalid_ticket")
    link = linked_request(connection, ticket["room_id"], ticket["execution_id"], ticket["request_id"])
    if ticket["status"] == "completed" and name == "codiscuss_submit_answer" and link and not link["archived"] and link["bot_id"] == bot_id:
        return submit_answer(connection, ticket, link, args, append)
    late_answer = (name == "codiscuss_submit_answer" and link and not link["archived"]
                   and link["member_status"] == "active" and link["execution_status"] == "failed"
                   and link["request_status"] == "failed")
    if (ticket["status"] != "active" or not (live_request(link) or late_answer)
            or link["execution_id"] != ticket["execution_id"] or link["bot_id"] != bot_id):
        return tool_error("execution_closed")
    if name == "codiscuss_guide":
        topic = args.get("topic", "default")
        if topic not in bot_guide.TOPICS:
            return tool_error("invalid_topic")
        return tool_result(guide(home, bot_id, topic))
    if name in bot_schedules.TOOLS:
        return bot_schedules.dispatch(connection, home, bot_id, name, ticket, args, link)
    if name not in ("codiscuss_read_context", "codiscuss_report_progress", "codiscuss_submit_answer",
                    "codiscuss_upload_attachment", "codiscuss_read_attachment") or (
                        name == "codiscuss_read_attachment" and "room_id" in args):
        return room_tools(name, ticket, link, args)
    if name == "codiscuss_upload_attachment":
        return upload(ticket, link, args)
    if name == "codiscuss_read_attachment":
        return read_attachment(connection, ticket, args, load)
    if name == "codiscuss_read_context":
        result = context(connection, ticket, args)
        if not result.get("isError"):
            now = int(time.time())
            connection.execute("UPDATE bot_turn_tickets SET updated_at=? WHERE ticket_hash=?",
                               (max(now, ticket["created_at"] + 1), ticket["ticket_hash"]))
            connection.execute("UPDATE member_executions SET activity_at=? WHERE id=?", (now, ticket["execution_id"]))
            bump_room_revision(connection, ticket["room_id"])
            connection.moss_updates.add(ticket["room_id"])
        return result
    if name == "codiscuss_report_progress":
        return progress(connection, ticket, args, home)
    result = submit_answer(connection, ticket, link, args, append)
    saved = result.get("structuredContent", {})
    if saved.get("ok") and not has_progress(connection, ticket):
        connection.bot_prompt_version = 1
    if saved.get("ok") and handoff and not late_answer:
        handoff(ticket, link, saved["message_id"])
    return result


def rpc_error(identifier, code, message):
    """Build a JSON-RPC error with a stable machine-readable code."""
    return {"jsonrpc": "2.0", "id": identifier, "error": {"code": code, "message": message}}


def rpc(connection, bot_id, payload, append, home, load, upload, room_tools, handoff=None):
    """Handle one stateless, JSON-response MCP request or notification."""
    identifier = payload.get("id")
    if identifier is not None and type(identifier) not in (str, int):
        return rpc_error(None, -32600, "Invalid Request")
    method = payload.get("method")
    if payload.get("jsonrpc") != "2.0" or not isinstance(method, str):
        return rpc_error(identifier, -32600, "Invalid Request")
    if "id" not in payload:
        return None
    params = payload.get("params", {})
    if not isinstance(params, dict):
        return rpc_error(identifier, -32602, "Invalid params")
    if method == "initialize":
        version = params.get("protocolVersion")
        result = {"protocolVersion": version if version in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
                  "instructions": bot_guide.initialize_instructions(), "capabilities": {"tools": {}}, "serverInfo": {"name": "CoDiscuss Bot", "version": "1.0.0"}}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = tools_list()
    elif method == "tools/call":
        result = call_tool(connection, bot_id, params, append, home, load, upload, room_tools, handoff)
    else:
        return rpc_error(identifier, -32601, "Method not found")
    return {"jsonrpc": "2.0", "id": identifier, "result": result}


def observe_callback(home, bot_id, payload, response, reported_version=None):
    """Record a committed real callback without touching the Bot's credential file."""
    if payload.get("method") != "tools/call" or not response:
        return
    params = payload.get("params")
    result = response.get("result", {}).get("structuredContent", {})
    if (not isinstance(params, dict) or params.get("name") not in ("codiscuss_submit_answer", "codiscuss_report_progress")
            or result.get("ok") is not True or result.get("probe")):
        return
    directory = home / "notify" / "moss-bot-health"
    path = directory / f"{bot_id}.json"
    observed_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if reported_version is not None:
        write_observation(directory / f"{bot_id}.version.json", reported_version)
    write_observation(path, {"last_test_at": observed_at, "last_test_ok": True, "last_error": ""})


def write_observation(path, value):
    """Publish a complete observation atomically for the runner's management view."""
    temporary = None
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            json.dump(value, output)
        os.replace(temporary, path)
    except OSError:
        # The callback and its database commit have already succeeded.
        if temporary:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
