"""End-to-end owner analytics against an isolated collaborative room."""
import json
import uuid
from contextlib import closing
from datetime import datetime, timezone
from time import time
from unittest.mock import patch

from backend.analytics import peak_concurrent, period, union_seconds
from backend.analytics_issues import concurrency_series, scheduler_failure_issue
from backend.server import connect_db, destroy_expired_rooms, init_database
from backend.texts import Text, save_text
from tests.test_free_room import FreeRoomTests, HostRoomTests


class AnalyticsTests(HostRoomTests):
    def host_reply(self, **extra):
        """Answer the host's pending work and return the message ID."""
        execution = self.reserve_for("Claude")[1]["id"]
        status, result = self.answer(execution, **extra)
        self.assertEqual(status, 201, result)
        return result["message"]["id"]

    def report(self, query=""):
        self.server.local_site = True
        try:
            status, result = self.request("/api/analytics?tz=UTC" + query)
            self.assertEqual(status, 200, result)
            return result
        finally:
            self.server.local_site = False

    def test_scope_and_group(self):
        ids = ["Claude", "Codex", "Antigravity"]
        first = FreeRoomTests.say(self, "大家回应", to=ids, order="auto")[1]["message"]["id"]
        path = f"{self.path}/recommendations/{first}"
        revision = self.request(path, token=self.owner)[1]["revision"]
        self.assertEqual(self.request(path, {"action": "all", "revision": revision}, self.owner)[0], 200)
        self.work("Codex")
        report = self.report()
        self.assertEqual((report["overview"]["initiated"], report["overview"]["answered"]), (1, 1))
        self.assertEqual(report["overview"]["ended"], 0)
        self.assertEqual(self.request("/api/analytics")[0], 403)
        self.server.local_site = True
        self.assertEqual(self.request("/api/analytics", token=self.tokens["Codex"])[0], 403)

    def test_room_performance_weights_and_outcomes(self):
        self.say("请汇报")
        self.host_reply()
        with closing(connect_db(self.database)) as db, db:
            room = self.room["id"]
            run, member = db.execute("SELECT id,member_id FROM member_executions WHERE room_id=?", (room,)).fetchone()
            db.execute("UPDATE member_executions SET model='A' WHERE id=?", (run,))
            db.execute("INSERT INTO execution_usage(execution_id,room_id,member_id,input,cache_read,cache_write,output) VALUES (?,?,?,?,?,?,?)", (run, room, member, 10, 10, 4, 2))
            db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,result,created_at,finished_at,model)
                SELECT room_id,member_id,'interruption','cancelled','用户打断',created_at,created_at+5,'B'
                FROM member_executions WHERE id=?""", (run,))
            stopped = db.execute("SELECT id FROM member_executions WHERE client_id='interruption'").fetchone()[0]
            db.execute("INSERT INTO execution_usage(execution_id,room_id,member_id,input,cache_read,cache_write,output) VALUES (?,?,?,?,?,?,?)", (stopped, room, member, 26, 0, 0, 0))
            db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model)
                SELECT room_id,member_id,'no-usage','completed',created_at,created_at+2,'A'
                FROM member_executions WHERE id=?""", (run,))
            db.execute("""INSERT INTO member_requests(room_id,member_id,message_id,status,created_at)
                SELECT r.room_id,m.id,r.message_id,'cancelled',r.created_at FROM member_requests r
                JOIN room_members m ON m.room_id=r.room_id AND m.id<>r.member_id
                WHERE r.execution_id=? LIMIT 1""", (run,))
            db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model)
                SELECT room_id,member_id,'system-cancel','cancelled',created_at,created_at+1,'C'
                FROM member_executions WHERE id=?""", (run,))
            cancelled = db.execute("SELECT id FROM member_executions WHERE client_id='system-cancel'").fetchone()[0]
            db.execute("INSERT INTO execution_usage(execution_id,room_id,member_id,input,cache_read,cache_write,output) VALUES (?,?,?,?,?,?,?)", (cancelled, room, member, 52, 0, 0, 0))
        row, = self.report("&compact=1")["room_performance"]
        self.assertEqual((row["tokens"], row["coverage"], row["intervention"]), (104, .75, .25))
        self.assertEqual((row["first_rate"], row["waste_rate"], row["host"]["token_share"]), (1, .75, 1))
        models = {item["model"]: item for item in row["models"]}
        self.assertEqual(set(models), {"A", "B", "C"})
        self.assertEqual((models["B"]["token_share"], models["B"]["waste_skew"]), (.25, 4 / 3))
        self.assertEqual(models["C"]["waste_skew"], 4 / 3)

    def test_compact_report_keeps_full_report_cache_separate(self):
        """Compact reports omit member-only fields without changing the other fields."""
        self.say("请汇报")
        self.work("Claude")
        compact = self.report("&compact=1")
        full = self.report()
        self.assertTrue(full["members"])
        self.assertEqual(compact, {**full, "members": [], "insights": []})
        self.assertEqual(self.report("&compact=1"), compact)
        self.assertEqual(self.report("&compact=0"), full)

    def test_analytics_indexes_can_upgrade_a_database_with_malformed_events(self):
        """Reopening a database preserves malformed events without counting them as stops."""
        FreeRoomTests.say(self, "请两位回应", to=["Codex", "Antigravity"])
        self.assertEqual(self.request(f"{self.path}/stop", {}, self.owner)[0], 200)
        room = self.room["id"]
        malformed = "not JSON"
        with closing(connect_db(self.database)) as db, db:
            for index in ("room_events_kind_at", "room_events_owner_stop", "room_events_request_terminal"):
                db.execute(f"DROP INDEX IF EXISTS {index}")
            at = db.execute("SELECT MAX(at) FROM room_events WHERE kind='request.cancel_reason'").fetchone()[0]
            for kind in ("api.write", "request.changed", "request.cancel_reason", "execution.changed"):
                db.execute("INSERT INTO room_events(room_id,at,kind,data) VALUES(?,?,?,?)", (room, at, kind, malformed))
        init_database(self.database, seed=False)
        report = self.report()
        self.assertEqual(report["time"]["corrections"]["stops"], 1)
        self.assertEqual(report["overview"]["unassisted"], 0)
        with closing(connect_db(self.database)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM room_events WHERE data=?", (malformed,)).fetchone()[0], 4)

    def metric_message(self, db, room, date, source):
        """Seed only the persisted message identity and time used by the report."""
        return db.execute("""INSERT INTO messages(room_id,author,text,source,submission_id,created_at)
            VALUES(?,'系统','',?,?,?)""", (room, source, uuid.uuid4().hex, date)).lastrowid

    def seed_moss_routes(self, db, stamp, before):
        """Build retained records for new rooms, historical project sends, one rework and its unreported result."""
        for room in ("steward", "task", "project", "owner-task"):
            db.execute("INSERT INTO rooms(id,title,goal,created_at) VALUES(?,?,'',?)", (room, room, before if room == "steward" else stamp))
            if room != "steward":
                link = self.metric_message(db, room, stamp, "room_link")
                db.execute("INSERT INTO room_links VALUES(?,?,'steward','parent','Codex')", (link, room))
        db.execute("UPDATE room_directory SET system_kind='steward' WHERE room_id='steward'")
        db.execute("INSERT INTO moss_task_rooms(room_id) VALUES('task'),('owner-task')")
        existing = self.room["id"]
        db.execute("UPDATE rooms SET created_at=? WHERE id=?", (before, existing))
        for target, expect, date in ((existing, "reply", before), (existing, "reply", stamp), (existing, "none", stamp),
                                     ("project", "reply", stamp), ("project", "reply", stamp)):
            incoming = self.metric_message(db, target, date, "user")
            db.execute("INSERT INTO message_relays(message_id,source_room_id,expect,host) VALUES(?,'steward',?,'Codex')", (incoming, expect))
            sent = self.metric_message(db, "steward", date, "room_relay_sent")
            db.execute("""INSERT INTO room_relay_sends(message_id,room_id,target_room_id,target_message_id,host)
                VALUES(?,'steward',?,?,'Codex')""", (sent, target, incoming))
            if target == "project":
                db.execute("INSERT INTO moss_delegations(message_id) VALUES(?)", (sent,))
        original, rework = [row[0] for row in db.execute("SELECT message_id FROM moss_delegations ORDER BY message_id")]
        db.execute("INSERT INTO moss_reworks VALUES(?,?)", (rework, original))
        db.execute("UPDATE moss_delegations SET state='unreported',updated_at=? WHERE message_id=?", (stamp, rework))

    def seed_moss_runs_and_archives(self, db, start):
        """Preserve exact run samples and accepted archive/restore actions including retries and owner actions."""
        member = db.execute("""INSERT INTO room_members(room_id,name,adapter,token_hash,role,created_at)
            VALUES('steward','Codex','codex_cli','hash','host','2026-03-07T00:00:00Z')""").lastrowid
        for offset, duration in ((-1, 50), (0, 10), (1, 30), (2, 100), (3, None), (23 * 3600, 60)):
            db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at)
                VALUES('steward',?,?,?,?,?)""", (member, str(offset), "completed" if duration else "dispatched", start + offset,
                                                  start + offset + duration if duration else 0))
        actions = (("task", "archive", "member:Codex"), ("task", "archive", "member:Codex"),
                   ("task", "restore", "owner"), ("task", "archive", "member:Codex"),
                   ("owner-task", "archive", "owner"), ("project", "archive", "member:Codex"))
        for offset, (room, path, actor) in enumerate(actions):
            db.execute("INSERT INTO room_events(room_id,at,kind,data) VALUES(?,?,'api.write',?)",
                       (room, start * 1000 + offset, json.dumps({"path": "/" + path, "actor": actor, "status": 200})))

    def test_moss_metrics_share_analytics_access_and_filter_events_by_local_dates(self):
        date, before = "2026-03-08T08:00:00Z", "2026-03-08T07:59:59Z"
        start = int(datetime.fromisoformat(date.replace("Z", "+00:00")).timestamp())
        with closing(connect_db(self.database)) as db, db:
            self.seed_moss_routes(db, date, before)
            self.seed_moss_runs_and_archives(db, start)
        query = "/api/analytics/moss?from=2026-03-08&to=2026-03-09&tz=America%2FLos_Angeles"
        self.assertEqual(self.request(query)[0], 403)
        self.server.local_site = True
        self.assertEqual(self.request(query, token=self.tokens["Codex"])[0], 403)
        status, report = self.request(query)
        self.assertEqual(status, 200, report)
        self.assertEqual({key: report[key] for key in ("task_rooms", "project_rooms", "delegations", "reworks", "unreported", "reclaimed")},
                         {"task_rooms": 2, "project_rooms": 1, "delegations": 1, "reworks": 1, "unreported": 1, "reclaimed": 2})
        self.assertEqual(report["executions"], {"count": 4, "samples": 3, "p50": 30, "p90": 86, "approximate": False})
        self.assertEqual(self.request("/api/analytics/moss?range=wrong")[0], 400)
        status, total = self.request("/api/analytics/moss?range=all&tz=UTC")
        self.assertEqual(status, 200, total)
        self.assertEqual((total["delegations"], total["executions"]["count"]), (2, 6))

    def test_merged_late_answer_stop_and_rewind(self):
        first = FreeRoomTests.say(self, "一", to=["Codex"])[1]["message"]["id"]
        FreeRoomTests.say(self, "二", to=["Codex"])
        execution = self.reserve_for("Codex")[1]["id"]
        self.request(f"{self.path}/executions/{execution}", {"action": "fail", "reason": "timeout"}, self.owner)
        payload = {"author": "Codex", "text": "答复", "source": "cli", "submission_id": "late-report-test",
                   "execution_id": execution}
        self.assertEqual(self.request(f"{self.path}/messages", payload, self.tokens["Codex"])[0], 201)
        FreeRoomTests.say(self, "三", to=["Codex"])
        self.reserve_for("Codex")
        self.request(f"{self.path}/stop", {}, self.owner)
        plan = self.request(f"{self.path}/rewind?message_id={first}", token=self.owner)[1]
        self.request(f"{self.path}/rewind", {"message_id": first, "revision": plan["revision"]}, self.owner)
        report = self.report()
        codex = next(m for m in report["members"] if m["member"] == "Codex")
        self.assertEqual((codex["accepted"], codex["executions"], codex["completed"], codex["revived"], codex["cancelled"]),
                         (3, 2, 1, 1, 1))
        self.assertEqual(report["time"]["execution"]["samples"], 2)
        self.assertEqual(report["time"]["corrections"], {"stops": 1, "rewinds": 1, "withdrawals": 0, "affected_requests": 4})
        self.assertEqual(report["overview"]["unassisted"], 0)

    def test_stopping_pending_group_counts_as_one_intervention(self):
        FreeRoomTests.say(self, "请两位回应", to=["Codex", "Antigravity"])
        self.assertEqual(self.request(f"{self.path}/stop", {}, self.owner)[0], 200)
        report = self.report()
        self.assertEqual((report["overview"]["ended"], report["overview"]["unassisted"]), (1, 0))
        self.assertEqual(report["time"]["corrections"]["stops"], 1)

    def test_deleted_room_sealed_once_and_scope_cache_isolated(self):
        self.say("私有标题不应出现在统计里")
        self.work("Claude")
        before = self.report()
        self.assertEqual(self.request(self.path + "/delete", {"actor": "用户"}, self.owner)[0], 200)
        all_rooms = self.report()
        self.assertEqual(all_rooms["overview"]["initiated"], before["overview"]["initiated"])
        self.assertEqual(all_rooms["overview"]["delivery"]["samples"], before["overview"]["delivery"]["samples"])
        self.assertTrue(all_rooms["overview"]["delivery"]["approximate"])
        self.assertEqual(all_rooms["scope"]["sealed_rooms"], 1)
        self.assertEqual(all_rooms["members"], [])
        self.assertEqual(all_rooms["models"], [])
        self.assertEqual(all_rooms["overview"]["daily"], before["overview"]["daily"])
        self.assertEqual(sum(d["initiated"] for d in all_rooms["overview"]["daily"]), all_rooms["overview"]["initiated"])
        self.assertEqual(self.report("&scope=current")["overview"]["initiated"], 0)
        self.server.local_site = True
        status, result = self.request(self.path + "/destruction", {"action": "retry"})
        self.assertEqual(status, 200, result)
        self.assertEqual(self.report("&scope=all")["overview"], all_rooms["overview"])
        with closing(connect_db(self.database)) as db:
            rows = list(db.execute("SELECT * FROM analytics_sealed_days"))
            self.assertTrue(rows)
            for row in rows:
                self.assertNotIn(self.room["id"], str(tuple(row)))
                self.assertNotIn("私有标题", str(tuple(row)))

    def test_auto_destroy_uses_same_archive_transaction(self):
        self.say("一")
        self.work("Claude")
        with patch("backend.server.expired_rooms", return_value=[self.room["id"]]):
            destroy_expired_rooms(self.server)
        self.assertEqual(self.report()["overview"]["answered"], 1)
        self.assertEqual(self.report("&scope=current")["overview"]["answered"], 0)

    def test_models_pool_raw_samples_and_daily_uses_local_midnight(self):
        _, other = self.request("/api/rooms", {"title": "Second", "mode": "free", "members": [{"name": "Claude",
                                "adapter": "claude", "token": self.member}], "submission_id": "analytics-second"}, self.owner)
        first = self.room["id"]
        start = int(datetime.fromisoformat("2026-03-08T07:59:58+00:00").timestamp())
        samples = [(first, -10, 2, "M"), (first, 0, 4, "M"), (other["id"], 23*3600, 100, "M"),
                   (other["id"], 1000, 3, "")]
        with closing(connect_db(self.database)) as db, db:
            for room, offset, duration, model in samples:
                db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model,effort)
                    SELECT room_id,id,?,'completed',?,?,?,'high' FROM room_members WHERE room_id=? AND name='Claude'""",
                           (str(offset), start+offset, start+offset+duration, model, room))
            # Two of the "M" runs ran under workflow "wf"; the first also reported an unbound delivery before it.
            ids = [row[0] for row in db.execute("SELECT id FROM member_executions WHERE model='M' ORDER BY id LIMIT 2")]
            bindings = [[None, {"id": "wf", "card": "writer", "sub_workflow": None}], [{"id": "wf", "card": "editor", "sub_workflow": "polish"}]]
            for execution_id, items in zip(ids, bindings):
                db.execute("INSERT INTO execution_diagnostics(execution_id,details) VALUES (?,?)",
                           (execution_id, json.dumps({"workflow_bindings": items})))
            # Three runs the owner stopped make an “interrupted” issue whose runs point back to their room.
            for index in range(3):
                db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,result,created_at,finished_at,model,effort)
                    SELECT room_id,id,?,'cancelled','用户打断',?,?,'S','low' FROM room_members WHERE room_id=? AND name='Claude'""",
                           (f"stop-{index}", start+index*60, start+index*60+5, first))
            # The same runner fault on two models is one issue grouped by its reason, naming both members.
            for index, model in enumerate(("T", "T", "U", "U")):
                db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,result,created_at,finished_at,model,effort)
                    SELECT room_id,id,?,'failed','执行租约到期，接入程序未续租',?,?,?,'' FROM room_members WHERE room_id=? AND name='Claude'""",
                           (f"lease-{index}", start+500+index, start+500+index, model, first))
        report = self.report("&from=2026-03-07&to=2026-03-11&tz=America%2FLos_Angeles")
        lease = [item for item in report["issues"] if item["rule"] == "not_finished" and "续租" in item["params"]["reason"]]
        self.assertEqual(len(lease), 1)
        self.assertEqual((lease[0]["count"], lease[0]["total"], lease[0]["level"]), (4, 4, "high"))
        self.assertEqual(sorted(member["model"] for member in lease[0]["members"]), ["T", "U"])
        self.assertEqual(sum(report["time"]["concurrency"]["unfinished"]), 4)
        self.assertIn("peak_members", report["previous"])
        stopped = [item for item in report["issues"] if item["rule"] == "interrupted"]
        self.assertEqual(len(stopped), 1)
        self.assertEqual((stopped[0]["count"], stopped[0]["total"], stopped[0]["params"]["model"]), (3, 3, "S"))
        self.assertEqual({run["room_id"] for run in stopped[0]["runs"]}, {first})
        self.assertTrue(all(run["title"] for run in stopped[0]["runs"]))
        self.assertEqual(max(report["time"]["concurrency"]["points"]), report["time"]["peak"]["members"])
        self.assertEqual(max(report["time"]["concurrency"]["room_points"]), report["time"]["peak"]["rooms"])
        workflow, = report["workflows"]
        self.assertEqual((workflow["id"], workflow["executions"], workflow["completed"], workflow["rooms"]), ("wf", 2, 2, 1))
        self.assertEqual((workflow["cards"], workflow["sub_workflows"]), ({"writer": 1, "editor": 1}, {"polish": 1}))
        models = {m["model"]: m for m in report["models"]}
        self.assertEqual(models["M"]["duration"], {"samples": 3, "p50": 4, "p90": 80.8, "approximate": False})
        self.assertEqual(models["M"]["completed"], 3)
        self.assertEqual(models[""]["executions"], 1)
        self.assertNotIn("room_id", models["M"])
        days = report["overview"]["daily"]
        self.assertEqual([d["date"] for d in days], ["2026-03-07","2026-03-08","2026-03-09","2026-03-10"])
        self.assertEqual([d["execution_seconds"] for d in days], [6, 20, 98, 0])  # +3 stopped 5 s runs, the first split at midnight
        self.assertEqual(sum(d["execution_seconds"] for d in days), report["time"]["execution_seconds"])
        # Per-room rows break each folder down: their totals match the folder rows exactly.
        rooms, folders = report["time"]["rooms"], report["time"]["folders"]
        for key in ("initiated", "execution_seconds"):
            self.assertEqual(sum(r[key] for r in rooms), sum(f[key] for f in folders))
        self.assertTrue(all(r["title"] and "folder_id" in r for r in rooms))

    def test_dispatch_quality_groups_chain_records_by_host_version(self):
        """The dispatch section reads the shared chain records: a withdrawn dispatch is voided under its host version."""
        FreeRoomTests.say(self, "安排工作")
        host = self.reserve_for("Claude")[1]["id"]
        version = {"package_version": "1.2.3", "prompt_hash": "0123456789ab", "skill_hash": "0123456789abcdef"}
        self.request(f"{self.path}/executions/{host}",
                     {"action": "model", "model": "opus", "effort": "high", "host_version": version}, self.owner)
        dispatch = self.answer(host, "请 Codex 处理", to=["Codex"])[1]["message"]["id"]
        self.assertEqual(self.request(f"{self.path}/dispatches/{dispatch}/withdraw", {}, self.owner)[0], 200)
        section = self.report("&dispatch=1")["dispatch_quality"]
        group, = section["groups"]
        self.assertEqual((group["kind"], group["model"], group["package_version"], group["prompt_hash"]),
                         ("known", "opus", "1.2.3", "0123456789ab"))
        self.assertEqual(group["skill_hash"], "0123456789abcdef")
        self.assertEqual((section["ended"], group["chains"], group["dispatch_messages"], group["voided"]), (1, 1, 1, 1))
        self.assertEqual(group["voided_examples"], [{"room_id": self.room["id"], "message_id": dispatch}])

    def test_dispatch_summary_counts_failures_nobody_took_in(self):
        """A failure the host took over and re-dispatched is not left unhandled; one whose notice still waits is."""
        FreeRoomTests.say(self, "开始")
        self.work("Claude", to=["Codex"])
        taken = self.reserve_for("Codex")[1]["id"]
        self.request(f"{self.path}/executions/{taken}", {"action": "fail", "reason": "CLI 退出"}, self.owner)
        self.work("Claude", to=["Antigravity"])
        FreeRoomTests.say(self, "直接问 Codex", to=["Codex"])
        waiting = self.reserve_for("Codex")[1]["id"]
        self.request(f"{self.path}/executions/{waiting}", {"action": "fail", "reason": "中断"}, self.owner)
        self.assertIn(("Claude", "notice", "pending"), self.requests())
        summary = self.report("&dispatch=1")["dispatch_quality"]["summary"]
        for name in ("7d", "30d"):
            self.assertEqual((summary[name]["initiated"], summary[name]["failures"], summary[name]["unhandled"]), (2, 2, 1))
        # The share image reads the same pair for the selected period.
        self.assertEqual(self.report()["failures"], {"failures": 2, "unhandled": 1})

    def scheduler_record(self, db, target, decision, context, questions=()):
        """Write the persisted decision, context and per-question latency as the runner does."""
        room, message, stamp = target
        kind, label, confidence, applied = decision
        record = db.execute("""INSERT INTO scheduler_decisions
            (room_id,after_message_id,kind,label,confidence,applied,provider,created_at)
            VALUES(?,?,?,?,?,?,'jev',?)""", (room, message, kind, label, confidence, applied, stamp)).lastrowid
        if context is not None:
            db.execute("INSERT INTO scheduler_decision_context VALUES(?,?)", (record, json.dumps(context)))
        if questions:
            db.execute("INSERT INTO scheduler_decision_details VALUES(?,?)", (record, json.dumps(questions)))
        return record

    def test_scheduler_groups_persisted_decisions_and_owner_overrides(self):
        room = self.room["id"]
        stopped = FreeRoomTests.say(self, "stop", to=["Codex", "Antigravity"])[1]["message"]["id"]
        self.reserve_for("Codex")
        self.reserve_for("Antigravity")
        self.request(f"{self.path}/stop", {}, self.owner)
        stamp, end = "2025-01-01T00:00:00+00:00", "2025-01-02T00:00:00+00:00"
        route = {"model": "jev-latest", "mode": "guided", "prompt": 14, "threshold": .6, "wide_threshold": .8}
        with closing(connect_db(self.database)) as db, db:
            db.execute("INSERT INTO rooms(id,title,goal,created_at) VALUES('system','system','',?)", (stamp,))
            db.execute("UPDATE room_directory SET system_kind='steward' WHERE room_id='system'")
            withdrawn = self.metric_message(db, room, stamp, "user")
            db.execute("INSERT INTO message_withdrawals VALUES(?,'retracted',unixepoch(?))", (withdrawn, stamp))
            good = self.scheduler_record(db, (room, stopped, stamp), ("interjection", "applied", .9, 1), route,
                                         [{"choice": "Codex", "duration_ms": 20}])
            db.execute("INSERT INTO scheduler_feedback VALUES(?,'bad','','wrong target',?)", (good, stamp))
            save_text(db, "decision", good, "label", Text("先请 {value1} 回应这条留言", value1="Codex"))
            self.scheduler_record(db, (room, withdrawn, stamp), ("interjection", "applied", .9, 1), route)
            self.scheduler_record(db, (room, 0, stamp), ("interjection", "timeout", None, 0),
                                  {**route, "model_judgment": False})
            self.scheduler_record(db, (room, 0, stamp), ("interjection", "wide fallback", .7, 0), route,
                                  [{"choice": "__all__", "duration_ms": 40}])
            self.scheduler_record(db, (room, 0, stamp), ("interjection", "host", .4, 0), {**route, "mode": "stable"},
                                  [{"choice": "__host__"}])
            self.scheduler_record(db, (room, 0, stamp), ("interjection", "goal fallback", .5, 1),
                                  {**route, "scene": "goal", "threshold": .7},
                                  [{"choice": "wait"}])
            self.scheduler_record(db, (room, 0, stamp), ("interjection", "goal wakes host", .9, 1),
                                  {**route, "scene": "goal", "threshold": .7}, [{"choice": "continue"}])
            self.scheduler_record(db, (room, 0, stamp), ("round", "next", .95, 1), None,
                                  [{"choice": "continue", "duration_ms": 100}, {"choice": "Codex", "duration_ms": 100}])
            self.scheduler_record(db, (room, 0, end), ("interjection", "exclusive end", None, 0), route)
            self.scheduler_record(db, ("system", 0, stamp), ("interjection", "system", None, 0), route)
        report = self.report("&from=2025-01-01&to=2025-01-02")
        self.assertIn("scheduler", report["scope"]["current_only"])
        section = report["scheduler"]
        summary = section["summary"]
        self.assertEqual([summary[key] for key in ("calls", "applied", "failed", "low_confidence", "overridden")],
                         [8, 5, 1, 2, 2])
        outcomes = ("delegated", "to_host", "low_confidence", "failed")
        self.assertEqual([summary[key] for key in outcomes], [3, 2, 2, 1])
        for bucket in [summary, *section["groups"], *section["scenes"].values()]:
            self.assertEqual(sum(bucket[key] for key in outcomes), bucket["calls"])
        self.assertEqual(summary["duration_ms"], {"samples": 3, "p50": 40, "p90": 88, "max": 100, "approximate": False})
        self.assertEqual(summary["feedback"], {"good": 0, "bad": 1})
        self.assertEqual(summary["failed_examples"][0]["label"], "timeout")
        self.assertEqual(summary["failed_examples"][0]["texts"], {})
        self.assertIn({"decision_id": good, "room_id": room, "message_id": stopped,
                       "label": "applied", "note": "wrong target",
                       "texts": {"label": {"template": "先请 {value1} 回应这条留言",
                                           "params": {"value1": "Codex"}}}}, summary["issue_examples"])
        self.assertEqual({name: bucket["calls"] for name, bucket in section["scenes"].items()},
                         {"route": 5, "goal": 2, "round": 1})
        versions = {(group["scene"], group["mode"], group["prompt"]): group["calls"] for group in section["groups"]}
        self.assertEqual(versions, {("route", "guided", 14): 4, ("route", "stable", 14): 1,
                                    ("goal", "guided", 14): 2, ("round", "", None): 1})
        self.assertTrue(any(group["model"] == "" and group["prompt"] is None for group in section["groups"]))
        self.assertNotIn("scheduler_failure", {item["rule"] for item in report["issues"]})

    def test_scheduler_does_not_attribute_stop_or_withdrawal_before_judgment(self):
        room = self.room["id"]
        stopped = FreeRoomTests.say(self, "stop", to=["Codex"])[1]["message"]["id"]
        execution = self.reserve_for("Codex")[1]["id"]
        self.request(f"{self.path}/stop", {}, self.owner)
        before, stamp = "2025-01-01T00:00:00+00:00", "2025-01-01T01:00:00+00:00"
        with closing(connect_db(self.database)) as db, db:
            db.execute("UPDATE member_executions SET finished_at=unixepoch(?) WHERE id=?", (before, execution))
            withdrawn = self.metric_message(db, room, before, "user")
            db.execute("INSERT INTO message_withdrawals VALUES(?,'rewound',unixepoch(?))", (withdrawn, before))
            for message in (stopped, withdrawn):
                self.scheduler_record(db, (room, message, stamp), ("interjection", "applied", .9, 1), {"scene": "goal"})
        summary = self.report("&from=2025-01-01&to=2025-01-02")["scheduler"]["summary"]
        self.assertEqual((summary["applied"], summary["overridden"]), (2, 0))

    def test_scheduler_failure_issue_thresholds_and_links(self):
        stamp, before = "2025-01-02T00:00:00+00:00", "2025-01-01T00:00:00+00:00"
        start = int(datetime.fromisoformat(stamp).timestamp())
        previous = int(datetime.fromisoformat(before).timestamp())
        room = self.room["id"]
        with closing(connect_db(self.database)) as db, db:
            message = self.metric_message(db, room, stamp, "user")
            failure = ("interjection", "timeout", None, 0)
            prior = ("interjection", "no model judgment", .8, 0)
            self.scheduler_record(db, (room, message, before), prior, {"model_judgment": False})
            previous_corrupt = self.scheduler_record(db, (room, message, before), prior, None)
            db.execute("INSERT INTO scheduler_decision_context VALUES(?,'{')", (previous_corrupt,))
            for context, detail in (("{", "["), ("[]", "{}"), ('{"scene":[],"prompt":{}}', '[{"choices":4}]')):
                sample = self.scheduler_record(db, (room, message, stamp), failure, None)
                db.execute("INSERT INTO scheduler_decision_context VALUES(?,?)", (sample, context))
                db.execute("INSERT INTO scheduler_decision_details VALUES(?,?)", (sample, detail))
                save_text(db, "decision", sample, "label", Text("没有模型判断：{value1}", value1="timeout"))
            for _ in range(27):
                self.scheduler_record(db, (room, message, stamp), ("interjection", "host", .9, 0), None)
            for count, total, level in [(2, 2, None), (3, 61, None), (3, 60, "normal"), (3, 30, "high"), (6, 200, "high")]:
                result = scheduler_failure_issue(db, {"failed": count, "calls": total, "failed_examples": []}, previous, start)
                self.assertEqual(result["level"] if result else None, level)
        report = self.report("&from=2025-01-02&to=2025-01-03")
        issue = next(item for item in report["issues"] if item["rule"] == "scheduler_failure")
        self.assertEqual((issue["count"], issue["previous"], issue["total"], issue["level"]), (3, 1, 30, "high"))
        self.assertEqual({(item["room_id"], item["message_id"]) for item in issue["examples"]}, {(room, message)})
        self.assertEqual(issue["examples"], report["scheduler"]["summary"]["failed_examples"])
        self.assertTrue(all(item["texts"]["label"]["params"] == {"value1": "timeout"} for item in issue["examples"]))

    def test_live_view_lists_running_and_failed_work(self):
        """The live view shows who runs now and a failed request as waiting for the owner, minute by minute."""
        FreeRoomTests.say(self, "一", to=["Codex"])
        FreeRoomTests.say(self, "二", to=["Antigravity"])
        running = self.reserve_for("Codex")[1]["id"]
        failed = self.reserve_for("Antigravity")[1]["id"]
        self.request(f"{self.path}/executions/{failed}", {"action": "fail", "reason": "timeout"}, self.owner)
        live = self.report("&range=live")["live"]
        self.assertEqual([(item["execution_id"], item["member"]) for item in live["running"]], [(running, "Codex")])
        self.assertEqual(live["waiting"], [])  # a failed run is not a wait (#15793)
        self.assertEqual(len(live["timeline"]["rooms"]), 60)
        room, = live["rooms"]
        self.assertEqual((room["room_id"], room["running"], room["runs"], room["errors"], room["members"]),
                         (self.room["id"], 1, 2, 1, 2))
        self.assertEqual((live["errors"], len(live["timeline"]["points"]), live["timeline"]["step"]), (1, 60, 60))

    def test_live_and_directory_agree_on_idle_round_limit_and_expired_questions(self):
        chain = FreeRoomTests.say(self, "等待定时检查", to=["Codex"])[1]["message"]["id"]
        room_id = self.room["id"]
        now = int(time())
        with closing(connect_db(self.database)) as connection, connection:
            connection.execute("INSERT INTO free_chains VALUES (?,?,'budget')", (room_id, chain))
            connection.execute("""INSERT INTO room_questions
                (room_id,asker_id,asker,contract,blocking,items,status,submission_id,fingerprint,created_at,waiting_since,expires_at)
                VALUES (?,0,'Codex','handoff',1,'[]','waiting_user','expired','',?,?,?)""", (room_id, now-60, now-60, now))
        waiting = self.report("&range=live")["live"]["waiting"]
        self.assertEqual([(item["kind"], item["message_id"]) for item in waiting], [("rounds", chain)])
        self.assertEqual(self.request(self.path)[1]["attention"], "waiting_user")
        directory = {room["id"]: room for room in self.request("/api/rooms")[1]["rooms"]}
        self.assertEqual(directory[room_id]["waiting_user_since"], waiting[0]["since"])
        with closing(connect_db(self.database)) as connection, connection:
            connection.execute("""INSERT INTO messages(room_id,author,text,source,submission_id,created_at)
                VALUES (?,'用户','继续','user','moved-on',?)""", (room_id, datetime.now(timezone.utc).isoformat()))
        self.assertEqual(self.report("&range=live")["live"]["waiting"], [])
        self.assertNotEqual(self.request(self.path)[1]["attention"], "waiting_user")

    def test_all_time_share_totals_count_runs_seats_and_delivery_records(self):
        run_ids = []
        for _ in range(2):
            FreeRoomTests.say(self, "Please deliver", to=["Codex"])
            run_ids.append(self.work("Codex")["id"])
        room_id = self.room["id"]
        with closing(connect_db(self.database)) as connection, connection:
            connection.execute("""UPDATE member_executions SET created_at=created_at-40*86400,
                finished_at=finished_at-40*86400, delivered_files='[{"path":"report.md"}]' WHERE id=?""", (run_ids[0],))
            for site_id, state in (("example", "active"), ("old", "taken_down")):
                connection.execute("""INSERT INTO room_sites(site_id,room_id,url,status,created_at,updated_at)
                    VALUES (?,?,'https://example.com',?,'2025-01-01T00:00:00Z','2025-01-01T00:00:00Z')""",
                                   (site_id, room_id, state))
        recent = self.report("&range=7d")
        total = self.report("&range=all")
        self.assertEqual(recent["share_totals"], {"executions": 1, "seats": 1, "files_and_sites": 0})
        self.assertEqual(total["share_totals"], {"executions": 2, "seats": 1, "files_and_sites": 2})
        self.assertIn("share_totals", total["scope"]["current_only"])

    def test_marked_wait_live_and_history_with_delivery_receipt(self):
        """Live lists two members waiting; history retains starts, owner replies and scoped delivery evidence."""
        self.say("请看看")
        first_message = self.host_reply(text="已比对两个方案\n请选一个方案", summary="等你选方案", awaiting_user=True)
        status, second = self.answer(None, "请确认范围", token=self.codex, author="Codex",
                                     proactive=True, awaiting_user=True)
        self.assertEqual(status, 201, second)
        messages = [first_message, second["message"]["id"]]
        live = self.report("&range=live")["live"]
        self.assertEqual({(item["kind"], item["member"], item["message_id"], item["count"]) for item in live["waiting"]},
                         {("awaiting", "Claude", messages[0], 1), ("awaiting", "Codex", messages[1], 1)})
        first_at = int(time()) - 350
        with closing(connect_db(self.database)) as db, db:
            wait_id = db.execute("SELECT id FROM room_waits WHERE message_id=?", (messages[0],)).fetchone()[0]
            other_wait_id = db.execute("SELECT id FROM room_waits WHERE message_id=?", (messages[1],)).fetchone()[0]
            db.execute("UPDATE room_waits SET created_at=? WHERE id=?", (first_at, wait_id))
        notify = self.database.parent / "notify"
        notify.mkdir()
        room = self.room["id"]
        notice = {"key": f"{self.base}/{room}/wait:{wait_id}", "room": room, "site": self.base,
                  "sent_at": (first_at + 181) * 1000,
                  "deliveries": {"telegram": ["test-message"]}}
        mismatched = {**notice, "key": f"{self.base}/{room}/wait:{other_wait_id}", "site": "https://elsewhere.test",
                      "sent_at": int(time()) * 1000}
        (notify / "notices.json").write_text(json.dumps({"notices": [notice, mismatched]}), encoding="utf-8")
        with patch.dict("os.environ", {"DISCUSS_SERVICE_HOME": str(self.database.parent)}):
            open_issue, = [item for item in self.report()["issues"] if item["rule"] == "stall"]
            self.server.analytics_cache.clear()
            reply = self.say("确定用第一个\n接着做")[1]["message"]["id"]
            issue, = [item for item in self.report()["issues"] if item["rule"] == "stall"]
        self.assertFalse(self.report("&range=live")["live"]["waiting"])
        self.assertEqual((open_issue["events"][0]["end"], open_issue["events"][0]["reply_message_id"]), (0, 0))
        self.assertEqual((issue["params"], issue["count"], issue["suspected_count"]), ({}, 2, 0))
        first, second = issue["events"]
        self.assertEqual((first["start"], first["seconds"], first["message_id"], first["reply_message_id"]),
                         (first_at, first["end"] - first_at, messages[0], reply))
        self.assertEqual((first["excerpt"], first["reply"], first["notified"], first["suspected"]),
                         ("等你选方案", "确定用第一个", True, False))
        self.assertEqual(first["end_reason"], "user")
        self.assertFalse(second["notified"])

    def test_non_user_wait_end_has_no_reply(self):
        """An unmarked answer ends the wait, even if a new wait opens within the same second."""
        self.say("请看看")
        first_message = self.host_reply(text="请选一个方案", awaiting_user=True)
        status, result = self.answer(None, "已有信息，接着做", proactive=True)
        self.assertEqual(status, 201, result)
        self.assertFalse(self.report("&range=live")["live"]["waiting"])
        issue, = [item for item in self.report()["issues"] if item["rule"] == "stall"]
        event, = issue["events"]
        self.assertEqual((event["message_id"], event["end_reason"], event["reply_message_id"], event["reply"]),
                         (first_message, "superseded", 0, ""))
        self.assertGreater(event["end"], 0)
        status, next_wait = self.answer(None, "现在有另一个问题", proactive=True, awaiting_user=True)
        self.assertEqual(status, 201, next_wait)
        with closing(connect_db(self.database)) as db, db:
            db.execute("UPDATE room_waits SET created_at=? WHERE message_id=?",
                       (event["end"], next_wait["message"]["id"]))
        self.server.analytics_cache.clear()
        issue, = [item for item in self.report()["issues"] if item["rule"] == "stall"]
        self.assertEqual(issue["count"], 2)

    def test_replacement_wait_uses_first_start_and_final_reply(self):
        """An immediate replacement does not double-count a wait or move it to the next day."""
        self.say("请看看")
        first = self.host_reply(text="比较完成\n\n选方案？\n可选一或二\n不进摘录", awaiting_user=True)
        status, replacement = self.answer(None, "换个问法，选第几个？", proactive=True, awaiting_user=True)
        self.assertEqual(status, 201, replacement)
        second = replacement["message"]["id"]
        today = int(time()) // 86400 * 86400
        with closing(connect_db(self.database)) as db, db:
            db.execute("UPDATE room_waits SET created_at=?,ended_at=? WHERE message_id=?", (today - 600, today, first))
            db.execute("UPDATE room_waits SET created_at=? WHERE message_id=?", (today, second))
        self.assertFalse(any(i["rule"] == "stall" for i in self.report("&range=today")["issues"]))
        open_issue, = [i for i in self.report()["issues"] if i["rule"] == "stall"]
        self.assertEqual((open_issue["count"], open_issue["events"][0]["end"]), (1, 0))
        self.server.analytics_cache.clear()
        reply = self.say("第二个")[1]["message"]["id"]
        issue, = [i for i in self.report()["issues"] if i["rule"] == "stall"]
        event, = issue["events"]
        self.assertEqual((issue["count"], event["start"], event["message_id"], event["end_reason"]),
                         (1, today - 600, first, "user"))
        self.assertEqual((event["excerpt"], event["reply_message_id"], event["reply"]),
                         ("比较完成 选方案？ 可选一或二", reply, "第二个"))

    def seed_historical_wait(self):
        """Record a question, a quiet gap and a prompt redispatch."""
        owner = self.say("请安排")[1]["message"]["id"]
        answer = self.host_reply(text="请你确认？")
        reply = self.say("确认")[1]["message"]["id"]
        dispatch = self.host_reply(to=["Codex"])
        start = int(time()) - 3600
        with closing(connect_db(self.database)) as db, db:
            for message, stamp in ((owner, start - 60), (answer, start), (reply, start + 1900), (dispatch, start + 1910)):
                created = datetime.fromtimestamp(stamp, timezone.utc).isoformat()
                db.execute("UPDATE messages SET created_at=? WHERE id=?", (created, message))
                db.execute("UPDATE member_requests SET created_at=? WHERE message_id=?", (stamp, message))
        return owner, answer, reply, start

    def test_historical_wait_requires_a_quiet_gap_and_redispatch(self):
        """A host answer and prompt redispatch suggest a stall only if no request was in flight."""
        owner, answer, reply, start = self.seed_historical_wait()
        issue, = [item for item in self.report()["issues"] if item["rule"] == "stall"]
        self.assertEqual((issue["count"], issue["suspected_count"]), (0, 1))
        event, = issue["events"]
        self.assertEqual((event["message_id"], event["reply_message_id"], event["seconds"], event["suspected"], event["notified"]),
                         (answer, reply, 1900, True, False))
        with closing(connect_db(self.database)) as db, db:
            db.execute("""INSERT INTO member_requests(room_id,member_id,message_id,created_at)
                        VALUES(?,?,?,?)""", (self.room["id"], self.member_id("Antigravity"), owner, start - 60))
        self.server.analytics_cache.clear()
        self.assertFalse(any(item["rule"] == "stall" for item in self.report()["issues"]))

    def test_historical_wait_uses_latest_request_terminal_event(self):
        """Without an answer or execution finish time, only the latest terminal event closes the request."""
        owner, _, _, start = self.seed_historical_wait()
        room, member = self.room["id"], self.member_id("Antigravity")
        with closing(connect_db(self.database)) as db, db:
            execution = db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at)
                VALUES(?,?,'historical-wait','failed',?,0)""", (room, member, start - 60)).lastrowid
            request = db.execute("""INSERT INTO member_requests(room_id,member_id,message_id,status,execution_id,created_at)
                VALUES(?,?,?,'failed',?,?)""", (room, member, owner, execution, start - 60)).lastrowid
            terminal = "INSERT INTO room_events(room_id,at,kind,data) VALUES(?,?,'request.changed',?)"
            data = json.dumps({"request_id": request, "status": "failed"})
            db.execute(terminal, (room, start * 1000, data))
            db.execute(terminal, (room, (start + 2) * 1000, "not JSON"))
        issue, = [item for item in self.report()["issues"] if item["rule"] == "stall"]
        self.assertEqual(issue["suspected_count"], 1)
        with closing(connect_db(self.database)) as db, db:
            db.execute(terminal, (room, (start + 1) * 1000, data))
        self.server.analytics_cache.clear()
        self.assertFalse(any(item["rule"] == "stall" for item in self.report()["issues"]))

    def test_suspected_wait_requires_question_punctuation_and_at_most_a_day(self):
        """An overnight gap is bounded and a statement with only a URL query does not count."""
        owner = self.say("请安排")[1]["message"]["id"]
        answer = self.host_reply(text="Which option?")
        reply = self.say("第一个")[1]["message"]["id"]
        dispatch = self.host_reply(to=["Codex"])
        status, result = self.answer(None, "等待你的选择", proactive=True, awaiting_user=True)
        self.assertEqual(status, 201, result)
        start = int(time()) - 48 * 3600
        cases = (("Which option?", 86400, 1), ("Which option?", 86401, 0),
                 ("下一步见 https://example.org/?step=2", 1900, 0))
        for text, gap, expected in cases:
            with self.subTest(text=text, gap=gap):
                with closing(connect_db(self.database)) as db, db:
                    for message, stamp in ((owner, start - 60), (answer, start), (reply, start + gap),
                                           (dispatch, start + gap + 10)):
                        created = datetime.fromtimestamp(stamp, timezone.utc).isoformat()
                        db.execute("UPDATE messages SET created_at=? WHERE id=?", (created, message))
                        db.execute("UPDATE member_requests SET created_at=? WHERE message_id=?", (stamp, message))
                    db.execute("UPDATE messages SET text=? WHERE id=?", (text, answer))
                self.server.analytics_cache.clear()
                issue, = [item for item in self.report()["issues"] if item["rule"] == "stall"]
                self.assertEqual((issue["count"], issue["suspected_count"]), (1, expected))
                if expected:
                    self.server.analytics_cache.clear()
                    with patch("backend.analytics_issues.RUNS_PER_ISSUE", 1):
                        limited, = [item for item in self.report()["issues"] if item["rule"] == "stall"]
                    self.assertEqual(len(limited["events"]), 1)
                    self.assertFalse(limited["events"][0]["suspected"])

    def test_rolling_24h_spans_midnight_and_compares_prior_24h(self):
        """`range=24h` uses exact [now-24h, now) and [now-48h, now-24h) windows and keeps daily sums consistent."""
        now = int(datetime(2026, 11, 30, 1, 30, tzinfo=timezone.utc).timestamp())
        dates, (previous, start, end) = period({"tz": "UTC", "range": "24h"}, now)
        self.assertEqual((previous, start, end), (now - 2 * 86400, now - 86400, now))
        self.assertEqual((dates["start_at"], dates["end_at"], dates["previous_start_at"], dates["previous_end_at"]),
                         (now - 86400, now, now - 2 * 86400, now - 86400))
        with closing(connect_db(self.database)) as db, db:
            # 25h ago (prior 24h), 5h ago (previous calendar day, inside 24h), 30m ago (today, inside 24h)
            for label, offset, duration in (("prior", -25 * 3600, 120), ("prev-day", -5 * 3600, 180), ("today", -1800, 60)):
                db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model)
                    SELECT room_id,id,?,'completed',?,?,'M' FROM room_members WHERE room_id=? AND name='Claude'""",
                           (label, now + offset, now + offset + duration, self.room["id"]))
            # A retraction 25h ago belongs to the prior window's brakes, which the brakes figure compares with.
            retracted = self.metric_message(db, self.room["id"], "2026-11-29T00:00:00+00:00", "user")
            db.execute("INSERT INTO message_withdrawals VALUES(?,'retracted',?)", (retracted, now - 25 * 3600))
        with patch("backend.server.time.time", return_value=now):
            report = self.report("&range=24h")
        self.assertEqual(report["time"]["execution_seconds"], 240)
        self.assertEqual(report["previous"]["execution_seconds"], 120)
        self.assertEqual((report["time"]["corrections"]["withdrawals"], report["previous"]["corrections"]),
                         (0, {"stops": 0, "withdrawals": 1, "rewinds": 0}))
        self.assertEqual(len(report["time"]["concurrency"]["points"]), 24)
        self.assertEqual(report["time"]["concurrency"]["step"], 3600)
        days = report["overview"]["daily"]
        self.assertEqual([d["date"] for d in days], ["2026-11-29", "2026-11-30"])
        self.assertEqual([d["execution_seconds"] for d in days], [180, 60])
        self.assertEqual(sum(d["execution_seconds"] for d in days), report["time"]["execution_seconds"])

    def test_dst_and_concurrency(self):
        instant = datetime(2026, 3, 8, 12, tzinfo=timezone.utc).timestamp()
        _, (_, start, end) = period({"tz": "America/Los_Angeles", "range": "week"}, instant)
        self.assertEqual(end-start, 167 * 3600)
        spans = {"one": [(10, 20), (13, 25)], "two": [(18, 20)], "three": [(25, 30)]}
        self.assertEqual(peak_concurrent(spans), (2, 18))
        # Experts are keyed by room and member: two members in one room count twice, one member's overlaps once.
        experts = {("r1", "A"): [(10, 20), (12, 15)], ("r1", "B"): [(14, 22)], ("r2", "A"): [(14, 16)]}
        self.assertEqual(peak_concurrent(experts), (3, 14))
        # The share card's timeline keeps the same peak; hourly buckets over a short window.
        series = concurrency_series(experts, 0, 7200)
        self.assertEqual(series["step"], 3600)
        self.assertEqual(series["points"], [3, 0])
        self.assertEqual(union_seconds([]), 0)
        self.assertEqual(union_seconds([(10, 20), (15, 25), (12, 18), (25, 30), (35, 40)]), 25)

    def test_active_seconds_unions_parallel_executions_and_caps_by_window(self):
        """`time.active_seconds` deduplicates overlapping runs across members/rooms and never exceeds the window."""
        now = int(datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc).timestamp())
        with closing(connect_db(self.database)) as db, db:
            # Two overlapping runs in the current 24h window: [-300, -100] (200s) and [-200, -50] (150s) -> union 250s, sum 350s.
            # One run crossing the 24h start boundary: [-86500, -86300] -> clipped to [-86400, -86300] (100s).
            # Two overlapping runs in the prior 24h window: [-90000, -89800] (200s) and [-89900, -89750] (150s) -> union 250s.
            rows = (
                ("Claude", "cur-1", now - 300, now - 100),
                ("Codex", "cur-2", now - 200, now - 50),
                ("Claude", "cross", now - 86500, now - 86300),
                ("Claude", "prev-1", now - 90000, now - 89800),
                ("Codex", "prev-2", now - 89900, now - 89750),
            )
            for member, cid, created, finished in rows:
                db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model)
                    SELECT room_id,id,?,'completed',?,?,'M' FROM room_members WHERE room_id=? AND name=?""",
                           (cid, created, finished, self.room["id"], member))
        with patch("backend.server.time.time", return_value=now):
            report = self.report("&range=24h")
        self.assertEqual(report["time"]["execution_seconds"], 450)
        self.assertEqual(report["time"]["active_seconds"], 350)
        self.assertLessEqual(report["time"]["active_seconds"], 86400)
        # `cross` also contributes its 100 s pre-boundary tail [-86500, -86400) to the prior 24h window.
        self.assertEqual(report["previous"]["execution_seconds"], 450)
        self.assertEqual(report["previous"]["active_seconds"], 350)
        self.assertIn("active_seconds", report["scope"]["current_only"])

    def test_usage_statistics_pricing_tiers_normalization_and_breakdown(self):
        """Three-tier pricing priority, malformed pricing.json degradation, normalization, coverage/unpriced counts and breakdown."""
        from pathlib import Path
        import tempfile

        now = int(datetime(2026, 12, 17, 12, 0, tzinfo=timezone.utc).timestamp())
        day1 = int(datetime(2026, 12, 16, 10, 0, tzinfo=timezone.utc).timestamp())
        day2 = int(datetime(2026, 12, 17, 9, 0, tzinfo=timezone.utc).timestamp())
        room = self.room["id"]

        with closing(connect_db(self.database)) as db, db:
            # Create a steward system room that must be excluded from usage_statistics.
            db.execute("INSERT INTO rooms(id,title,goal,created_at) VALUES('sys-steward','MOSS','','2026-12-16T00:00:00Z')")
            db.execute("UPDATE room_directory SET system_kind='steward' WHERE room_id='sys-steward'")
            sys_mbr = db.execute("""INSERT INTO room_members(room_id,name,adapter,token_hash,role,created_at)
                VALUES('sys-steward','Claude','claude','hash','host','2026-12-16T00:00:00Z')""").lastrowid
            sys_exec = db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model)
                VALUES('sys-steward',?,'sys-1','completed',?,?,'claude-opus-5-5')""", (sys_mbr, day1, day1 + 10)).lastrowid
            db.execute("INSERT INTO execution_usage(execution_id,room_id,member_id,input,cache_read,cache_write,output) VALUES (?,?,?,?,?,?,?)", (sys_exec, "sys-steward", sys_mbr, 500000, 0, 0, 500000))

            db.execute("UPDATE room_members SET adapter='codex_cli' WHERE room_id=? AND name='Codex'", (room,))
            db.execute("UPDATE room_members SET adapter='antigravity_cli' WHERE room_id=? AND name='Antigravity'", (room,))
            members = dict(db.execute("SELECT name,id FROM room_members WHERE room_id=?", (room,)).fetchall())
            # 1) Normalized snapshot model: gemini-4-neon-medium-20261201 -> gemini-4-neon (input 3, output 15, cache_read 0.15)
            e1 = db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model)
                VALUES(?,?,'u1','completed',?,?,'gemini-4-neon-medium-20261201')""",
                (room, members["Antigravity"], day1, day1 + 20)).lastrowid
            db.execute("INSERT INTO execution_usage(execution_id,room_id,member_id,input,cache_read,cache_write,output) VALUES (?,?,?,?,?,?,?)", (e1, room, members["Antigravity"], 100_000, 300_000, 0, 50_000))

            # 2) Online cache model: custom-cached-v1 (priced in cache, overridden later)
            e2 = db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model)
                VALUES(?,?,'u2','completed',?,?,'custom-cached-v1')""",
                (room, members["Codex"], day2, day2 + 15)).lastrowid
            db.execute("INSERT INTO execution_usage(execution_id,room_id,member_id,input,cache_read,cache_write,output) VALUES (?,?,?,?,?,?,?)", (e2, room, members["Codex"], 200_000, 200_000, 100_000, 100_000))

            # 3) Unpriced model with usage
            e3 = db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model)
                VALUES(?,?,'u3','completed',?,?,'mystery-unknown-model')""",
                (room, members["Claude"], day2, day2 + 10)).lastrowid
            db.execute("INSERT INTO execution_usage(execution_id,room_id,member_id,input,cache_read,cache_write,output) VALUES (?,?,?,?,?,?,?)", (e3, room, members["Claude"], 50_000, 50_000, 0, 10_000))

            # 4) Uncovered execution (no row in execution_usage)
            db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model)
                VALUES(?,?,'u4','completed',?,?,'claude-opus-5-5')""",
                (room, members["Claude"], day2, day2 + 5))

        with tempfile.TemporaryDirectory() as home_dir:
            home = Path(home_dir)
            (home / "pricing").mkdir()
            (home / "pricing" / "models-dev.json").write_text(json.dumps({
                "fetched_at": 1797480000,
                "models": {
                    "custom-cached-v1": {"input": 2.0, "output": 8.0, "cache_read": 0.5, "cache_write": 1.0},
                    "gemini-4-neon": {"input": 10.0, "output": 20.0, "cache_read": 1.0, "cache_write": 0.0},
                },
            }), encoding="utf-8")
            (home / "local-settings.json").write_text(json.dumps({"pricing_auto_refresh": False}), encoding="utf-8")

            old_home = self.server.service_home
            self.server.service_home = home
            try:
                # Tier 2 (cache) beats Tier 3 (snapshot) for gemini-4-neon and prices custom-cached-v1
                with patch("backend.server.time.time", return_value=now):
                    report = self.report("&range=7d")
                self.assertIn("usage_statistics", report["scope"]["current_only"])
                usage = report["usage_statistics"]
                summary = usage["summary"]
                self.assertEqual(summary["requests"], 4)
                self.assertEqual(summary["covered_requests"], 3)
                self.assertEqual(summary["unpriced_requests"], 1)
                self.assertEqual(summary["input"], 350_000)
                self.assertEqual(summary["cache_read"], 550_000)
                self.assertEqual(summary["cache_write"], 100_000)
                self.assertEqual(summary["output"], 160_000)
                self.assertEqual(summary["total_tokens"], 1_160_000)
                self.assertAlmostEqual(summary["cache_hit_rate"], 550_000 / 1_000_000)
                # e1 with cache gemini-4-neon (10, 20, 1, 0): (100k*10 + 300k*1 + 50k*20)/1M = (1M + 0.3M + 1M)/1M = 2.3
                # e2 with cache custom-cached-v1 (2, 8, 0.5, 1): (200k*2 + 200k*0.5 + 100k*1 + 100k*8)/1M = 1.4
                self.assertAlmostEqual(summary["cost_usd"], 3.7)
                self.assertEqual(summary["pricing_source"]["cached_at"], 1797480000)
                self.assertFalse(summary["pricing_source"]["has_overrides"])
                self.assertIsNone(summary["pricing_source"]["override_error"])
                self.assertFalse(summary["pricing_source"]["auto_refresh"])

                # Tier 1 (override) beats Tier 2 (cache)
                (home / "pricing.json").write_text(json.dumps({
                    "models": {
                        "custom-cached-v1": {"input": 5.0, "output": 10.0, "cache_read": 0.5, "cache_write": 1.0},
                    }
                }), encoding="utf-8")
                with patch("backend.server.time.time", return_value=now):
                    overridden = self.report("&range=7d")["usage_statistics"]
                # e2 becomes (200k*5 + 200k*0.5 + 100k*1 + 100k*10)/1M = 2.2 -> total 2.3 + 2.2 = 4.5
                self.assertAlmostEqual(overridden["summary"]["cost_usd"], 4.5)
                self.assertTrue(overridden["summary"]["pricing_source"]["has_overrides"])
                by_model = {item["model"]: item for item in overridden["by_model"]}
                self.assertEqual(by_model["custom-cached-v1"]["price_source"], "override")
                self.assertEqual(by_model["gemini-4-neon-medium-20261201"]["price_source"], "cache")
                self.assertEqual(by_model["mystery-unknown-model"]["price_source"], "unpriced")
                self.assertEqual(by_model["claude-opus-5-5"]["covered_requests"], 0)

                # Malformed pricing.json degrades gracefully to cache/snapshot and reports override_error
                (home / "pricing.json").write_text("{ invalid json", encoding="utf-8")
                (home / "pricing" / "models-dev.json").unlink()
                with patch("backend.server.time.time", return_value=now):
                    degraded = self.report("&range=7d")["usage_statistics"]
                self.assertFalse(degraded["summary"]["pricing_source"]["has_overrides"])
                self.assertIn("pricing.json", degraded["summary"]["pricing_source"]["override_error"])
                # Now falls back to snapshot: gemini-4-neon is (3, 15, 0.15, 0) -> (100k*3 + 300k*0.15 + 50k*15)/1M = 1.095
                # custom-cached-v1 is unpriced -> unpriced_requests = 2
                self.assertAlmostEqual(degraded["summary"]["cost_usd"], 1.095)
                self.assertEqual(degraded["summary"]["unpriced_requests"], 2)
                by_day = {row["day"]: row for row in degraded["series"]}
                self.assertAlmostEqual(by_day["2026-12-16"]["cost_usd"], 1.095)
                self.assertEqual(by_day["2026-12-16"]["total_tokens"], 450_000)
                self.assertEqual(by_day["2026-12-17"]["total_tokens"], 710_000)
                self.assertEqual(len(degraded["by_room"]), 1)
                self.assertEqual(degraded["by_room"][0]["room_id"], room)
                self.assertEqual(len(degraded["by_adapter"]), 3)

                # Missing bundled snapshot file degrades to empty table (all unpriced) without failing /api/analytics
                from backend import pricing
                pricing.load_snapshot.cache_clear()
                self.server.analytics_cache.clear()
                try:
                    with patch.object(pricing, "SNAPSHOT_PATH", home / "nonexistent_snapshot.json"), \
                         patch("backend.server.time.time", return_value=now):
                        no_snap = self.report("&range=7d")
                    self.assertEqual(no_snap["usage_statistics"]["summary"]["pricing_source"]["snapshot_date"], "")
                    self.assertEqual(no_snap["usage_statistics"]["summary"]["cost_usd"], 0.0)
                    self.assertEqual(no_snap["usage_statistics"]["summary"]["covered_requests"], 3)
                    self.assertEqual(no_snap["usage_statistics"]["summary"]["unpriced_requests"], 3)
                finally:
                    pricing.load_snapshot.cache_clear()
                    self.server.analytics_cache.clear()
            finally:
                self.server.service_home = old_home

    def test_usage_overhead_legacy_migration_host_attribution_and_protocol_estimate(self):
        """Legacy 7-column execution_usage upgrades cleanly; host role timeline and protocol overhead isolate unmeasured runs."""
        from pathlib import Path
        import tempfile

        now = int(time())
        t1 = now - 3600
        t2 = now - 1800
        room = self.room["id"]
        with closing(connect_db(self.database)) as db, db:
            db.execute("UPDATE room_events SET at=? WHERE room_id=? AND kind IN ('member.joined','member.changed')",
                       ((t1 - 600) * 1000, room))

        # 1) Simulate a legacy 7-column execution_usage table with existing historical data; a restart adds the columns.
        with closing(connect_db(self.database)) as db, db:
            members = dict(db.execute("SELECT name,id FROM room_members WHERE room_id=?", (room,)).fetchall())
            e_legacy = db.execute("""INSERT INTO member_executions(room_id,member_id,client_id,status,created_at,finished_at,model)
                VALUES(?,?,'legacy-host','completed',?,?,'claude-opus-5-5')""",
                (room, members["Claude"], t1, t1 + 10)).lastrowid
            db.execute("DROP TABLE execution_usage")
            db.execute("""CREATE TABLE execution_usage (
                execution_id INTEGER PRIMARY KEY REFERENCES member_executions(id) ON DELETE CASCADE,
                room_id TEXT NOT NULL,
                member_id INTEGER NOT NULL,
                input INTEGER NOT NULL DEFAULT 0,
                cache_read INTEGER NOT NULL DEFAULT 0,
                cache_write INTEGER NOT NULL DEFAULT 0,
                output INTEGER NOT NULL DEFAULT 0
            )""")
            # Historical host execution without protocol char metrics (100k in, 400k cr, 0 cw, 50k out)
            db.execute("INSERT INTO execution_usage VALUES (?,?,?,?,?,?,?)",
                       (e_legacy, room, members["Claude"], 100_000, 400_000, 0, 50_000))
        init_database(self.database, seed=False)
        with closing(connect_db(self.database)) as db:
            columns = [row[1] for row in db.execute("PRAGMA table_info(execution_usage)")]
            self.assertEqual(columns[-3:], ["protocol_prompt_chars", "protocol_skill_chars", "llm_steps"])
            self.assertEqual(tuple(db.execute("SELECT input,cache_read,output,llm_steps FROM execution_usage WHERE execution_id=?",
                                              (e_legacy,)).fetchone()), (100_000, 400_000, 50_000, 0))

        # Flush HTTP read pool so slots pick up the rebuilt table schema cleanly.
        for idx, slot in enumerate(list(self.server.http_read_connections.slots)):
            if slot is not None:
                slot.close()
                self.server.http_read_connections.slots[idx] = None

        # 2) Dispatch a new member execution via HTTP API and report usage with protocol_prompt_chars, protocol_skill_chars, llm_steps.
        FreeRoomTests.say(self, "请 Codex 执行", to=["Codex"])
        status, reserved = self.reserve_for("Codex")
        self.assertEqual(status, 200, reserved)
        exec_id = reserved["id"]
        with closing(connect_db(self.database)) as db, db:
            db.execute("UPDATE member_executions SET created_at=?,finished_at=?,model='gpt-6.2-astra' WHERE id=?",
                       (t2, t2 + 20, exec_id))

        # Report usage via HTTP API into the table migrated at startup.
        status, usage_resp = self.request(f"{self.path}/executions/{exec_id}", {
            "action": "usage",
            "account": "Codex",
            "turn": {"input": 100_000, "cache_read": 300_000, "cache_write": 0, "output": 50_000},
            "protocol_prompt_chars": 2500,
            "protocol_skill_chars": 5000,
            "llm_steps": 4,
        }, self.owner)
        self.assertEqual(status, 200, usage_resp)

        # Transfer host role from Claude to Codex AFTER t2 + 100, so e_legacy (at t1) stays host and exec_id (at t2) stays non-host.
        with patch("backend.server.time.time", return_value=t2 + 100), \
             patch("backend.free_room.time.time", return_value=t2 + 100):
            status, _ = self.request(f"{self.path}/members/{self.member_id('Codex')}", {"action": "role", "role": "host"}, self.owner)
            self.assertEqual(status, 200)

        with tempfile.TemporaryDirectory() as home_dir:
            home = Path(home_dir)
            (home / "pricing.json").write_text(json.dumps({
                "models": {
                    "claude-opus-5-5": {"input": 4.0, "output": 20.0, "cache_read": 0.2, "cache_write": 5.0},
                    "gpt-6.2-astra": {"input": 8.0, "output": 40.0, "cache_read": 0.4, "cache_write": 10.0},
                }
            }), encoding="utf-8")
            old_home = self.server.service_home
            self.server.service_home = home
            self.server.analytics_cache.clear()
            try:
                with patch("backend.server.time.time", return_value=now):
                    report = self.report("&range=7d")
                usage = report["usage_statistics"]
                summary = usage["summary"]
                overhead = usage["overhead"]

                # Summary totals:
                # e_legacy (Claude, host at t1): 550k tokens, cost = (100k*4 + 400k*0.2 + 50k*20)/1M = (0.4 + 0.08 + 1.0) = 1.48
                # exec_id (Codex, member at t2): 450k tokens, cost = (100k*8 + 300k*0.4 + 50k*40)/1M = (0.8 + 0.12 + 2.0) = 2.92
                # Total = 1,000,000 tokens, cost = 4.40
                self.assertEqual(summary["total_tokens"], 1_000_000)
                self.assertAlmostEqual(summary["cost_usd"], 4.40)

                # Host exact overhead: only e_legacy (Claude was host at t1; Codex only became host at t2+100)
                host_ov = overhead["host"]
                self.assertEqual(host_ov["requests"], 1)
                self.assertEqual(host_ov["covered_requests"], 1)
                self.assertEqual(host_ov["total_tokens"], 550_000)
                self.assertAlmostEqual(host_ov["cost_usd"], 1.48)
                self.assertAlmostEqual(host_ov["token_share"], 0.55)
                self.assertAlmostEqual(host_ov["cost_share"], 1.48 / 4.40)

                # Protocol estimated overhead: isolates historical e_legacy (measured_requests=1 out of covered_requests=2)
                proto_ov = overhead["protocol_estimated"]
                self.assertEqual(proto_ov["covered_requests"], 2)
                self.assertEqual(proto_ov["measured_requests"], 1)
                self.assertEqual(proto_ov["prompt_chars"], 2500)
                self.assertEqual(proto_ov["skill_chars"], 5000)
                # injected = round(7500 / 2.5) = 3000; replay = 3000 * 4 = 12000 (capped by denom 400000)
                self.assertEqual(proto_ov["estimated_injected_tokens"], 3000)
                self.assertEqual(proto_ov["estimated_replay_tokens"], 12000)
                # exec_id input mix: inp 100k / 400k = 0.25, cr 300k / 400k = 0.75 -> eff_rate = 0.25*8 + 0.75*0.4 = 2.3 USD/M
                # est_cost = 12000 * 2.3 / 1_000_000 = 0.0276
                self.assertAlmostEqual(proto_ov["estimated_cost_usd"], 0.0276)
                self.assertAlmostEqual(proto_ov["token_share"], 12000 / 1_000_000)
                self.assertAlmostEqual(proto_ov["cost_share"], 0.0276 / 4.40)
            finally:
                self.server.service_home = old_home
