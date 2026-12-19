"""Quota and dispatch for temporary service rooms, stored with the guest messages."""

import math
import os
from datetime import datetime, timezone

from .texts import Text

DAY_MS = 86_400_000
MINUTE_MS = 60_000
HISTORY_MS = 30 * DAY_MS
AUTO_ARCHIVE_DAYS = 1


def binding(connection, room_id):
    """Return a service room's binding, independent of the guest's visit state."""
    return connection.execute("SELECT * FROM service_guest_rooms WHERE room_id=?", (room_id,)).fetchone()


# A guest message is free when it has requests and none of them is charged. A request cancelled because its run reached
# the room's per-execution limit is charged like a finished one (B2 §0.3, Fable #31126): otherwise a task made never to
# finish would cost nothing however often it ran.
FREE_MESSAGE = """EXISTS(SELECT 1 FROM member_requests q WHERE q.message_id=s.message_id)
    AND NOT EXISTS(SELECT 1 FROM member_requests q WHERE q.message_id=s.message_id AND (q.status NOT IN ('failed','cancelled')
      OR q.status='cancelled' AND EXISTS(SELECT 1 FROM member_executions e WHERE e.id=q.execution_id
        AND e.finished_at>=e.created_at+r.timeout_minutes*60)))"""


def used_messages(connection, code_id):
    """Count the guest messages this code paid for: one whose every request failed or was cancelled is not charged."""
    return connection.execute(f"""SELECT COUNT(*) FROM guest_message_sources s JOIN service_guest_rooms r ON r.guest_id=s.guest_id
        WHERE r.code_id=? AND NOT ({FREE_MESSAGE})""", (code_id,)).fetchone()[0]


SERVICE_EXHAUSTED_MESSAGE = """EXISTS(SELECT 1 FROM room_events ev WHERE ev.room_id=r.room_id
    AND ev.kind='service.failover' AND json_extract(ev.data,'$.exhausted')=1
    AND EXISTS(SELECT 1 FROM member_requests q, json_each(ev.data,'$.request_ids') rid
        WHERE q.message_id=s.message_id AND q.id=rid.value))"""


def free_messages(connection, code_id, since):
    """Count this code's uncharged guest messages sent since `since` (Unix ms), which count toward its daily limit."""
    return connection.execute(f"""SELECT COUNT(*) FROM guest_message_sources s JOIN service_guest_rooms r ON r.guest_id=s.guest_id
        JOIN messages m ON m.id=s.message_id WHERE r.code_id=? AND (julianday(m.created_at)-2440587.5)*86400000>=?
        AND {FREE_MESSAGE} AND NOT ({SERVICE_EXHAUSTED_MESSAGE})""", (code_id, since)).fetchone()[0]


def queued_ms(code, now):
    """Time this code's rooms spent waiting for a working slot, which a time of use does not count."""
    return (code["queued_ms"] or 0) + (now - code["queued_since"] if code["queued_since"] is not None else 0)


def quota_view(connection, code, now):
    """Return the quota shared by rooms using this code."""
    started = code["started_at"]
    duration = code["minutes"] * MINUTE_MS if code["minutes"] else None
    ends = started + duration + queued_ms(code, now) if started is not None and duration else None
    if duration is not None:
        remaining = math.ceil(max(0, ends - now if ends is not None else duration) / 1000)
    else:
        remaining = max(0, code["credits"] - used_messages(connection, code["code_id"]))
    reason = None
    # A count code expires on its validity date even after it started; a time code's start replaces that date.
    if ((started is None or duration is None) and now >= code["activates_by"]) or (ends is not None and now >= ends):
        reason = "code_expired"
    elif not remaining:
        reason = "code_exhausted"
    return {"mode": "time" if duration else "count", "state": "read_only" if reason else "active",
            "remaining": 0 if reason else remaining, "started_at": started, "ends_at": ends,
            # When the code stops working: its end once a time code started, otherwise the date it must be used by.
            "expires_at": ends if ends is not None else code["activates_by"], "server_time": now,
            **({"reason": reason} if reason else {})}


def uploaded_bytes(connection, code_id, since):
    """Bytes the guests of this code's rooms uploaded since `since` (a database timestamp), sent or not."""
    return connection.execute("""SELECT COALESCE(SUM(a.size),0) FROM attachments a
        JOIN service_guest_rooms r ON a.room_id=r.room_id
        JOIN room_guest_visits v ON v.guest_id=r.guest_id AND a.actor=v.label
        WHERE r.code_id=? AND a.created_at>=?""", (code_id, since)).fetchone()[0]


def code_for_room(connection, room_id):
    """Find the limits of the code this room was created with."""
    return connection.execute("""SELECT c.* FROM service_guest_codes c JOIN service_guest_rooms r
        USING(code_id) WHERE r.room_id=?""", (room_id,)).fetchone()


def record_message(connection, room_id, now):
    """Use one message or start the clock in the guest message's transaction."""
    from .external_members import guest_error

    code = code_for_room(connection, room_id)
    quota = quota_view(connection, code, now)
    if quota["state"] != "active":
        raise guest_error(code=quota["reason"], quota=quota)
    connection.execute("""UPDATE service_guest_codes SET last_used_at=?,
        started_at=COALESCE(started_at,?) WHERE code_id=?""", (now, now, code["code_id"]))
    expires = (code["started_at"] or now) + code["minutes"] * MINUTE_MS if code["minutes"] else now
    if code["minutes"] or quota["remaining"] <= 1:
        connection.execute("""UPDATE room_guest_visits SET expires_at=? WHERE ended_at IS NULL
            AND guest_id IN (SELECT guest_id FROM service_guest_rooms WHERE code_id=?)""",
                           (expires + HISTORY_MS, code["code_id"]))
    connection.execute("""UPDATE room_directory SET archived=0,archive_after_days=?,archive_set_at=''
        WHERE room_id=? AND archived=1""", (AUTO_ARCHIVE_DAYS, room_id))


def concurrency():
    """Use one working room unless the local service configures a larger limit."""
    value = os.environ.get("CODISCUSS_SERVICE_ROOM_CONCURRENCY", "1")
    return max(1, int(value)) if value.isascii() and value.isdecimal() and len(value) <= 4 else 1


def available_rooms(connection):
    """Keep working rooms first and allocate spare slots in guest request order."""
    return {row["room_id"] for row in connection.execute("""WITH active AS (
        SELECT DISTINCT e.room_id FROM member_executions e JOIN service_guest_rooms r USING(room_id)
        WHERE e.status IN ('dispatched','started')
    ), pending AS (
        SELECT q.room_id,MIN(q.id) AS request_id FROM member_requests q JOIN service_guest_rooms r USING(room_id)
        JOIN room_members m ON m.id=q.member_id JOIN room_directory d ON d.room_id=q.room_id
        WHERE q.status='pending' AND m.status='active' AND m.access='runner' AND d.archived=0 GROUP BY q.room_id
    ) SELECT r.room_id FROM service_guest_rooms r LEFT JOIN active a USING(room_id) LEFT JOIN pending p USING(room_id)
        WHERE a.room_id IS NOT NULL OR p.room_id IS NOT NULL
        ORDER BY a.room_id IS NULL, r.occupied_at IS NULL, r.occupied_at, p.request_id, r.room_id LIMIT ?""",
                                                      (concurrency(),))}


def sync_queue(connection, code_id, now):
    """Open or close the code's waiting interval: it waits while its rooms have work and none of them has a working slot."""
    code = connection.execute("SELECT * FROM service_guest_codes WHERE code_id=?", (code_id,)).fetchone()
    if code is None:
        return
    slots = available_rooms(connection)
    rooms = [row["room_id"] for row in connection.execute("""SELECT r.room_id FROM service_guest_rooms r
        JOIN room_directory d USING(room_id) WHERE r.code_id=? AND d.archived=0 AND EXISTS(SELECT 1 FROM member_requests q
        JOIN room_members m ON m.id=q.member_id WHERE q.room_id=r.room_id AND q.status='pending' AND m.status='active'
        AND m.access='runner')""", (code_id,))]
    served = any(row["room_id"] in slots for row in connection.execute(
        "SELECT room_id FROM service_guest_rooms WHERE code_id=?", (code_id,)))
    waiting = bool(rooms) and not served
    if waiting and code["queued_since"] is None and code["started_at"] is not None:
        connection.execute("UPDATE service_guest_codes SET queued_since=? WHERE code_id=?", (now, code_id))
    elif not waiting and code["queued_since"] is not None:
        connection.execute("UPDATE service_guest_codes SET queued_ms=queued_ms+?,queued_since=NULL WHERE code_id=?",
                           (max(0, now - code["queued_since"]), code_id))


def active_count(connection):
    """Count working and queued service rooms for the owner sidebar."""
    return connection.execute("""SELECT COUNT(*) FROM service_guest_rooms r JOIN room_directory d USING(room_id)
        WHERE d.archived=0 AND (EXISTS(SELECT 1 FROM member_executions e WHERE e.room_id=r.room_id
            AND e.status IN ('dispatched','started')) OR EXISTS(SELECT 1 FROM member_requests q
            JOIN room_members m ON m.id=q.member_id WHERE q.room_id=r.room_id AND q.status='pending'
            AND m.status='active' AND m.access='runner'))""").fetchone()[0]


def check_dispatch(connection, room_id, now):
    """Recheck a runner's slot under the same writer lock as the reservation."""
    from .external_members import classified

    if binding(connection, room_id) is None:
        return
    if room_id not in available_rooms(connection):
        raise classified(FileExistsError, Text("服务房间正在排队"), "service_room_queued")
    connection.execute("UPDATE service_guest_rooms SET occupied_at=COALESCE(occupied_at,?) WHERE room_id=?", (now, room_id))
    sync_queue(connection, binding(connection, room_id)["code_id"], now)


def refresh_slot(connection, room_id, now):
    """Clear a room's old slot priority before an idle room accepts more work."""
    if not connection.execute("""SELECT 1 FROM member_executions WHERE room_id=?
        AND status IN ('dispatched','started') AND lease_until>? UNION ALL
        SELECT 1 FROM member_requests WHERE room_id=? AND status='pending' LIMIT 1""",
                              (room_id, now // 1000, room_id)).fetchone():
        connection.execute("UPDATE service_guest_rooms SET occupied_at=NULL WHERE room_id=?", (room_id,))


def room_view(connection, room_id, now):
    """Project room metadata with no owner settings or execution details."""
    row = connection.execute("""SELECT r.id,r.title,r.created_at,d.archived,
        (SELECT MAX(m.created_at) FROM messages m WHERE m.room_id=r.id) AS last_message,
        EXISTS(SELECT 1 FROM member_executions e WHERE e.room_id=r.id AND e.status IN ('dispatched','started')
          AND e.lease_until>?) AS running,
        EXISTS(SELECT 1 FROM member_requests q JOIN room_members m ON m.id=q.member_id
          WHERE q.room_id=r.id AND q.status='pending' AND m.status='active' AND m.access='runner') AS queued
        FROM rooms r JOIN room_directory d ON d.room_id=r.id WHERE r.id=?""", (now // 1000, room_id)).fetchone()
    created = timestamp_ms(row["created_at"])
    last = timestamp_ms(row["last_message"]) if row["last_message"] else created
    return {"id": room_id, "title": row["title"], "created_at": created, "last_activity_at": last,
            "archived": bool(row["archived"]), "state": "running" if row["running"] else
            "queued" if row["queued"] and not row["archived"] else "idle"}


def timestamp_ms(value):
    """Convert a room's stored UTC timestamp to an integer."""
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return int((moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)).timestamp() * 1000)


def overdue(connection, room_id, now):
    """Return the running service executions beyond their individual deadline."""
    return connection.execute("""SELECT e.id FROM service_guest_rooms r JOIN member_executions e USING(room_id)
        WHERE r.room_id=? AND e.status IN ('dispatched','started') AND e.created_at+r.timeout_minutes*60<=?""",
                              (room_id, now)).fetchall()
