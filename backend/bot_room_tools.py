"""Member-authorized room tools for a remote Bot's live execution."""

import hashlib
import json
import re

from . import bot_mcp
from .external_members import decline_requests, member_room_view
from .free_room import member_display_names, pending_requests
from .moss_results import reconcile_delegations
from .session_room import session_message_access

MAX_ID = 2**63 - 1
READ_TOOLS = {"codiscuss_room_view", "codiscuss_message_view", "codiscuss_message_list", "codiscuss_read_attachment"}


def positive_id(value):
    """Return whether a tool argument fits SQLite identifiers."""
    return type(value) is int and 0 < value <= MAX_ID


def read_cutoff(connection, ticket, target):
    """Apply the source cutoff and the target's ordinary cross-room read boundary."""
    cutoff = bot_mcp.context_cutoff(connection, ticket, MAX_ID) - 1
    target_cutoff = session_message_access(connection, target, {})
    return min(cutoff, target_cutoff) if target_cutoff is not None else cutoff


def transcript(connection, name, ticket, target, args, hooks, task_message_id=None):
    """Use normal message projections with the checked Bot cutoff and a bounded result."""
    cutoff = read_cutoff(connection, ticket, target)
    if name == "codiscuss_read_attachment":
        return bot_mcp.read_attachment(connection, ticket, args, hooks["load"], room_id=target, before=cutoff + 1)
    if name == "codiscuss_message_view":
        message_id = args["message_id"]
        if not positive_id(message_id):
            return bot_mcp.tool_error("invalid_message_id")
        if message_id > cutoff:
            return bot_mcp.tool_error("reading_boundary")
        row = hooks["message"](connection, target, message_id, bot_cutoff=cutoff)
        message = compact_message(row)
        if target == ticket["room_id"] and message_id == task_message_id:
            message["text"] = row["text"]
        return bot_mcp.tool_result({"message": message})
    limit = args.get("limit", 6)
    if type(limit) is not int or not 1 <= limit <= 10:
        return bot_mcp.tool_error("invalid_context_range")
    params = {"limit": limit, "max_output_chars": bot_mcp.MAX_CONTEXT}
    for key in ("after", "before"):
        if key in args:
            if not positive_id(args[key]):
                return bot_mcp.tool_error("invalid_context_range")
            params[key] = args[key]
    for key in ("author", "query", "kind"):
        if key in args:
            if not isinstance(args[key], str) or len(args[key]) > 256:
                return bot_mcp.tool_error("invalid_arguments")
            params["q" if key == "query" else key] = args[key]
    if "after" not in params and "before" not in params:
        params["before"] = cutoff + 1
    page = hooks["list"](connection, target, params, bot_cutoff=cutoff)
    rows = page["messages"]
    cursors = {key: page[key] for key in ("has_more", "has_earlier", "next_after", "remaining") if key in page}
    if page.get("has_earlier") and rows:
        cursors["next_before"] = rows[0]["id"]
    return bot_mcp.tool_result(cursors | {"messages": [compact_message(row) for row in rows]})


def compact_message(row):
    """Return only the transcript fields needed by the Bot, not room control metadata."""
    fields = ("id", "author", "author_label", "kind", "reply_to", "created_at", "withdrawn", "relay_room", "relay_reply_to")
    attachments = [{key: item[key] for key in ("id", "number", "file_name", "content_type", "size") if key in item}
                   for item in row.get("attachments", ())]
    return {key: row[key] for key in fields if key in row} | {"text": row["text"][:bot_mcp.MAX_CONTEXT], "attachments": attachments}


def task_view(connection, ticket, member, hooks):
    """Expose only the linked execution's actionable requests and the member's own queue."""
    execution = connection.execute("SELECT * FROM member_executions WHERE id=?", (ticket["execution_id"],)).fetchone()
    detail = hooks["execution"](connection, execution)
    fields = ("id", "message_id", "status", "purpose", "session_id", "round", "position",
              "read_until", "source_question", "cause_kind", "source_message_id")
    requests = [{key: row[key] for key in fields if row.get(key) is not None} for row in detail["requests"]]
    pending = [{key: row[key] for key in fields if row.get(key) is not None}
               for row in pending_requests(connection, member["id"])]
    return {"execution_id": execution["id"], "requests": requests, "queued_requests": pending}


def relay_receipt(connection, member_id, value, *, by_submission=False):
    """Locate a receipt belonging to exactly this originating expert seat."""
    field = "relay.submission_id" if by_submission else "relay.message_id"
    return connection.execute(f"""SELECT relay.message_id,m.text,s.target_room_id,s.target_message_id,s.state,
        d.state AS outcome,d.result_message_id FROM bot_relay_seats relay
        JOIN messages m ON m.id=relay.message_id JOIN room_relay_sends s ON s.message_id=m.id
        LEFT JOIN moss_delegations d ON d.message_id=m.id
        WHERE relay.member_id=? AND {field}=?""", (member_id, value)).fetchone()


def ask(connection, ticket, member, args, hooks):
    """Queue a native room-to-room question and create one Bot-window receipt atomically."""
    source, target = ticket["room_id"], args["room_id"]
    text, submission = args["text"], args["submission_id"]
    if source == target:
        return bot_mcp.tool_error("room_not_available")
    if not isinstance(text, str) or not text.strip() or len(text) > bot_mcp.MAX_ANSWER:
        return bot_mcp.tool_error("invalid_text")
    if not isinstance(submission, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", submission):
        return bot_mcp.tool_error("invalid_submission_id")
    previous = relay_receipt(connection, member["id"], submission, by_submission=True)
    if previous:
        if (previous["target_room_id"], previous["text"]) != (target, text.strip()):
            return bot_mcp.tool_error("submission_conflict")
        return bot_mcp.tool_result({"receipt_id": previous["message_id"], "duplicate": True, "state": previous["state"]})
    key = hashlib.sha256(json.dumps([source, member["id"], submission]).encode()).hexdigest()
    label = member_display_names(connection, source)[member["name"]]
    payload = {"author": "用户", "text": text.strip(), "submission_id": f"bot-ask-{key}",
               "relay": {"room_id": source, "host": label, "member": member["name"], "expect": "reply"}}
    connection.execute("SAVEPOINT bot_room_ask")
    try:
        with hooks["copies"](connection, member, target, args.get("attachment_ids", []), payload["submission_id"],
                                ("ticket", ticket["ticket_hash"])) as copies:
            if copies:
                payload["attachment_ids"] = copies
            hooks["send"](connection, member, target, payload, ticket["execution_id"], bot_window=True)
            receipt = connection.execute("""SELECT s.message_id,s.state FROM room_relay_sends s
                JOIN messages m ON m.id=s.message_id WHERE m.room_id=? AND m.submission_id=?""",
                (source, hooks["relay_key"](target, payload["submission_id"]))).fetchone()
            connection.execute("INSERT INTO bot_relay_seats VALUES(?,?,?)", (receipt["message_id"], member["id"], submission))
    except Exception:
        connection.execute("ROLLBACK TO bot_room_ask")
        raise
    finally:
        connection.execute("RELEASE bot_room_ask")
    connection.moss_updates.update((source, target))
    return bot_mcp.tool_result({"receipt_id": receipt["message_id"], "duplicate": False, "state": receipt["state"]})


def read_reply(connection, ticket, member, receipt_id, hooks):
    """Read this Bot's receipt using the same visibility as a fresh message read."""
    if not positive_id(receipt_id):
        return bot_mcp.tool_error("invalid_receipt_id")
    source = ticket["room_id"]
    receipt = relay_receipt(connection, member["id"], receipt_id)
    if not receipt or not hooks["visible"](connection, receipt["target_room_id"]):
        return bot_mcp.tool_error("receipt_not_available")
    target = receipt["target_room_id"]
    if (receipt_id > read_cutoff(connection, ticket, source)
            or receipt["target_message_id"] and receipt["target_message_id"] > read_cutoff(connection, ticket, target)):
        return bot_mcp.tool_error("reading_boundary")
    reconcile_delegations(connection, target)
    receipt = relay_receipt(connection, member["id"], receipt_id)
    result = {"receipt_id": receipt_id, "state": receipt["outcome"] or receipt["state"]}
    if receipt["outcome"] == "completed" and receipt["result_message_id"]:
        args = {"message_id": receipt["result_message_id"]}
        reply = transcript(connection, "codiscuss_message_view", ticket, target, args, hooks)
        if reply.get("isError"):
            return reply
        result.update(reply_room_id=target, **reply["structuredContent"])
    return bot_mcp.tool_result(result)


def list_rooms_page(connection, args, hooks):
    """Return a bounded page of visible rooms, active and filtered before slicing."""
    query = args.get("query", "")
    include_archived = args.get("include_archived", False)
    limit = args.get("limit", 50)
    offset = args.get("offset", 0)
    if (not isinstance(query, str) or len(query) > 256 or type(include_archived) is not bool
            or type(limit) is not int or not 1 <= limit <= 100
            or type(offset) is not int or offset < 0):
        return bot_mcp.tool_error("invalid_arguments")
    rows = hooks["rooms"](connection)
    needle = query.strip().lower()
    matched = [row for row in rows
               if (include_archived or not row.get("archived"))
               and (not needle or needle in (row.get("title") or "").lower() or needle in row["id"].lower()
                    or (row.get("kind") == "steward" and any(needle in alias for alias in ("moss", "steward", "主理人", "moss主理人"))))]
    page = matched[offset:offset + limit]
    has_more = offset + len(page) < len(matched)
    return bot_mcp.tool_result({
        "rooms": page, "total": len(matched), "offset": offset, "has_more": has_more,
        **({"next_offset": offset + len(page)} if has_more else {}),
    })


def dispatch(connection, name, ticket, link, args, hooks):
    """Route allowlisted operations without accepting credentials or actor IDs from Grok."""
    source = ticket["room_id"]
    member = connection.execute("SELECT * FROM room_members WHERE id=?", (link["member_id"],)).fetchone()
    try:
        if name == "codiscuss_task_view":
            return bot_mcp.tool_result(task_view(connection, ticket, member, hooks))
        if name == "codiscuss_decline_requests":
            return bot_mcp.tool_result(decline_requests(connection, source, member,
                                                       {"request_ids": args["request_ids"], "outcome": "declined"}))
        if name == "codiscuss_list_rooms":
            return list_rooms_page(connection, args, hooks)
        if name == "codiscuss_room_reply":
            return read_reply(connection, ticket, member, args["receipt_id"], hooks)
        target = args.get("room_id", source)
        if not isinstance(target, str) or not 0 < len(target) <= 100:
            return bot_mcp.tool_error("invalid_room_id")
        if source != target and not hooks["visible"](connection, target):
            return bot_mcp.tool_error("room_not_available")
        if name == "codiscuss_room_view":
            own_member = dict(member) | {"scope": "room", "expires_at": None, "directories": "[]"} if source == target else None
            view = member_room_view(connection, target, own_member)
            return bot_mcp.tool_result({key: view[key] for key in ("room", "members", "me")})
        if name in READ_TOOLS:
            return transcript(connection, name, ticket, target, args, hooks, link["message_id"])
        if name == "codiscuss_room_ask":
            if read_cutoff(connection, ticket, source) < MAX_ID - 1:
                return bot_mcp.tool_error("reading_boundary")
            return ask(connection, ticket, member, args, hooks)
        return bot_mcp.tool_error("room_not_available")
    except PermissionError:
        return bot_mcp.tool_error("room_not_available")
    except FileExistsError:
        return bot_mcp.tool_error("operation_conflict")
    except LookupError:
        return bot_mcp.tool_error("not_available")
    except ValueError:
        return bot_mcp.tool_error("invalid_arguments")
