"""Let an external Bot manage the platform schedules of its own window.

The schedules live in the runner's private `notify/moss-bots.json`, beside the Bot's other settings, and the runner
fires them (runner/moss_bots.mjs). Both sides take the same SQLite lock file before rewriting it. Reading is open to
any live ticket. Changes are allowed only while the Bot answers a message the owner sent in the window, so text
from web pages, other rooms or an earlier schedule cannot make a schedule spawn more schedules.
"""

import json
import os
import re
import secrets
import sqlite3
import subprocess
import time
from pathlib import Path
from tempfile import NamedTemporaryFile

MAX_SCHEDULES = 32
MAX_BOT_SCHEDULES = 8
MAX_TITLE = 80
MAX_PROMPT = 32000
SCHEDULE_PREFIX = "moss-bot-schedule-"
# A hand-off target that is not a room id: the owner's current main MOSS (steward) window.
STEWARD_TARGET = "steward"
# Messages the platform posts as the owner: schedule runs and the window card of a Bot's own cross-room question.
MACHINE_PREFIXES = (SCHEDULE_PREFIX, "bot-ask-")
TIME = re.compile(r"(?:[01]\d|2[0-3]):[0-5]\d")
IDENTIFIER = re.compile(r"[A-Za-z0-9_-]{1,64}")
WRITE_TOOLS = ("codiscuss_schedule_add", "codiscuss_schedule_update", "codiscuss_schedule_remove")
TOOLS = ("codiscuss_schedule_list", *WRITE_TOOLS)
PUBLIC_FIELDS = ("id", "title", "prompt", "enabled", "schedule", "created_by", "source_message_id",
                 "last_run_at", "last_status")

_FIELDS = {
    "title": {"type": "string", "maxLength": MAX_TITLE},
    "prompt": {"type": "string", "maxLength": MAX_PROMPT},
    "at": {"type": "string", "pattern": "^(?:[01]\\d|2[0-3]):[0-5]\\d$", "description": "HH:MM in the timezone returned by codiscuss_schedule_list."},
    "weekdays": {"type": "array", "maxItems": 7, "uniqueItems": True,
                 "items": {"type": "integer", "minimum": 0, "maximum": 6},
                 "description": "0 is Sunday. Omit or leave empty for every day."},
    "enabled": {"type": "boolean"},
}
SCHEDULE_ID = {"schedule_id": {"type": "string", "maxLength": 64}}
TOOL_ARGUMENTS = {
    "codiscuss_schedule_list": (("ticket",), {},
        "List this Bot window's platform schedules, who created each one and the last run. can_change tells whether this task may change them."),
    "codiscuss_schedule_add": (("ticket", "prompt", "at"), {key: _FIELDS[key] for key in ("title", "prompt", "at", "weekdays", "enabled")},
        "Create a platform schedule that sends prompt to this window at the configured platform time. Only when the owner asked for it in this task. Retries with the same values return the same schedule."),
    "codiscuss_schedule_update": (("ticket", "schedule_id"), SCHEDULE_ID | _FIELDS,
        "Change a schedule you created, or pause one the owner created by passing enabled=false. Only when the owner asked for it in this task."),
    "codiscuss_schedule_remove": (("ticket", "schedule_id"), SCHEDULE_ID,
        "Delete a schedule you created. Owner-created schedules can only be paused. Only when the owner asked for it in this task."),
}


def utf16_length(text):
    """Measure as the runner does, so a saved value always passes its own validation."""
    return len(text.encode("utf-16-le")) // 2


def owner_request(connection, ticket):
    """True only for a task the owner sent in the window, not a schedule, relay reply or Bot-created request."""
    row = connection.execute("""SELECT r.purpose,r.created_by,m.author,m.submission_id FROM member_requests r
        JOIN messages m ON m.id=r.message_id WHERE r.id=? AND r.room_id=?""",
        (ticket["request_id"], ticket["room_id"])).fetchone()
    return bool(row and row["purpose"] == "ask" and row["created_by"] == "user" and row["author"] == "用户"
                and not (row["submission_id"] or "").startswith(MACHINE_PREFIXES))


def settings_path(home):
    return Path(home) / "notify" / "moss-bots.json"


def _read(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return {}
    if not isinstance(data, dict):
        raise ValueError("invalid_bot_settings")
    return data


def _write(path, data):
    """Replace the file atomically; Windows may briefly refuse while the runner reads it."""
    with NamedTemporaryFile("w", encoding="utf-8", newline="\n", dir=path.parent, prefix=path.name + ".",
                            suffix=".tmp", delete=False) as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        temporary = Path(handle.name)
    try:
        os.chmod(temporary, 0o600)
    except OSError:
        pass
    for attempt in range(20):
        try:
            os.replace(temporary, path)
            return
        except PermissionError:
            if attempt == 19:
                temporary.unlink(missing_ok=True)
                raise
            time.sleep(0.05)


def change_bot(home, bot_id, change):
    """Run change(entry) under the runner's lock and save the entry it returns; None leaves the file untouched."""
    path = settings_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    lock = sqlite3.connect(path.parent / "moss-bots-lock.sqlite3", timeout=4, isolation_level=None)
    try:
        lock.execute("BEGIN IMMEDIATE")
        data = _read(path)
        bots = data["bots"] if isinstance(data.get("bots"), dict) else data
        entry = bots.get(bot_id)
        updated, result = change(entry if isinstance(entry, dict) else None)
        if updated is not None:
            bots[bot_id] = updated
            _write(path, data)
        lock.execute("COMMIT")
        return result
    finally:
        lock.close()


def public(item):
    return {key: item[key] for key in PUBLIC_FIELDS if key in item} | {"created_by": item.get("created_by", "user")}


def handoff_of(home, bot_id, schedule_id):
    """The owner's hand-off target of one schedule, `{room_id, instruction}`, or None. The Bot's tools never see or set it."""
    data = _read(settings_path(home))
    bots = data["bots"] if isinstance(data.get("bots"), dict) else data
    entry = bots.get(bot_id)
    for item in (entry.get("schedules") or []) if isinstance(entry, dict) else ():
        if isinstance(item, dict) and item.get("id") == schedule_id:
            handoff = item.get("handoff")
            if isinstance(handoff, dict) and isinstance(handoff.get("room_id"), str):
                return {"room_id": handoff["room_id"], "instruction": str(handoff.get("instruction") or ""),
                        "title": item.get("title") or str(item.get("prompt", ""))[:40]}
            return None
    return None


def mark_handoff(home, bot_id, schedule_id, error):
    """Show a failed hand-off as the schedule's last status, with the reason; a delivered one leaves the status alone."""
    def change(entry):
        schedules = [item for item in (entry or {}).get("schedules") or [] if isinstance(item, dict)]
        if not error or not any(item.get("id") == schedule_id for item in schedules):
            return None, None
        return {**entry, "schedules": [{**item, "last_status": "failed", "last_error": error[:500]} if item.get("id") == schedule_id
                                       else item for item in schedules]}, None
    change_bot(home, bot_id, change)


def _values(args, current=None):
    """Validate the editable fields with the runner's rules; return the merged entry or an error code."""
    item = dict(current or {})
    for key in ("title", "prompt"):
        if key in args:
            if not isinstance(args[key], str):
                return "invalid_schedule"
            item[key] = args[key].strip()
    if not item.get("prompt") or utf16_length(item["prompt"]) > MAX_PROMPT or utf16_length(item.get("title", "")) > MAX_TITLE:
        return "invalid_schedule"
    item.setdefault("title", "")
    if "enabled" in args:
        if type(args["enabled"]) is not bool:
            return "invalid_schedule"
        item["enabled"] = args["enabled"]
    item.setdefault("enabled", True)
    schedule = dict(item.get("schedule") or {})
    if "at" in args:
        if not isinstance(args["at"], str) or not TIME.fullmatch(args["at"]):
            return "invalid_schedule_time"
        schedule["at"] = args["at"]
    if "weekdays" in args:
        days = args["weekdays"]
        if (not isinstance(days, list) or len(days) > 7
                or any(type(day) is not int or not 0 <= day <= 6 for day in days)):
            return "invalid_schedule_weekdays"
        schedule.pop("weekdays", None)
        if days and len(set(days)) < 7:
            schedule["weekdays"] = sorted(set(days))
    if not TIME.fullmatch(schedule.get("at", "")):
        return "invalid_schedule_time"
    item["schedule"] = schedule
    return item


def schedule_clock(home):
    path = Path(home) / "launch-settings.json"
    zone = _read(path).get("schedule_timezone")
    script = Path(__file__).resolve().parents[1] / "runner" / "schedule_timezone.mjs"
    result = subprocess.run(["node", str(script), zone if isinstance(zone, str) else ""],
                            capture_output=True, check=True, timeout=5, encoding="utf-8")
    return json.loads(result.stdout)


def dispatch(connection, home, bot_id, name, ticket, args, link):
    """Serve one schedule tool for a ticket the caller has already verified as live."""
    from .bot_mcp import tool_error, tool_result

    allowed = owner_request(connection, ticket)
    if name in WRITE_TOOLS and not allowed:
        return tool_error("schedule_change_needs_owner_request")
    if "schedule_id" in args and (not isinstance(args["schedule_id"], str) or not IDENTIFIER.fullmatch(args["schedule_id"])):
        return tool_error("schedule_not_found")

    def change(entry):
        if not entry or not entry.get("enabled") or entry.get("room_id") != ticket["room_id"]:
            return None, tool_error("bot_room_unavailable")
        schedules = [item for item in entry.get("schedules") or [] if isinstance(item, dict)]
        if name == "codiscuss_schedule_list":
            return None, tool_result({**clock, "schedules": [public(item) for item in schedules], "can_change": allowed,
                                      "limits": {"total": MAX_SCHEDULES, "created_by_bot": MAX_BOT_SCHEDULES}})
        if name == "codiscuss_schedule_add":
            item = _values({"enabled": True, **args})
            if isinstance(item, str):
                return None, tool_error(item)
            for existing in schedules:
                if (existing.get("created_by") == "bot" and existing.get("source_message_id") == link["message_id"]
                        and all(existing.get(key) == item[key] for key in ("title", "prompt", "enabled", "schedule"))):
                    return None, tool_result({**clock, "ok": True, "duplicate": True, "schedule": public(existing)})
            if (len(schedules) >= MAX_SCHEDULES
                    or sum(entry.get("created_by") == "bot" for entry in schedules) >= MAX_BOT_SCHEDULES):
                return None, tool_error("too_many_schedules")
            item = {"id": secrets.token_hex(12), **{key: item[key] for key in ("title", "prompt", "enabled", "schedule")},
                    "created_by": "bot", "source_message_id": link["message_id"]}
            return {**entry, "schedules": [*schedules, item]}, tool_result({**clock, "ok": True, "schedule": public(item)})
        index = next((number for number, item in enumerate(schedules) if item.get("id") == args["schedule_id"]), None)
        if index is None:
            return None, tool_error("schedule_not_found")
        current = schedules[index]
        # A schedule the owner attached a hand-off to is the owner's from then on: the Bot can only pause it.
        mine = current.get("created_by") == "bot" and not current.get("handoff")
        if name == "codiscuss_schedule_remove":
            if not mine:
                return None, tool_error("owner_schedule_can_only_be_paused")
            rest = schedules[:index] + schedules[index + 1:]
            return {**entry, "schedules": rest}, tool_result({"ok": True, "removed": current["id"]})
        if not mine and (set(args) - {"ticket", "schedule_id", "enabled"} or args.get("enabled") is not False):
            return None, tool_error("owner_schedule_can_only_be_paused")
        item = _values(args, current)
        if isinstance(item, str):
            return None, tool_error(item)
        schedules[index] = item
        return {**entry, "schedules": schedules}, tool_result({**clock, "ok": True, "schedule": public(item)})

    try:
        clock = {} if name == "codiscuss_schedule_remove" else schedule_clock(home)
        return change_bot(home, bot_id, change)
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError):
        return tool_error("schedule_store_unavailable")
