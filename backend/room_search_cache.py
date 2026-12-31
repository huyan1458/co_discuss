"""Disposable per-site search acceleration. SQL remains the authority on every read."""

from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import logging
import os
import re
import sqlite3
from sys import getsizeof
from threading import Lock
from types import MappingProxyType
from typing import NamedTuple

from . import room_search as search

DEFAULT_BYTES = 384 * 1024 * 1024
MAX_PENDING = 4096
# re.IGNORECASE documents these four additional matches for [a-z]. Translate only
# those and ASCII capitals, one code point to one. Never lower/casefold arbitrary
# Unicode. Only ASCII and uncased Han can take the case-insensitive shortcut.
ASCII_FOLD = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZİıſK", "abcdefghijklmnopqrstuvwxyziisk")
PLAIN_TERM = re.compile(r"[\x00-\x7f\u4e00-\u9fff]+")
INITIAL = """SELECT s.room_id FROM discussion_sessions s JOIN session_state t ON t.session_id=s.id
             WHERE s.status IN ('active','paused') AND t.phase='initial'"""
# Layout joins follow global IDs. During a partial move, a later change to the
# other room's member, request or execution can affect this room's anchors.
# Do not publish a single-room snapshot until the references agree again.
CROSS_ROOM_LAYOUT = """
    SELECT 1 FROM member_executions e JOIN room_members m ON m.id=e.member_id
        WHERE e.room_id=:room AND m.room_id<>:room
    UNION ALL SELECT 1 FROM member_executions e JOIN member_requests r ON r.execution_id=e.id
        WHERE e.room_id=:room AND r.room_id<>:room
    UNION ALL SELECT 1 FROM member_executions e JOIN retried_requests t ON t.execution_id=e.id
        JOIN member_requests r ON r.id=t.request_id WHERE e.room_id=:room AND r.room_id<>:room
    UNION ALL SELECT 1 FROM member_requests r JOIN messages m ON m.id=r.message_id
        LEFT JOIN member_executions e ON e.id=r.execution_id JOIN room_members a ON a.id=r.member_id
        WHERE r.room_id=:room AND (m.room_id<>:room OR e.room_id<>:room OR a.room_id<>:room)
    UNION ALL SELECT 1 FROM execution_interjections i JOIN member_executions e ON e.id=i.execution_id
        WHERE i.room_id=:room AND e.room_id<>:room
    UNION ALL SELECT 1 FROM free_host_wakes w JOIN member_executions e ON e.id=CAST(substr(w.key,13) AS INTEGER)
        WHERE w.room_id=:room AND w.key LIKE 'host_failed:%' AND e.room_id<>:room
    LIMIT 1"""


class EncodedSearch(bytes):
    """An already serialized search response, assembled for this request only."""


class Group(NamedTuple):
    key: tuple
    title: str
    latest: str
    total: int
    data: bytes

    def size(self):
        """Charge the encoded fragment and retained query metadata to the same LRU."""
        return 384 + getsizeof(self.data) + sum(map(getsizeof, self.key))


class Snapshot(NamedTuple):
    version: tuple
    fields: tuple
    size: int
    group: Group | None = None

    def matches(self, pattern, grouped, newest, terms):
        """Scan the cached fields, preserving body-before-number precedence."""
        sensitive = not pattern.patterns[0].flags & re.IGNORECASE
        number = pattern.query.removeprefix("#")
        check_id = number.lstrip("-").isdecimal()

        def hits():
            for item, folded in self.fields:
                order, body, _, field = item
                if terms:
                    text = body if sensitive else folded
                    matched = terms[0] in text and (len(terms) == 1 or all(t in text for t in terms[1:]))
                else:
                    matched = pattern.matches(1, body)
                if matched:
                    yield item
                elif check_id and field["kind"] == "message" and number == str(field["message_id"]):
                    yield order, "#" + number, True, field

        limit = search.GROUP_LIMIT if grouped else search.ROOM_LIMIT
        return search.matching_fields(hits(), pattern, limit, newest, grouped, dict)


def read_fields(db, room, message_query, budget):
    """Copy only searchable fields, leaving no open cursors for the CPU-only folding step."""
    if db.execute(CROSS_ROOM_LAYOUT, {"room": room}).fetchone():
        return None
    # message_rows materializes all message bodies before yielding even one hit.
    # Skip oversized rooms before allocating that map, including NUL-delimited tails.
    estimate = db.execute("""SELECT COALESCE(SUM(1024 + length(CAST(text AS BLOB))),0)
                             FROM messages WHERE room_id=?""", (room,)).fetchone()[0]
    if estimate > budget:
        return None
    messages = search.message_rows(db, room, None, message_query)
    roots, positions = search.timeline_positions(messages)
    names = search.member_display_names(db, room)
    scope = {"room": room, "cutoff": None, "reader": None}
    rows = []
    size = 1024 + getsizeof(room)
    for items in (search.message_hits(db, room, messages, positions, None),
                  search.execution_hits(db, scope, (messages, roots, positions))):
        for order, body, _, field in items:
            field["author"] = names.get(field["author"], field["author"])
            # Charge shared values in full and allow for both tuples, the proxy and its slot.
            size += (256 + getsizeof(order) + sum(map(getsizeof, order)) + getsizeof(field)
                     + sum(map(getsizeof, field.values())) + getsizeof(body))
            if size > budget:
                return None
            rows.append((order, body, False, MappingProxyType(field)))
    return rows, size


def build_snapshot(fields, version, budget):
    """Prepare the immutable projection outside the read transaction."""
    rows, size = fields
    for index, row in enumerate(rows):
        folded = row[1].translate(ASCII_FOLD)
        size += getsizeof(folded)
        if size > budget:
            return None
        rows[index] = (row, folded)
    return Snapshot(version, tuple(rows), size)


def encode_group(summary, result, key):
    """Serialize only one unrestricted room, in the original JSON field order."""
    total = result["total"]
    latest = result["latest_at"]
    data = b""
    if total:
        entry = {**summary, "matches": result["matches"], "total": total, "latest_at": latest}
        if "recent_matches" in result:
            entry["recent_matches"] = result["recent_matches"]
        data = json.dumps(entry, ensure_ascii=False).encode()
    return Group(key, summary["title"], latest, total, data)


class SearchCache:
    """One LRU and one coalescing background builder shared by a site's listeners."""

    def __init__(self, database, message_query, schema, budget=DEFAULT_BYTES):
        self.database = database
        self.message_query = message_query
        self.triggers = set(re.findall(r"CREATE TRIGGER IF NOT EXISTS (search_\w+)", schema))
        self.budget = 0 if os.getenv("CODISCUSS_DISABLE_SEARCH_CACHE") == "1" else budget
        self.used = 0
        self.lock = Lock()
        self.entries = OrderedDict()
        self.pending = {}
        self.worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="room-search")
        self.running = False

    def close(self):
        """Stop rebuilding and release all room content on server shutdown."""
        with self.lock:
            self.budget = 0
            self.pending.clear()
            self.entries.clear()
            self.used = 0
        self.worker.shutdown(wait=True, cancel_futures=True)

    def _remove(self, room):
        entry = self.entries.pop(room, None)
        if entry is not None:
            self.used -= entry.size

    def forget(self, room):
        """Called after a committed destruction, including during a rebuild."""
        with self.lock:
            self.pending.pop(room, None)
            self._remove(room)

    def _store(self, room, entry):
        if entry.size > self.budget:
            return
        self._remove(room)
        while self.used + entry.size > self.budget:
            self._remove(next(iter(self.entries)))
        self.entries[room] = entry
        self.used += entry.size

    def _schedule(self, missing):
        with self.lock:
            if not self.budget:
                return
            for room, version in missing:
                if len(self.pending) >= MAX_PENDING:
                    break
                current = self.entries.get(room)
                if current is None or current.version != version:
                    self.pending[room] = version
            if self.pending and not self.running:
                self.worker.submit(self._rebuild)
                self.running = True

    def _rebuild(self):
        try:
            uri = self.database.resolve().as_uri() + "?mode=ro"
            with closing(sqlite3.connect(uri, uri=True)) as db:
                db.row_factory = sqlite3.Row
                db.execute("PRAGMA temp_store=MEMORY")
                db.create_function("regexp", 2, lambda op, text: True, deterministic=True)
                while True:
                    with self.lock:
                        if not self.pending:
                            self.running = False
                            return
                        room = next(iter(self.pending))
                        version = self.pending[room]
                    try:
                        self._build_room(db, room, version)
                    except Exception:
                        logging.exception("Skipping room search cache rebuild")
                    finally:
                        db.rollback()
                        with self.lock:
                            if self.pending.get(room) == version:
                                del self.pending[room]
        except Exception:
            with self.lock:
                self.pending.clear()
                self.running = False
            logging.exception("Search cache worker unavailable")

    def _build_room(self, db, room, version):
        # Finish the read transaction before the CPU work. Destruction must be
        # able to truncate the WAL even if this thread is still folding text.
        db.execute("BEGIN")
        if self._version(db, room) != version:
            return
        fields = read_fields(db, room, self.message_query, self.budget)
        db.rollback()
        entry = build_snapshot(fields, version, self.budget) if fields else None
        if entry and self._version(db, room) == version:
            with self.lock:
                if self.pending.get(room) == version:
                    self._store(room, entry)

    @staticmethod
    def _version(db, room):
        row = db.execute("SELECT schema_version,version FROM pragma_schema_version,room_search_versions WHERE room_id=?",
                         (room,)).fetchone()
        if row:
            return tuple(row)

    def _versions(self, db, grouped, room):
        # Fail closed for an old/partially installed schema. Include the schema
        # cookie in cache keys so a dropped and recreated trigger can't revive old rows.
        present = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'search_*'")}
        if not self.triggers or not self.triggers.issubset(present):
            return {}
        schema = db.execute("PRAGMA schema_version").fetchone()[0]
        sql = "SELECT room_id,version FROM room_search_versions"
        rows = db.execute(sql) if grouped else db.execute(sql + " WHERE room_id=?", (room,))
        versions = {rid: (schema, value) for rid, value in rows if isinstance(value, bytes) and len(value) == 16}
        if grouped:
            with self.lock:
                for stale in self.entries.keys() - versions.keys():
                    self._remove(stale)
        for row in db.execute(INITIAL):
            versions.pop(row[0], None)
        return versions

    def lookup(self, db, scopes, params, grouped):
        """Use the request's authorized scopes and SQLite read snapshot. None asks for ordinary SQL."""
        if not self.budget or not scopes or not db.in_transaction or params.get("regex") == "1":
            return None
        pattern = search.SearchPattern(params)
        if not pattern.query or not pattern.patterns:
            return None
        versions = self._versions(db, grouped, scopes[0][1]["room"])
        if not versions:
            return None
        db.create_function("regexp", 2, pattern.matches, deterministic=True)
        newest = grouped and params.get("order") == "recent"
        options = (pattern.query, params.get("case") == "1", pattern.word, newest)
        terms = list(dict.fromkeys(pattern.query.split())) if not pattern.word else []
        if params.get("case") != "1":
            # ASCII plus uncased Han ideographs only. Every other alphabet uses re directly.
            terms = [t.translate(ASCII_FOLD) for t in terms] if all(map(PLAIN_TERM.fullmatch, terms)) else []
        groups, missing = [], []
        for summary, scope in scopes:
            room = scope["room"]
            version = versions.get(room) if scope["cutoff"] is None else None
            entry = None
            if version:
                with self.lock:
                    entry = self.entries.get(room)
                    if entry and entry.version != version:
                        self._remove(room)
                        entry = None
                    if entry:
                        self.entries.move_to_end(room)
                    else:
                        missing.append((room, version))
            key = (*options, summary.get("title"), summary.get("archived"))
            if grouped and entry and entry.group and entry.group.key == key:
                group = entry.group
            else:
                if entry:
                    result = entry.matches(pattern, grouped, newest, terms)
                else:
                    limit = search.GROUP_LIMIT if grouped else search.ROOM_LIMIT
                    result = search.search_transcript(db, scope, pattern, self.message_query, limit, newest, grouped)
                if not grouped:
                    self._schedule(missing)
                    return result
                group = encode_group(summary, result, key)
                if entry:
                    size = entry.size + group.size() - (entry.group.size() if entry.group else 0)
                    with self.lock:
                        if size <= self.budget and self.entries.get(room) is entry:
                            self._store(room, entry._replace(group=group, size=size))
            if group.total:
                groups.append(group)
        self._schedule(missing)
        if newest:
            groups.sort(key=lambda g: g.latest, reverse=True)
        else:
            groups.sort(key=lambda g: (not pattern.matches(1, g.title or ""), -g.total))
        total = sum(g.total for g in groups)
        truncated = any(g.total > search.GROUP_LIMIT for g in groups)
        return EncodedSearch(b'{"rooms": [' + b', '.join(g.data for g in groups)
                             + b'], "total": ' + str(total).encode()
                             + b', "truncated": ' + (b'true}' if truncated else b'false}'))
