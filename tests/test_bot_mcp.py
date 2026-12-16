"""Exercise the Bot MCP route through the real local HTTP and SQLite paths."""

import base64
import hashlib
import json
import tempfile
import threading
import time
import unittest
import uuid
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from backend.bot_mcp import MAX_IMAGE_BYTES, PROACTIVE_PER_HOUR
from backend.server import DiscussionServer, attachment_path, connect_db, init_database


@contextmanager
def serve(database, home):
    """Run an isolated instance of the room service."""
    with DiscussionServer(("127.0.0.1", 0), database, local_launch=True) as server:
        server.service_home = home
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


class BotClient:
    """Use a separate credential for each bot and for the room owner."""

    def __init__(self, base):
        self.base = base
        self.owner = uuid.uuid4().hex

    def request(self, path, body=None, *, method=None, headers=None):
        request = Request(self.base + path, json.dumps(body).encode() if body is not None else None,
                          {"Content-Type": "application/json", **(headers or {})}, method=method)
        try:
            response = urlopen(request, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else None

    def room(self, path, body=None, **kwargs):
        return self.request(f"/api/rooms{path}", body, headers={"X-Discussion-Token": self.owner}, **kwargs)

    def rpc(self, method, params=None, *, bot="moss", token="mcp-moss"):
        return self.request(f"/api/bot-mcp/{bot}", {"jsonrpc": "2.0", "id": 1, "method": method,
            "params": params or {}}, headers={"Authorization": f"Bearer {token}"})

    def tool(self, name, **arguments):
        status, response = self.rpc("tools/call", {"name": f"codiscuss_{name}", "arguments": arguments})
        assert status == 200, response
        return response["result"]

    def create(self, bot="moss", **metadata):
        status, room = self.room("", {"title": "Moss", "host": "Grok-Moss", "system_kind": "steward_bot",
            "members": [{"name": "Grok-Moss", "token": uuid.uuid4().hex, "adapter": "grok_bot"}],
            "external_bot": {"bot_id": bot, "adapter": "grok_bot", "display_name": "Moss",
                             "external_url": "https://grok.com/", **metadata}})
        assert status == 201, room
        return room

    def prompt(self, room_id, text, to=None):
        status, result = self.room(f"/{room_id}/messages", {
            "author": "用户", "text": text, "submission_id": uuid.uuid4().hex, **({"to": to} if to else {})})
        assert status == 201, result
        return result["message"]["id"]

    def start(self, room_id, text="问 Moss"):
        message_id = self.prompt(room_id, text)
        execution, ticket = self.claim_bot(room_id)
        return execution["id"], ticket, message_id

    def claim_bot(self, room_id):
        """Claim a pending Bot request and issue a fresh ticket for it."""
        members = self.room(f"/{room_id}")[1]["free"]["members"]
        member = members[0]["id"]
        status, execution = self.room(f"/{room_id}/executions", {"member_id": member, "client_id": uuid.uuid4().hex})
        assert status in (200, 201), execution
        ticket = uuid.uuid4().hex
        status, result = self.room(f"/{room_id}/executions/{execution['id']}", {"action": "bot-ticket",
            "request_id": execution["requests"][0]["id"], "ticket_hash": hashlib.sha256(ticket.encode()).hexdigest()})
        assert status == 200, result
        return execution, ticket


def write_attachment(database, room_id, message_id, name, mime, data, *, private=False, position=0):
    identifier = uuid.uuid4().hex
    path = attachment_path(database, {"id": identifier})
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(data)
    with closing(connect_db(database)) as connection, connection:
        connection.execute("""INSERT INTO attachments(id,room_id,message_id,private_scope,position,file_name,content_type,
            size,sha256,actor,submission_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,'用户',?,'now')""",
                           (identifier, room_id, message_id, int(private), position, name, mime,
                            len(data), hashlib.sha256(data).hexdigest(), identifier))
    return identifier



class BotMCPTests(unittest.TestCase):
    def setUp(self):
        self.resources = ExitStack()
        self.addCleanup(self.resources.close)
        tmp_path = Path(self.resources.enter_context(tempfile.TemporaryDirectory()))
        database = tmp_path / "moss.sqlite3"
        home = tmp_path / "service"
        settings = home / "notify" / "moss-bots.json"
        settings.parent.mkdir(parents=True)
        settings.write_text(json.dumps({bot: {"mcp_token": f"mcp-{bot}"} for bot in ("moss", "other")}))
        init_database(database, seed=False)
        self.local = database, home
        self.host_token = uuid.uuid4().hex

    def _start_client(self):
        return BotClient(self.resources.enter_context(serve(*self.local)))

    def test_handshake_and_tools(self):
        client = self._start_client()
        for version in ("2025-11-25", "2025-03-26"):
            status, response = client.rpc("initialize", {"protocolVersion": version})
            self.assertEqual(status, 200)
            self.assertEqual(response["result"]["protocolVersion"], version)
        headers = {"Authorization": "Bearer mcp-moss"}
        path = "/api/bot-mcp/moss"
        self.assertEqual(client.request(path, {"jsonrpc": "2.0", "method": "notifications/initialized"}, headers=headers), (202, None))
        self.assertEqual(client.request(path, headers=headers)[0], 405)
        self.assertEqual(client.request(path, method="DELETE", headers=headers), (204, None))
        tools = {item["name"]: item for item in client.rpc("tools/list")[1]["result"]["tools"]}
        self.assertTrue({"codiscuss_read_context", "codiscuss_report_progress", "codiscuss_submit_answer",
                         "codiscuss_read_attachment", "codiscuss_post_proactive", "codiscuss_upload_attachment",
                         "codiscuss_list_rooms", "codiscuss_room_view", "codiscuss_room_ask", "codiscuss_room_reply",
                         "codiscuss_message_view", "codiscuss_message_list", "codiscuss_task_view",
                         "codiscuss_decline_requests"}.issubset(tools))
        self.assertEqual(tools["codiscuss_post_proactive"]["inputSchema"]["required"], ["text"])
        self.assertEqual(client.rpc("ping")[1]["result"], {})

    def test_later_unversioned_progress_preserves_current_routine(self):
        import subprocess
        from backend.bot_guide import PROMPT_VERSION

        client = self._start_client()
        room = client.create()["id"]
        home = self.local[1]
        settings = home / "notify" / "moss-bots.json"
        bots = json.loads(settings.read_bytes())
        bots["moss"].update(bot_id="moss", room_id=room, adapter="grok_bot")
        settings.write_text(json.dumps(bots), encoding="utf-8")
        _, ticket, _ = client.start(room)
        for fields in ({"prompt_version": PROMPT_VERSION}, {}):
            result = client.tool("report_progress", ticket=ticket, text="working", **fields)
            self.assertTrue(result["structuredContent"]["ok"])
        version = home / "notify" / "moss-bot-health" / "moss.version.json"
        self.assertEqual(json.loads(version.read_bytes()), PROMPT_VERSION)
        script = ("import { list_moss_bots } from './runner/moss_bots.mjs';"
                  "console.log(JSON.stringify(list_moss_bots(process.argv[1])[0].prompt_outdated))")
        outdated = subprocess.check_output(["node", "--input-type=module", "-e", script, str(home)],
                                           cwd=Path(__file__).resolve().parents[1])
        self.assertIs(json.loads(outdated), False)

    def test_bot_manages_its_window_schedules_only_for_the_owner(self):
        client = self._start_client()
        room = client.create()["id"]
        settings = self.local[1] / "notify" / "moss-bots.json"
        config = json.loads(settings.read_bytes())
        owner_item = {"id": "owner", "title": "", "prompt": "Owner report", "enabled": True, "schedule": {"at": "08:00"}}
        config["moss"].update(room_id=room, enabled=True, schedules=[owner_item])
        settings.write_text(json.dumps(config), encoding="utf-8")
        _, ticket, message_id = client.start(room, "每天 9 点给我日报")
        (self.local[1] / "launch-settings.json").write_text('{"schedule_timezone":"Asia/Shanghai"}', encoding="utf-8")
        listed = client.tool("schedule_list", ticket=ticket)["structuredContent"]
        self.assertTrue(listed["can_change"])
        self.assertEqual(listed["timezone"], "Asia/Shanghai")
        self.assertRegex(listed["current_time"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$")
        self.assertEqual(listed["schedules"][0]["created_by"], "user")
        add = {"title": "AI 日报", "prompt": "汇总 AI 热点", "at": "09:00", "weekdays": [5, 1, 1]}
        self.assertTrue(client.tool("schedule_add", ticket=ticket, **(add | {"at": "25:00"}))["isError"])
        made = client.tool("schedule_add", ticket=ticket, **add)["structuredContent"]["schedule"]
        self.assertEqual((made["created_by"], made["source_message_id"], made["schedule"]),
                         ("bot", message_id, {"at": "09:00", "weekdays": [1, 5]}))
        again = client.tool("schedule_add", ticket=ticket, **add)["structuredContent"]
        self.assertEqual(again["timezone"], "Asia/Shanghai")
        self.assertEqual((again["duplicate"], again["schedule"]["id"]), (True, made["id"]))
        changed = client.tool("schedule_update", ticket=ticket, schedule_id=made["id"], at="10:30", weekdays=[])
        self.assertEqual(changed["structuredContent"]["timezone"], "Asia/Shanghai")
        self.assertEqual(changed["structuredContent"]["schedule"]["schedule"], {"at": "10:30"})
        for call in (lambda: client.tool("schedule_update", ticket=ticket, schedule_id="owner", prompt="Other"),
                     lambda: client.tool("schedule_update", ticket=ticket, schedule_id="owner", enabled=True),
                     lambda: client.tool("schedule_remove", ticket=ticket, schedule_id="owner")):
            self.assertEqual(call()["content"][0]["text"], "owner_schedule_can_only_be_paused")
        paused = client.tool("schedule_update", ticket=ticket, schedule_id="owner", enabled=False)["structuredContent"]
        self.assertEqual((paused["schedule"]["enabled"], paused["schedule"]["prompt"]), (False, "Owner report"))
        for number in range(7):
            client.tool("schedule_add", ticket=ticket, prompt=f"task {number}", at="07:00")
        self.assertEqual(client.tool("schedule_add", ticket=ticket, prompt="ninth", at="07:00")["content"][0]["text"],
                         "too_many_schedules")
        self.assertTrue(client.tool("schedule_remove", ticket=ticket, schedule_id=made["id"])["structuredContent"]["ok"])
        saved = json.loads(settings.read_bytes())
        self.assertEqual(saved["moss"]["mcp_token"], "mcp-moss")
        self.assertEqual(saved["other"], config["other"])
        self.assertEqual(len(saved["moss"]["schedules"]), 8)
        client.tool("submit_answer", ticket=ticket, answer="已建好")
        trigger = {"author": "用户", "text": "建更多定时任务", "steward_scheduled": True, "duty_id": "owner",
                   "deliver": "window", "submission_id": "moss-bot-schedule-" + "a" * 64}
        for refused in ({**trigger, "deliver": "channel"}, {"author": "用户", "text": "x", "steward_proactive": True,
                                                            "submission_id": uuid.uuid4().hex}):
            self.assertIn(client.room(f"/{room}/messages", refused)[0], (400, 403))
        status, posted = client.room(f"/{room}/messages", trigger)
        self.assertEqual(status, 201)
        # The run shows as the program's dashed scheduled event, carrying only the schedule's own prompt.
        message = posted["message"]
        self.assertEqual((message["author"], message["source"], message["texts"]["template"]), ("系统", "system", "steward_scheduled"))
        self.assertEqual(message["texts"]["text"]["params"]["events"], "建更多定时任务")
        self.assertNotIn("External", message["text"])
        execution, scheduled = client.claim_bot(room)
        self.assertEqual(execution["requests"][0]["message_id"], message["id"])
        self.assertFalse(client.tool("schedule_list", ticket=scheduled)["structuredContent"]["can_change"])
        for name, args in (("schedule_add", {"prompt": "more", "at": "06:00"}),
                           ("schedule_update", {"schedule_id": "owner", "enabled": False}),
                           ("schedule_remove", {"schedule_id": saved["moss"]["schedules"][1]["id"]})):
            self.assertEqual(client.tool(name, ticket=scheduled, **args)["content"][0]["text"],
                             "schedule_change_needs_owner_request")
        self.assertEqual(json.loads(settings.read_bytes()), saved)
        answered = client.tool("submit_answer", ticket=scheduled, answer="喵")
        self.assertTrue(answered["structuredContent"]["ok"], answered)

    def test_guide_progress_and_observed_version(self):
        from backend import bot_guide

        client = self._start_client()
        room = client.create()["id"]
        self.assertEqual(client.rpc("initialize")[1]["result"]["instructions"], bot_guide.initialize_instructions())
        tools = client.rpc("tools/list")[1]["result"]["tools"]
        read = {"guide", "read_context", "read_attachment", "list_rooms", "room_view", "message_view",
                "message_list", "task_view", "room_reply", "schedule_list", "upload_attachment"}
        for tool in tools:
            self.assertEqual(tool["annotations"], {"readOnlyHint": tool["name"].removeprefix("codiscuss_") in read,
                                                   "destructiveHint": tool["name"] == "codiscuss_schedule_remove"})
        settings = self.local[1] / "notify" / "moss-bots.json"
        config = json.loads(settings.read_bytes())
        config["moss"]["custom_prompt"] = "owner preference"
        settings.write_text(json.dumps(config), encoding="utf-8")
        version = settings.parent / "moss-bot-health" / "moss.version.json"
        full_task = "x" * 9000 + " final requirement"
        _, ticket, message_id = client.start(room, full_task)
        message = client.tool("message_view", ticket=ticket, message_id=message_id)["structuredContent"]["message"]
        self.assertEqual(message["text"], full_task)
        self.assertFalse(version.exists())
        self.assertTrue(client.tool("guide", ticket="wrong")["isError"])
        self.assertTrue(client.tool("guide", ticket=ticket, topic="unknown")["isError"])
        for topic in bot_guide.TOPICS:
            self.assertEqual(client.tool("guide", ticket=ticket, topic=topic)["structuredContent"],
                             bot_guide.guide_payload(topic, "owner preference"))
        self.assertTrue(client.tool("report_progress", ticket=ticket, text="work", prompt_version=True)["isError"])
        first = client.tool("report_progress", ticket=ticket, text="work")["structuredContent"]
        self.assertEqual(first["text"], bot_guide.guide_payload(custom_prompt="owner preference")["text"])
        self.assertEqual(first["prompt_version"], bot_guide.PROMPT_VERSION)
        self.assertEqual(json.loads(version.read_bytes()), 1)
        next_update = client.tool("report_progress", ticket=ticket, text="next", prompt_version=2)["structuredContent"]
        self.assertNotIn("text", next_update)
        self.assertEqual(json.loads(version.read_bytes()), 2)
        client.tool("submit_answer", ticket=ticket, answer="done")
        self.assertEqual(json.loads(version.read_bytes()), 2)
        self.assertTrue(client.tool("guide", ticket=ticket)["isError"])
        _, other, _ = client.start(room)
        client.tool("submit_answer", ticket=other, answer="legacy")
        self.assertEqual(json.loads(version.read_bytes()), 1)

    def test_bot_window_replies_and_continues_across_two_project_rooms_without_membership(self):
        client = self._start_client()
        source = client.create()["id"]
        target, next_room = [self._project_room(client, title) for title in ("Target", "Next")]
        hidden = client.create(bot="other")["id"]
        target_message = client.prompt(target, "readable target message")
        hidden_message = client.prompt(hidden, "ungranted message")
        host = next(row for row in client.room(f"/{target}")[1]["free"]["members"] if row["role"] == "host")
        self._answer_host(client, target, host, "finished earlier task")
        _, ticket, _ = client.start(source, "Look up Target and ask the host")
        rooms = client.tool("list_rooms", ticket=ticket)["structuredContent"]["rooms"]
        self.assertEqual({room["id"] for room in rooms}, {target, next_room})
        message = client.tool("message_view", ticket=ticket, room_id=target, message_id=target_message)
        self.assertEqual(message["structuredContent"]["message"]["text"], "readable target message")
        denied = client.tool("message_view", ticket=ticket, room_id=hidden, message_id=hidden_message)
        self.assertTrue(denied["isError"])
        denied = client.tool("room_ask", ticket=ticket, room_id=hidden, text="Blocked", submission_id="window-ask-hidden")
        self.assertTrue(denied["isError"])
        ask = client.tool("room_ask", ticket=ticket, room_id=target, text="Confirm Target status", submission_id="window-ask-1")
        receipt_id = ask["structuredContent"]["receipt_id"]
        again = client.tool("room_ask", ticket=ticket, room_id=target, text="Confirm Target status", submission_id="window-ask-1")
        self.assertEqual((again["structuredContent"]["receipt_id"], again["structuredContent"]["duplicate"]), (receipt_id, True))
        pending = client.tool("room_reply", ticket=ticket, receipt_id=receipt_id)["structuredContent"]
        self.assertEqual(pending["state"], "delivered")
        self.assertTrue(client.tool("submit_answer", ticket=ticket, answer="Asked Target")["structuredContent"]["ok"])
        self._answer_host(client, target, host, "Target status confirmed")
        card = client.room(f"/{source}/messages/{receipt_id}")[1]
        self.assertEqual((card["relay_report_state"], card["relay_report_summary"]), ("completed", "Target status confirmed"))
        followup, followup_ticket = client.claim_bot(source)
        self.assertEqual([(row["purpose"], row["message_id"]) for row in followup["requests"]], [("notice", receipt_id)])
        reply = client.tool("room_reply", ticket=followup_ticket, receipt_id=receipt_id)["structuredContent"]
        self.assertEqual((reply["state"], reply["message"]["text"]), ("completed", "Target status confirmed"))
        second = client.tool("room_ask", ticket=followup_ticket, room_id=next_room,
                             text="Target confirmed. What is next?", submission_id="window-ask-2")["structuredContent"]["receipt_id"]
        result = client.tool("submit_answer", ticket=followup_ticket, answer=reply["message"]["text"])
        self.assertEqual(result["structuredContent"]["execution_id"], followup["id"])
        next_host = client.room(f"/{next_room}")[1]["free"]["members"][0]
        self._reply_host_relay(client, next_room, next_host, source, "Next status confirmed")
        _, next_ticket = client.claim_bot(source)
        reply = client.tool("room_reply", ticket=next_ticket, receipt_id=second)["structuredContent"]
        self.assertEqual(reply["message"]["text"], "Next status confirmed")
        history = client.tool("message_list", ticket=next_ticket, room_id=next_room, author="Claude",
                              query="Next status confirmed")["structuredContent"]["messages"]
        self.assertEqual([row["id"] for row in history], [reply["message"]["id"]])

    def test_bot_window_cannot_create_rooms_or_bypass_moss_send_setting(self):
        client = self._start_client()
        source, target = client.create()["id"], self._project_room(client, "Project")
        _, ticket, _ = client.start(source)
        self.assertTrue(client.tool("create_room", ticket=ticket, title="Not permitted")["isError"])
        settings = self.local[1] / "launch-settings.json"
        settings.write_text(json.dumps({"steward": {"create_rooms": False}}), encoding="utf-8")
        self.assertEqual(client.tool("list_rooms", ticket=ticket)["structuredContent"]["rooms"][0]["id"], target)
        denied = client.tool("room_ask", ticket=ticket, room_id=target, text="Blocked", submission_id="disabled")
        self.assertTrue(denied["isError"])
        self.assertEqual(client.room(f"/{target}/messages")[1]["messages"], [])
        status, _ = client.room(f"/{target}/members", {
            "name": "Grok-Test", "adapter": "grok_bot", "token": uuid.uuid4().hex, "bot_id": "moss"})
        self.assertEqual(status, 400)

    def _project_room(self, client, title):
        status, room = client.room("", {"title": title, "host": "Claude",
            "members": [{"name": "Claude", "token": self.host_token, "adapter": "claude"}]})
        self.assertEqual(status, 201, room)
        return room["id"]

    def _answer_host(self, client, room, host, answer):
        status, execution = client.room(f"/{room}/executions", {"member_id": host["id"], "client_id": uuid.uuid4().hex})
        self.assertIn(status, (200, 201), execution)
        response = client.request(f"/api/rooms/{room}/messages", {"author": "Claude", "text": answer,
            "execution_id": execution["id"], "submission_id": uuid.uuid4().hex},
            headers={"X-Discussion-Token": self.host_token})
        self.assertEqual(response[0], 201, response)

    def _reply_host_relay(self, client, room, host, target, answer):
        status, execution = client.room(f"/{room}/executions", {"member_id": host["id"], "client_id": uuid.uuid4().hex})
        self.assertIn(status, (200, 201), execution)
        response = client.request(f"/api/rooms/{room}/host-room-post", {
            "target_room_id": target, "text": answer, "execution_id": execution["id"],
            "reply_to": execution["requests"][0]["message_id"], "submission_id": uuid.uuid4().hex,
        }, headers={"X-Discussion-Token": client.owner, "X-Acting-Member-Token": self.host_token})
        self.assertEqual(response[0], 200, response)

    def test_requires_separate_bot_credentials(self):
        client = self._start_client()
        self.assertEqual(client.rpc("tools/list", token=client.owner)[0], 401)
        self.assertEqual(client.rpc("tools/list", bot="other", token="mcp-moss")[0], 401)
        self.assertEqual(client.request("/api/bot-mcp/moss", {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                              headers={"Authorization": "Bearer mcp-moss", "Origin": "https://untrusted.invalid"})[0], 403)

    def test_window_projection_rename_and_archive(self):
        client = self._start_client()
        avatar = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
        room = client.create(avatar=avatar)
        room_id = room["id"]
        self.assertEqual(room["system_kind"], "steward_bot")
        self.assertEqual(room["external_bot"]["avatar"], avatar)
        self.assertEqual(client.room(f"/{room_id}")[1]["external_bot"], room["external_bot"])
        listing = client.request("/api/rooms")[1]["rooms"]
        self.assertEqual(next(item for item in listing if item["id"] == room_id)["external_bot"], room["external_bot"])
        endpoint = f"/{room_id}/external-bot"
        projected = client.room(endpoint, {"display_name": "New Moss"})[1]["external_bot"]
        self.assertEqual((projected["display_name"], projected["avatar"]), ("New Moss", avatar))
        for invalid in ("https://example.invalid/avatar.png", "data:image/png;base64," + "A" * 60000, None):
            self.assertEqual(client.room(endpoint, {"avatar": invalid})[0], 400)
        self.assertEqual(client.room(f"/{room_id}")[1]["external_bot"], projected)
        self.assertEqual(client.room(endpoint, {"avatar": ""})[1]["external_bot"]["avatar"], "")
        self.assertEqual(next(item for item in client.request("/api/rooms")[1]["rooms"] if item["id"] == room_id)["external_bot"]["avatar"], "")
        self.assertEqual(client.room(f"/{room_id}/archive", {"actor": "用户"})[0], 200)
        self.assertIs(client.room(f"/{room_id}")[1]["archived"], True)

    def test_bot_display_name_labels_the_member_and_its_existing_answers(self):
        client = self._start_client()
        room = client.create(display_name="原名")
        room_id = room["id"]
        member = room["free"]["members"][0]
        self.assertEqual(member["name"], "Grok-Moss")
        self.assertEqual(room["labels"][member["name"]], "原名")

        _, ticket, _ = client.start(room_id)
        message_id = client.tool("submit_answer", ticket=ticket, answer="完成")["structuredContent"]["message_id"]
        message_path = f"/{room_id}/messages/{message_id}"
        self.assertEqual(client.room(message_path)[1]["author_label"], "原名")

        self.assertEqual(client.room(f"/{room_id}/external-bot", {"display_name": "新名称"})[0], 200)
        updated = client.room(f"/{room_id}")[1]
        self.assertTrue(updated["labels"][member["name"]] == updated["external_bot"]["display_name"] == updated["title"] == "新名称")
        self.assertEqual(updated["free"]["members"][0]["id"], member["id"])
        message = client.room(message_path)[1]
        self.assertEqual((message["author"], message["author_label"]), (member["name"], "新名称"))

    def test_steward_delegation_returns_mcp_answer_on_original_card(self):
        client = self._start_client()
        bot = client.create()
        source_token = uuid.uuid4().hex
        _, parent = client.room("", {"title": "Steward", "host": "Codex", "system_kind": "steward",
            "members": [{"name": "Codex", "token": source_token, "access": "runner"}]})
        parent_id = parent["id"]
        client.prompt(parent_id, "请把摘要任务委托给 Moss。")
        _, turn = client.room(f"/{parent_id}/executions", {"member_id": parent["free"]["members"][0]["id"],
                                                           "client_id": uuid.uuid4().hex})
        def delegate(**patch):
            return client.request(f"/api/rooms/{parent_id}/host-room-post", {"target_room_id": bot["id"],
                "execution_id": turn["id"], "submission_id": "delegate-one", "text": "请总结。", **patch},
                headers={"X-Discussion-Token": client.owner, "X-Acting-Member-Token": source_token})
        for denied in ({"execution_id": None}, {"expect": "none"}, {"interrupt": True}):
            self.assertEqual(delegate(**denied)[0], 403)
        status, sent = delegate()
        self.assertEqual(status, 200, sent)
        root = sent["message"]["id"]
        _, task = client.room(f"/{bot['id']}/executions", {"member_id": bot["free"]["members"][0]["id"],
                                                           "client_id": uuid.uuid4().hex})
        ticket = uuid.uuid4().hex
        self.assertEqual(task["requests"][0]["message_id"], root)
        self.assertEqual(client.room(f"/{bot['id']}/executions/{task['id']}", {"action": "bot-ticket",
            "request_id": task["requests"][0]["id"], "ticket_hash": hashlib.sha256(ticket.encode()).hexdigest()})[0], 200)
        receipt = client.tool("submit_answer", ticket=ticket, answer="摘要已完成")["structuredContent"]
        cards = [m for m in client.room(f"/{parent_id}/messages")[1]["messages"] if m.get("relay_sent_message_id") == root]
        self.assertEqual(len(cards), 1)
        self.assertEqual((cards[0]["relay_report_state"], cards[0]["relay_report_message_id"],
                cards[0]["relay_report_summary"]), ("completed", receipt["message_id"], "摘要已完成"))

    def test_other_room_hosts_cannot_delegate_to_bot(self):
        client = self._start_client()
        bot = client.create()
        for source_kind in ("steward_private", "steward_group", ""):
            with self.subTest(kind=source_kind):
                token = uuid.uuid4().hex
                payload = {"title": "Source", "host": "Codex", "system_kind": source_kind,
                           "members": [{"name": "Codex", "token": token, "access": "runner"}]}
                if source_kind == "steward_group":
                    payload["window"] = {"channel": "qq", "chat_id": "qa"}
                status, source = client.room("", payload)
                self.assertEqual(status, 201, source)
                status, _ = client.request(f"/api/rooms/{source['id']}/host-room-post",
                    {"target_room_id": bot["id"], "submission_id": "no-delegation", "text": "请总结"},
                    headers={"X-Discussion-Token": client.owner, "X-Acting-Member-Token": token})
                self.assertEqual(status, 403)

    def test_answer_completes_and_replays_once(self):
        client = self._start_client()
        room_id = client.create()["id"]
        execution_id, ticket, _ = client.start(room_id)
        receipt = client.tool("submit_answer", ticket=ticket, answer="完成")["structuredContent"]
        self.assertEqual(receipt, {"ok": True, "message_id": receipt["message_id"], "execution_id": execution_id, "duplicate": False})
        self.assertEqual(client.tool("submit_answer", ticket=ticket, answer="完成")["structuredContent"], {**receipt, "duplicate": True})
        self.assertTrue(client.tool("submit_answer", ticket=ticket, answer="其他答案")["isError"])
        execution = client.room(f"/{room_id}/executions/{execution_id}")[1]
        self.assertEqual(execution["status"], "completed")
        self.assertEqual(execution["bot_ticket"]["status"], "completed")
        messages = client.room(f"/{room_id}/messages")[1]["messages"]
        self.assertEqual([item["id"] for item in messages if item["text"] == "完成"], [receipt["message_id"]])

    def test_upload_binds_only_ticket_files_and_replays_answer(self):
        local = self.local
        client = self._start_client()
        room = client.create()["id"]
        _, ticket, msg = client.start(room)
        fields = dict(ticket=ticket, file_name="report.txt", content_type="text/plain", data_base64="b2s=")
        upload = lambda **patch: client.tool("upload_attachment", **{**fields, **patch})
        for patch in ({"ticket": "wrong"}, {"data_base64": "!@#"}, {"data_base64": ""},
                      {"file_name": "../bad.txt"}):
            self.assertTrue(upload(**patch)["isError"])
        first = upload()["structuredContent"]
        self.assertEqual(first, upload()["structuredContent"])
        self.assertEqual(first["placeholder"], "[文件 #1]")
        gif = upload(file_name="image.gif", content_type="image/gif",
                     data_base64="R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")["structuredContent"]
        prior = write_attachment(local[0], room, msg, "other.txt", "text/plain", b"other")
        self.assertTrue(client.tool("submit_answer", ticket=ticket, answer="other", attachment_ids=[prior])["isError"])
        args = dict(ticket=ticket, answer="图见 " + gif["placeholder"], attachment_ids=[gif["attachment_id"], first["attachment_id"]])
        result = client.tool("submit_answer", **args)["structuredContent"]
        message = client.room(f"/{room}/messages/{result['message_id']}")[1]
        self.assertEqual(message["text"], "图见 [图片 #2]\n[文件 #3]")
        self.assertEqual([a["id"] for a in message["attachments"]], args["attachment_ids"])
        self.assertTrue(client.tool("submit_answer", **args)["structuredContent"]["duplicate"])
        self.assertTrue(client.tool("submit_answer", **{**args, "attachment_ids": []})["isError"])
        self.assertTrue(upload()["isError"])

    def test_upload_download_and_read_general_files(self):
        client = self._start_client()
        room = client.create()["id"]
        _, ticket, _ = client.start(room)
        html = b'<!doctype html><button onclick="this.textContent=2">1</button>' + b" " * (200 * 1024)
        files = [("demo.htm", "text/html", html), ("notes.md", "text/markdown", b"# Note"),
                 ("result.json", "application/json", b'{"ok":true}'), ("plot.py", "application/octet-stream", b"print(42)"),
                 ("data.csv", "text/csv", b"a,b"), ("bundle.zip", "application/zip", b"PK\x03\x04\x00"),
                 ("one.svg", "image/svg+xml", b'<svg xmlns="http://www.w3.org/2000/svg"/>'),
                 ("doc.pdf", "application/pdf", b"%PDF-1.7"), ("raw.bin", "text/html", b"\x00\xff")]
        def upload(name, mime, data):
            return client.tool("upload_attachment", ticket=ticket, file_name=name, content_type=mime,
                               data_base64=base64.b64encode(data).decode())
        ids = [upload(*file)["structuredContent"]["attachment_id"] for file in files]
        self.assertIn("attachment_id", upload("full.bin", "application/octet-stream",
                                              b"x" * (3 * 1024 ** 2))["structuredContent"])
        with patch("backend.server.attachment_limit_mib", return_value=1):
            self.assertTrue(upload("large.html", "text/html", b"x" * (1024 ** 2 + 1))["isError"])
        self.assertTrue(upload("over.bin", "application/octet-stream", b"x" * (3 * 1024 ** 2 + 1))["isError"])
        receipt = client.tool("submit_answer", ticket=ticket, answer="Files", attachment_ids=ids)["structuredContent"]
        message = client.room(f"/{room}/messages/{receipt['message_id']}")[1]
        for item, (_, _, data) in zip(message["attachments"], files):
            request = Request(client.base + item["url"], headers={"X-Discussion-Token": client.owner})
            with urlopen(request) as response:
                self.assertEqual(response.read(), data)
                self.assertEqual(response.headers["X-Content-Type-Options"], "nosniff")
                self.assertIn("sandbox", response.headers["Content-Security-Policy"])
                if item["file_name"] in ("demo.htm", "raw.bin"):
                    self.assertEqual(response.headers.get_content_type(), "application/octet-stream")
                    self.assertEqual(response.headers.get_content_disposition(), "attachment")
        _, next_ticket, _ = client.start(room)
        for identifier, (_, _, data) in zip(ids[:5], files[:5]):
            read = client.tool("read_attachment", ticket=next_ticket, attachment_id=identifier, limit=256)
            self.assertEqual(read["structuredContent"]["text"].encode(), data[:256])

    def test_missing_registered_thumbnail_uses_original(self):
        local = self.local
        client = self._start_client()
        room = client.create()["id"]
        _, ticket, message = client.start(room)
        identifier = write_attachment(local[0], room, message, "large.bmp", "image/bmp", b"x" * (MAX_IMAGE_BYTES + 1))
        with closing(connect_db(local[0])) as db, db:
            db.execute("UPDATE attachments SET thumbnail_type='image/webp' WHERE id=?", (identifier,))
        preview = bytes.fromhex("ffd8ff")
        with patch("backend.server.resize_bot_image", return_value=preview) as resize:
            block = client.tool("read_attachment", ticket=ticket, attachment_id=identifier)["content"][0]
        resize.assert_called_once_with(attachment_path(local[0], {"id": identifier}), MAX_IMAGE_BYTES + 1)
        self.assertEqual(block["mimeType"], "image/jpeg")
        self.assertEqual(base64.b64decode(block["data"]), preview)

    def test_proactive_idempotency_precedes_throttle(self):
        client = self._start_client()
        client.create()
        args = dict(text="scheduled report", idempotency_key="daily/2026-12-08")
        first = client.tool("post_proactive", **args)["structuredContent"]
        self.assertEqual(client.tool("post_proactive", **args)["structuredContent"], {**first, "duplicate": True})
        self.assertTrue(client.tool("post_proactive", **{**args, "text": "different"})["isError"])

    def test_stopping_voids_ticket(self):
        local = self.local
        client = self._start_client()
        room_id = client.create()["id"]
        execution_id, ticket, _ = client.start(room_id)
        self.assertEqual(client.room(f"/{room_id}/stop", {})[0], 200)
        self.assertTrue(client.tool("submit_answer", ticket=ticket, answer="已经迟到")["isError"])
        with closing(connect_db(local[0])) as database, database:
            self.assertEqual(database.execute("SELECT status FROM bot_turn_tickets WHERE execution_id=?", (execution_id,)).fetchone()[0], "cancelled")
        self.assertNotIn("已经迟到", [item["text"] for item in client.room(f"/{room_id}/messages")[1]["messages"]])

    def test_failed_bot_accepts_late_answer_without_waking_itself(self):
        self._check_failed_bot_retry_policy(manual_retry=False)

    def test_failed_bot_can_be_retried_manually_without_waking_itself(self):
        self._check_failed_bot_retry_policy(manual_retry=True)

    def _check_failed_bot_retry_policy(self, manual_retry):
        client = self._start_client()
        room = client.create()
        room_id = room["id"]
        execution_id, ticket, message_id = client.start(room_id)
        execution_path = f"/{room_id}/executions/{execution_id}"
        reason = "Webhook not accepted" if manual_retry else "Waiting for callback timed out"
        self.assertEqual(client.room(execution_path, {"action": "fail", "reason": reason})[0], 200)
        free = client.room(f"/{room_id}")[1]["free"]
        self.assertFalse(free["failure_wakes"])
        self.assertEqual([message["id"] for message in client.room(f"/{room_id}/messages")[1]["messages"]], [message_id])
        if manual_retry:
            self.assertEqual(client.room(execution_path, {"action": "retry"})[0], 200)
            self.assertTrue(client.tool("submit_answer", ticket=ticket, answer="旧回传")["isError"])
            member_id = room["free"]["members"][0]["id"]
            status, retried = client.room(f"/{room_id}/executions", {"member_id": member_id, "client_id": uuid.uuid4().hex})
            self.assertIn(status, (200, 201))
            self.assertNotEqual(retried["id"], execution_id)
            self.assertEqual([item["message_id"] for item in retried["requests"]], [message_id])
        else:
            receipt = client.tool("submit_answer", ticket=ticket, answer="迟到的有效回答")["structuredContent"]
            self.assertEqual(receipt["execution_id"], execution_id)

    def test_context_cannot_cross_bindings_and_filters_withdrawn(self):
        local = self.local
        client = self._start_client()
        room_id = client.create()["id"]
        other_id = client.create("other")["id"]
        client.prompt(other_id, "private other room")
        old = client.prompt(room_id, "withdrawn")
        with closing(connect_db(local[0])) as database, database:
            database.execute("INSERT INTO message_withdrawals (message_id,kind,created_at) VALUES (?,?,?)", (old, "retracted", 1))
        _, ticket, latest = client.start(room_id, "visible")
        context = client.tool("read_context", ticket=ticket)["structuredContent"]["messages"]
        self.assertEqual([(item["id"], item["text"]) for item in context], [(latest, "visible")])
        args = {"ticket": ticket}
        self.assertTrue(client.rpc("tools/call", {"name": "codiscuss_read_context", "arguments": args},
                          bot="other", token="mcp-other")[1]["result"]["isError"])
        self.assertTrue(client.tool("read_context", ticket=ticket, room_id=other_id)["isError"])

    def test_bot_attachment_pages_images_and_limits_visibility(self):
        local = self.local
        client = self._start_client()
        room_id = client.create()["id"]
        _, ticket, message_id = client.start(room_id)
        database = local[0]
        text = "甲乙丙丁"
        file_id = write_attachment(database, room_id, message_id, "notes.txt", "text/plain", text.encode())
        image = base64.b64decode("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")
        image_id = write_attachment(database, room_id, message_id, "image.gif", "image/gif", image, position=1)
        oversized = write_attachment(database, room_id, message_id, "large.png", "image/png", b"x" * (MAX_IMAGE_BYTES + 1), position=2)
        private = write_attachment(database, room_id, message_id, "private.txt", "text/plain", b"secret", private=True, position=3)
        other = client.create("other")["id"]
        foreign = write_attachment(database, other, client.prompt(other, "hidden"), "other.txt", "text/plain", b"secret")
        visible = client.tool("read_context", ticket=ticket)["structuredContent"]["messages"][0]["attachments"]
        self.assertEqual(visible[0], {"id": file_id, "number": 1, "file_name": "notes.txt", "content_type": "text/plain", "size": len(text.encode())})
        self.assertEqual([item["id"] for item in visible], [file_id, image_id, oversized])
        first = client.tool("read_attachment", ticket=ticket, attachment_id=file_id, limit=5)["structuredContent"]
        self.assertEqual(first, {"text": "甲", "offset": 0, "next_offset": 3})
        rest = client.tool("read_attachment", ticket=ticket, attachment_id=file_id, offset=first["next_offset"])
        self.assertEqual(rest["structuredContent"], {"text": "乙丙丁", "offset": 3, "next_offset": None})
        result = client.tool("read_attachment", ticket=ticket, attachment_id=image_id)
        self.assertEqual(result["content"], [{"type": "image", "mimeType": "image/gif", "data": base64.b64encode(image).decode()}])
        self.assertEqual(client.tool("read_attachment", ticket=ticket, attachment_id=oversized)["content"][0]["text"], "attachment_image_too_large")
        for identifier in (private, foreign):
            self.assertTrue(client.tool("read_attachment", ticket=ticket, attachment_id=identifier)["isError"])
        with closing(connect_db(database)) as connection, connection:
            connection.execute("INSERT INTO message_withdrawals(message_id,kind,created_at) VALUES(?,'retracted',1)", (message_id,))
        self.assertTrue(client.tool("read_attachment", ticket=ticket, attachment_id=file_id)["isError"])
        self.assertEqual(client.room(f"/{room_id}/stop", {})[0], 200)
        self.assertTrue(client.tool("read_attachment", ticket=ticket, attachment_id=file_id)["isError"])

    def test_proactive_post_is_bound_rate_limited_and_creates_no_request(self):
        local = self.local
        client = self._start_client()
        room_id = client.create()["id"]
        execution_id, _, _ = client.start(room_id)
        self.assertTrue(client.tool("post_proactive", text="x" * 8001)["isError"])
        self.assertTrue(client.tool("post_proactive", text="bad", room_id="other")["isError"])
        result = client.tool("post_proactive", text="Independent update")
        message = client.room(f"/{room_id}/messages/{result['structuredContent']['message_id']}")[1]
        self.assertTrue(message["proactive"] and message["author"] == "Grok-Moss")
        self.assertFalse(message.get("execution_id"))
        self.assertEqual(client.tool("post_proactive", text="Too fast")["content"][0]["text"], "proactive_rate_limited")
        for _ in range(PROACTIVE_PER_HOUR - 1):
            with closing(connect_db(local[0])) as connection, connection:
                connection.execute("""UPDATE messages SET created_at=strftime('%Y-%m-%dT%H:%M:%S+00:00','now','-2 minutes')
                    WHERE id IN (SELECT message_id FROM proactive_messages)""")
            self.assertTrue(client.tool("post_proactive", text="Allowed update")["structuredContent"]["ok"])
        self.assertEqual(client.tool("post_proactive", text="Hourly cap")["content"][0]["text"], "proactive_rate_limited")
        with closing(connect_db(local[0])) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM member_requests WHERE room_id=?", (room_id,)).fetchone()[0], 1)
            self.assertIn(connection.execute("SELECT status FROM member_executions WHERE id=?", (execution_id,)).fetchone()[0], ("dispatched", "started"))
        self.assertEqual(client.room(f"/{room_id}/archive", {"actor": "用户"})[0], 200)
        self.assertEqual(client.tool("post_proactive", text="Archived")["content"][0]["text"], "bot_room_unavailable")

    def test_progress_and_ticket_survive_server_restart(self):
        local = self.local
        with serve(*local) as base:
            client = BotClient(base)
            room_id = client.create()["id"]
            execution_id, ticket, _ = client.start(room_id)
            self.assertTrue(client.tool("report_progress", ticket=ticket, text="批准后继续", waiting_approval=True)["structuredContent"]["ok"])
        with serve(*local) as base:
            restarted = BotClient(base)
            restarted.owner = client.owner
            progress = restarted.room(f"/{room_id}/executions/{execution_id}")[1]["external_bot_progress"]
            self.assertIs(progress["waiting_approval"], True)
            self.assertEqual(progress["text"], "批准后继续")
            self.assertTrue(restarted.tool("submit_answer", ticket=ticket, answer="继续完成")["structuredContent"]["ok"])

    def test_initial_opinion_context_uses_persisted_cutoff(self):
        local = self.local
        client = self._start_client()
        room_id = client.create()["id"]
        cutoff = client.prompt(room_id, "before the cutoff")
        execution_id, ticket, later = client.start(room_id, "after the cutoff")
        hidden = write_attachment(local[0], room_id, later, "later.txt", "text/plain", b"outside cutoff")
        with closing(connect_db(local[0])) as database, database:
            session = database.execute("""INSERT INTO discussion_sessions(room_id,goal,status,created_at)
                VALUES(?,'ask','active','now')""", (room_id,)).lastrowid
            database.execute("""INSERT INTO session_requests
                (session_id,round,position,member_id,purpose,status,member_request_id,submission_id,read_until,created_at)
                SELECT ?,1,1,member_id,'discuss','open',id,'test-cutoff',?,'now'
                FROM member_requests WHERE execution_id=? ORDER BY id LIMIT 1""", (session, cutoff, execution_id))
        messages = client.tool("read_context", ticket=ticket, limit=10)["structuredContent"]["messages"]
        self.assertEqual([(item["id"], item["text"]) for item in messages], [(cutoff, "before the cutoff")])
        self.assertTrue(client.tool("read_attachment", ticket=ticket, attachment_id=hidden)["isError"])
        self.assertTrue(client.tool("message_view", ticket=ticket, message_id=later)["isError"])
        self.assertEqual([row["id"] for row in client.tool("message_list", ticket=ticket)["structuredContent"]["messages"]], [cutoff])
        self.assertTrue(client.tool("read_attachment", ticket=ticket, room_id=room_id, attachment_id=hidden)["isError"])

    def test_setup_probe_is_scoped_and_does_not_write_messages(self):
        local = self.local
        client = self._start_client()
        directory = local[1] / "notify" / "moss-bot-probes"
        directory.mkdir()
        ticket = uuid.uuid4().hex
        digest = hashlib.sha256(ticket.encode()).hexdigest()
        probe = directory / f"{digest}.json"
        marker = directory / f"{digest}.received"
        probe.write_text(json.dumps({"bot_id": "other", "expires_at": int(time.time() * 1000) + 45_000}))
        self.assertTrue(client.tool("submit_answer", ticket=ticket, answer="pong")["isError"])
        self.assertFalse(marker.exists())
        probe.write_text(json.dumps({"bot_id": "moss", "expires_at": 1}))
        self.assertTrue(client.tool("submit_answer", ticket=ticket, answer="pong")["isError"])
        probe.write_text(json.dumps({"bot_id": "moss", "expires_at": int(time.time() * 1000) + 45_000}))
        self.assertTrue(client.tool("submit_answer", ticket=ticket, answer="other")["isError"])
        self.assertEqual(client.tool("submit_answer", ticket=ticket, answer="pong")["structuredContent"], {"ok": True, "probe": True})
        self.assertTrue(marker.exists())
        self.assertFalse((local[1] / "notify" / "moss-bot-health" / "moss.json").exists())
        with closing(connect_db(local[0])) as database:
            self.assertEqual(database.execute("SELECT COUNT(*) FROM messages").fetchone()[0], 0)

    def test_committed_progress_and_answer_refresh_only_this_bots_health(self):
        local = self.local
        client = self._start_client()
        room_id = client.create()["id"]
        _, ticket, _ = client.start(room_id)
        directory = local[1] / "notify" / "moss-bot-health"
        health = directory / "moss.json"
        self.assertTrue(client.tool("report_progress", ticket=ticket, text="")["isError"])
        self.assertFalse(health.exists())
        self.assertTrue(client.tool("report_progress", ticket=ticket, text="Working")["structuredContent"]["ok"])
        observed = json.loads(health.read_text(encoding="utf-8"))
        self.assertTrue(observed["last_test_at"].endswith("Z"))
        self.assertEqual((observed["last_test_ok"], observed["last_error"]), (True, ""))
        health.write_text(json.dumps({**observed, "last_test_ok": False, "last_error": "mcp_callback_timeout"}))
        self.assertTrue(client.tool("submit_answer", ticket=ticket, answer="Done")["structuredContent"]["ok"])
        refreshed = json.loads(health.read_text(encoding="utf-8"))
        self.assertEqual((refreshed["last_test_ok"], refreshed["last_error"]), (True, ""))
        self.assertFalse((directory / "other.json").exists())

    def test_migration_preserves_existing_rooms(self):
        local = self.local
        with serve(*local) as base:
            client = BotClient(base)
            status, old_room = client.room("", {"title": "Existing room", "host": "Grok",
                "members": [{"name": "Grok", "token": uuid.uuid4().hex}]})
            self.assertEqual(status, 201, old_room)
            old_message = client.prompt(old_room["id"], "old content")
        with closing(connect_db(local[0])) as database, database:
            database.executescript("""DROP TRIGGER bot_cancel_execution;
                DROP TABLE bot_execution_progress;
                DROP TABLE bot_turn_tickets;
                DROP TABLE moss_external_bots;""")
        init_database(local[0], seed=False)
        with serve(*local) as base:
            client.base = base
            self.assertEqual(client.room(f"/{old_room['id']}/messages/{old_message}")[1]["text"], "old content")
            self.assertEqual(client.create()["system_kind"], "steward_bot")

    def test_avatar_migration_preserves_existing_bot_binding(self):
        local = self.local
        with serve(*local) as base:
            client = BotClient(base)
            room = client.create()
        with closing(connect_db(local[0])) as database, database:
            database.execute("ALTER TABLE moss_external_bots DROP COLUMN avatar")
        init_database(local[0], seed=False)
        init_database(local[0], seed=False)
        with serve(*local) as base:
            client.base = base
            self.assertEqual(client.room(f"/{room['id']}")[1]["external_bot"], room["external_bot"])
            self.assertEqual(room["external_bot"]["avatar"], "")

    def test_answer_rolls_back_if_ticket_receipt_cannot_be_saved(self):
        local = self.local
        client = self._start_client()
        room_id = client.create()["id"]
        execution_id, ticket, _ = client.start(room_id)
        with closing(connect_db(local[0])) as database, database:
            database.execute("""CREATE TRIGGER test_refuse_ticket_receipt BEFORE UPDATE OF receipt_json ON bot_turn_tickets
                BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END""")
        status, _ = client.rpc("tools/call", {"name": "codiscuss_submit_answer",
            "arguments": {"ticket": ticket, "answer": "retry this"}})
        self.assertEqual(status, 500)
        self.assertFalse((local[1] / "notify" / "moss-bot-health" / "moss.json").exists())
        view = client.room(f"/{room_id}/executions/{execution_id}")[1]
        self.assertIn(view["status"], ("dispatched", "started"))
        self.assertEqual(view["bot_ticket"]["status"], "active")
        self.assertNotIn("retry this", [item["text"] for item in client.room(f"/{room_id}/messages")[1]["messages"]])
        with closing(connect_db(local[0])) as database, database:
            database.execute("DROP TRIGGER test_refuse_ticket_receipt")
        self.assertTrue(client.tool("submit_answer", ticket=ticket, answer="retry this")["structuredContent"]["ok"])

    def test_local_owner_bridge_passes_the_action_to_the_runner(self):
        client = self._start_client()
        payload = {"method": "POST", "path": "/launch/moss/bots/test",
                   "body": {"bot_id": "moss", "webhook_token": "fixture-token"}}
        expected = {"ok": True, "webhook_accepted": True, "mcp_received": True}
        with patch("backend.server.subprocess.run", return_value=CompletedProcess([], 0, json.dumps(expected), "")) as run:
            status, result = client.request("/api/local/moss-bots", payload, headers={"X-CoDiscuss-Local": "1"})
        self.assertEqual((status, result), (200, expected))
        args, kwargs = run.call_args
        self.assertEqual(args[0][2:], ["moss-bots", "--remote", "--browser", "--stdin"])
        self.assertEqual(json.loads(kwargs["input"]), payload)

    def test_local_owner_bridge_rejects_member_and_nonlocal_requests(self):
        client = self._start_client()
        payload = {"method": "GET", "path": "/launch/moss/bots", "body": {}}
        with patch("backend.server.subprocess.run", side_effect=AssertionError("unauthorized command")):
            self.assertEqual(client.request("/api/local/moss-bots", payload)[0], 403)
            self.assertEqual(client.request("/api/local/moss-bots", payload, headers={"X-CoDiscuss-Local": "1",
                                  "X-Discussion-Token": uuid.uuid4().hex})[0], 403)
            self.assertEqual(client.request("/api/local/moss-bots", payload, headers={"X-CoDiscuss-Local": "1",
                                  "Origin": "https://untrusted.invalid"})[0], 403)


if __name__ == "__main__":
    unittest.main()
