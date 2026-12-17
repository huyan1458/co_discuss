"""Tool approval requests bound to one room execution."""

import json

from .chat_approvals import (MAX_COMMAND_LENGTH, MAX_ID_LENGTH, MAX_TOOL_LENGTH, RESOLVED,
                             invalidate_approvals, now_ms)
from .runtime import begin_write, require_owner
from .texts import Text


def _conflict():
    raise FileExistsError(Text("审批已过期、已处理或不属于当前执行"))


def _register(connection, key, payload, row, now):
    tool, text, deadline = (payload.get(field) for field in ("tool_name", "input_text", "expires_at"))
    if row:
        if (tool, text, deadline) != (row["tool_name"], row["input_text"], row["expires_at"]):
            _conflict()
        return False
    if (not isinstance(tool, str) or not 0 < len(tool) <= MAX_TOOL_LENGTH
            or not isinstance(text, str) or len(text) > MAX_COMMAND_LENGTH
            or type(deadline) is not int or deadline >= 2**53):
        raise ValueError(Text("审批请求无效或已过期"))
    if deadline <= now:
        _conflict()
    connection.execute("""INSERT INTO execution_approvals
        (execution_id,request_id,tool_name,input_text,expires_at,created_at) VALUES (?,?,?,?,?,?)""",
                       (*key, tool, text, deadline, now))
    return True


def _decide(connection, key, payload, row, now):
    decision = payload.get("decision")
    if decision not in ("allow", "deny") or set(payload) - {"action", "request_id", "decision"}:
        raise ValueError(Text("审批决定只能提交放行或拒绝"))
    if not row or row["expires_at"] <= now or row["status"] in ("expired", "closed"):
        _conflict()
    if row["decision"] == decision:
        return False
    if row["status"] != "pending":
        _conflict()
    connection.execute("""UPDATE execution_approvals SET decision=?,status='queued'
        WHERE execution_id=? AND request_id=?""", (decision, *key))
    return True


def _resolve(connection, key, payload, row, now):
    status = payload.get("status")
    if status not in RESOLVED:
        raise ValueError(Text("审批结果无效"))
    if not row:
        _conflict()
    if status == row["status"]:
        return False
    if row["status"] in RESOLVED:
        _conflict()
    if status in ("allowed", "denied"):
        if row["expires_at"] <= now or row["decision"] != ("allow" if status == "allowed" else "deny"):
            _conflict()
    connection.execute("UPDATE execution_approvals SET status=? WHERE execution_id=? AND request_id=?", (status, *key))
    return True


def execution_approval(connection, room_id, execution_id, token, payload):
    """Serialize requests, owner decisions and runner acknowledgements against execution termination."""
    require_owner(connection, room_id, token)
    begin_write(connection)
    execution = connection.execute("SELECT status FROM member_executions WHERE room_id=? AND id=?",
                                   (room_id, execution_id)).fetchone()
    if not execution:
        raise LookupError(Text("执行不存在"))
    if execution["status"] not in ("dispatched", "started"):
        _conflict()
    request_id = payload.get("request_id")
    if not isinstance(request_id, str) or not 0 < len(request_id) <= MAX_ID_LENGTH:
        raise ValueError(Text("审批请求编号无效"))
    key = (execution_id, request_id)
    row = connection.execute("SELECT * FROM execution_approvals WHERE execution_id=? AND request_id=?", key).fetchone()
    now = now_ms()
    action = payload.get("action", "decide")
    if action == "request":
        changed = _register(connection, key, payload, row, now)
    elif action == "decide":
        changed = _decide(connection, key, payload, row, now)
    elif action == "resolve":
        changed = _resolve(connection, key, payload, row, now)
    else:
        raise ValueError(Text("审批请求无效或已过期"))
    if changed:
        if action != "resolve":
            data = {"execution_id": execution_id, "request_id": request_id}
            if action == "decide":
                data["decision"] = payload["decision"]
            kind = "execution.approval_requested" if action == "request" else "execution.approval_decided"
            connection.execute("INSERT INTO room_events(room_id,at,kind,data) VALUES (?,?,?,?)",
                               (room_id, now, kind, json.dumps(data)))
        invalidate_approvals(connection, room_id)
    return {"request_id": request_id}


def expire_approvals(connection, room_id):
    """Record timeouts even when the runner missed the acknowledgement."""
    changed = connection.execute("""UPDATE execution_approvals SET status='expired'
        WHERE execution_id IN (SELECT id FROM member_executions WHERE room_id=? AND status IN ('dispatched','started'))
        AND status IN ('pending','queued') AND expires_at<=?""", (room_id, now_ms())).rowcount
    if changed:
        invalidate_approvals(connection, room_id)


def execution_decisions(connection, room_id):
    """Return only unexpired decisions awaiting delivery by the runner."""
    return [dict(row) for row in connection.execute("""SELECT a.execution_id,a.request_id,a.decision,a.expires_at
        FROM execution_approvals a JOIN member_executions e ON e.id=a.execution_id
        WHERE e.room_id=? AND e.status IN ('dispatched','started') AND a.status='queued' AND a.expires_at>?
        ORDER BY a.rowid""", (room_id, now_ms()))]


def attach_approvals(connection, executions, owner=False):
    """Batch approval cards for a reader, keeping tool arguments out of public room data."""
    grouped = {}
    for execution in executions:
        if execution:
            grouped.setdefault(execution["id"], []).append(execution)
            execution.update(waiting_approval=False, approvals=[])
    if not grouped:
        return
    now = now_ms()
    for row in connection.execute("""SELECT * FROM execution_approvals
            WHERE execution_id IN (SELECT value FROM json_each(?)) ORDER BY rowid""", (json.dumps(list(grouped)),)):
        card = dict(row)
        identifier = card.pop("execution_id")
        if card["status"] in ("pending", "queued") and card["expires_at"] <= now:
            card["status"] = "expired"
        for execution in grouped[identifier]:
            if card["status"] == "pending":
                execution["waiting_approval"] = True
            if owner:
                execution["approvals"].append(card)
