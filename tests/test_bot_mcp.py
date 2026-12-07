"""Exercise the Bot MCP route through the real local HTTP and SQLite paths."""

import hashlib
import json
import threading
import time
import uuid
from contextlib import closing, contextmanager
from subprocess import CompletedProcess
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from backend.server import DiscussionServer, connect_db, init_database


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

    def prompt(self, room_id, text):
        status, result = self.room(f"/{room_id}/messages", {
            "author": "用户", "text": text, "submission_id": uuid.uuid4().hex})
        assert status == 201, result
        return result["message"]["id"]

    def start(self, room_id, text="问 Moss"):
        message_id = self.prompt(room_id, text)
        member = self.room(f"/{room_id}")[1]["free"]["members"][0]["id"]
        status, execution = self.room(f"/{room_id}/executions", {"member_id": member, "client_id": uuid.uuid4().hex})
        assert status in (200, 201), execution
        ticket = uuid.uuid4().hex
        status, result = self.room(f"/{room_id}/executions/{execution['id']}", {"action": "bot-ticket",
            "request_id": execution["requests"][0]["id"], "ticket_hash": hashlib.sha256(ticket.encode()).hexdigest()})
        assert status == 200, result
        return execution["id"], ticket, message_id


@pytest.fixture
def local(tmp_path):
    """Create a database and local runner configuration without real secrets."""
    database = tmp_path / "moss.sqlite3"
    home = tmp_path / "service"
    settings = home / "notify" / "moss-bots.json"
    settings.parent.mkdir(parents=True)
    settings.write_text(json.dumps({bot: {"mcp_token": f"mcp-{bot}"} for bot in ("moss", "other")}))
    init_database(database, seed=False)
    return database, home


@pytest.fixture
def client(local):
    """Run a fresh application backed by the isolated test database."""
    with serve(*local) as base:
        yield BotClient(base)


def test_handshake_and_tools(client):
    for version in ("2025-11-25", "2025-03-26"):
        status, response = client.rpc("initialize", {"protocolVersion": version})
        assert status == 200
        assert response["result"]["protocolVersion"] == version
    headers = {"Authorization": "Bearer mcp-moss"}
    path = "/api/bot-mcp/moss"
    assert client.request(path, {"jsonrpc": "2.0", "method": "notifications/initialized"}, headers=headers) == (202, None)
    assert client.request(path, headers=headers)[0] == 405
    assert client.request(path, method="DELETE", headers=headers) == (204, None)
    assert {item["name"] for item in client.rpc("tools/list")[1]["result"]["tools"]} == {
        "codiscuss_read_context", "codiscuss_report_progress", "codiscuss_submit_answer"}
    assert client.rpc("ping")[1]["result"] == {}


def test_requires_separate_bot_credentials(client):
    assert client.rpc("tools/list", token=client.owner)[0] == 401
    assert client.rpc("tools/list", bot="other", token="mcp-moss")[0] == 401
    assert client.request("/api/bot-mcp/moss", {"jsonrpc": "2.0", "id": 1, "method": "ping"},
                          headers={"Authorization": "Bearer mcp-moss", "Origin": "https://untrusted.invalid"})[0] == 403


def test_window_projection_rename_and_archive(client):
    avatar = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
    room = client.create(avatar=avatar)
    room_id = room["id"]
    assert room["system_kind"] == "steward_bot"
    assert room["external_bot"]["avatar"] == avatar
    assert client.room(f"/{room_id}")[1]["external_bot"] == room["external_bot"]
    listing = client.request("/api/rooms")[1]["rooms"]
    assert next(item for item in listing if item["id"] == room_id)["external_bot"] == room["external_bot"]
    endpoint = f"/{room_id}/external-bot"
    projected = client.room(endpoint, {"display_name": "New Moss"})[1]["external_bot"]
    assert (projected["display_name"], projected["avatar"]) == ("New Moss", avatar)
    for invalid in ("https://example.invalid/avatar.png", "data:image/png;base64," + "A" * 60000, None):
        assert client.room(endpoint, {"avatar": invalid})[0] == 400
    assert client.room(f"/{room_id}")[1]["external_bot"] == projected
    assert client.room(endpoint, {"avatar": ""})[1]["external_bot"]["avatar"] == ""
    assert next(item for item in client.request("/api/rooms")[1]["rooms"] if item["id"] == room_id)["external_bot"]["avatar"] == ""
    assert client.room(f"/{room_id}/archive", {"actor": "用户"})[0] == 200
    assert client.room(f"/{room_id}")[1]["archived"] is True


def test_bot_display_name_labels_the_member_and_its_existing_answers(client):
    room = client.create(display_name="原名")
    room_id = room["id"]
    member = room["free"]["members"][0]
    assert member["name"] == "Grok-Moss"
    assert room["labels"][member["name"]] == "原名"

    _, ticket, _ = client.start(room_id)
    message_id = client.tool("submit_answer", ticket=ticket, answer="完成")["structuredContent"]["message_id"]
    message_path = f"/{room_id}/messages/{message_id}"
    assert client.room(message_path)[1]["author_label"] == "原名"

    assert client.room(f"/{room_id}/external-bot", {"display_name": "新名称"})[0] == 200
    updated = client.room(f"/{room_id}")[1]
    assert updated["labels"][member["name"]] == updated["external_bot"]["display_name"] == updated["title"] == "新名称"
    assert updated["free"]["members"][0]["id"] == member["id"]
    message = client.room(message_path)[1]
    assert (message["author"], message["author_label"]) == (member["name"], "新名称")


def test_answer_completes_and_replays_once(client):
    room_id = client.create()["id"]
    execution_id, ticket, _ = client.start(room_id)
    receipt = client.tool("submit_answer", ticket=ticket, answer="完成")["structuredContent"]
    assert receipt == {"ok": True, "message_id": receipt["message_id"], "execution_id": execution_id, "duplicate": False}
    assert client.tool("submit_answer", ticket=ticket, answer="完成")["structuredContent"] == {**receipt, "duplicate": True}
    assert client.tool("submit_answer", ticket=ticket, answer="其他答案")["isError"]
    execution = client.room(f"/{room_id}/executions/{execution_id}")[1]
    assert execution["status"] == "completed"
    assert execution["bot_ticket"]["status"] == "completed"
    messages = client.room(f"/{room_id}/messages")[1]["messages"]
    assert [item["id"] for item in messages if item["text"] == "完成"] == [receipt["message_id"]]


def test_stopping_voids_ticket(client, local):
    room_id = client.create()["id"]
    execution_id, ticket, _ = client.start(room_id)
    assert client.room(f"/{room_id}/stop", {})[0] == 200
    assert client.tool("submit_answer", ticket=ticket, answer="已经迟到")["isError"]
    with closing(connect_db(local[0])) as database, database:
        assert database.execute("SELECT status FROM bot_turn_tickets WHERE execution_id=?", (execution_id,)).fetchone()[0] == "cancelled"
    assert "已经迟到" not in [item["text"] for item in client.room(f"/{room_id}/messages")[1]["messages"]]


def test_context_cannot_cross_bindings_and_filters_withdrawn(client, local):
    room_id = client.create()["id"]
    other_id = client.create("other")["id"]
    client.prompt(other_id, "private other room")
    old = client.prompt(room_id, "withdrawn")
    with closing(connect_db(local[0])) as database, database:
        database.execute("INSERT INTO message_withdrawals (message_id,kind,created_at) VALUES (?,?,?)", (old, "retracted", 1))
    _, ticket, latest = client.start(room_id, "visible")
    context = client.tool("read_context", ticket=ticket)["structuredContent"]["messages"]
    assert [(item["id"], item["text"]) for item in context] == [(latest, "visible")]
    args = {"ticket": ticket}
    assert client.rpc("tools/call", {"name": "codiscuss_read_context", "arguments": args},
                      bot="other", token="mcp-other")[1]["result"]["isError"]
    assert client.tool("read_context", ticket=ticket, room_id=other_id)["isError"]


def test_progress_and_ticket_survive_server_restart(local):
    with serve(*local) as base:
        client = BotClient(base)
        room_id = client.create()["id"]
        execution_id, ticket, _ = client.start(room_id)
        assert client.tool("report_progress", ticket=ticket, text="批准后继续", waiting_approval=True)["structuredContent"]["ok"]
    with serve(*local) as base:
        restarted = BotClient(base)
        restarted.owner = client.owner
        progress = restarted.room(f"/{room_id}/executions/{execution_id}")[1]["external_bot_progress"]
        assert progress["waiting_approval"] is True
        assert progress["text"] == "批准后继续"
        assert restarted.tool("submit_answer", ticket=ticket, answer="继续完成")["structuredContent"]["ok"]


def test_initial_opinion_context_uses_persisted_cutoff(client, local):
    room_id = client.create()["id"]
    cutoff = client.prompt(room_id, "before the cutoff")
    execution_id, ticket, _ = client.start(room_id, "after the cutoff")
    with closing(connect_db(local[0])) as database, database:
        session = database.execute("""INSERT INTO discussion_sessions(room_id,goal,status,created_at)
            VALUES(?,'ask','active','now')""", (room_id,)).lastrowid
        database.execute("""INSERT INTO session_requests
            (session_id,round,position,member_id,purpose,status,member_request_id,submission_id,read_until,created_at)
            SELECT ?,1,1,member_id,'discuss','open',id,'test-cutoff',?,'now'
            FROM member_requests WHERE execution_id=? ORDER BY id LIMIT 1""", (session, cutoff, execution_id))
    messages = client.tool("read_context", ticket=ticket, limit=10)["structuredContent"]["messages"]
    assert [(item["id"], item["text"]) for item in messages] == [(cutoff, "before the cutoff")]


def test_setup_probe_is_scoped_and_does_not_write_messages(client, local):
    directory = local[1] / "notify" / "moss-bot-probes"
    directory.mkdir()
    ticket = uuid.uuid4().hex
    digest = hashlib.sha256(ticket.encode()).hexdigest()
    probe = directory / f"{digest}.json"
    marker = directory / f"{digest}.received"
    probe.write_text(json.dumps({"bot_id": "other", "expires_at": int(time.time() * 1000) + 45_000}))
    assert client.tool("submit_answer", ticket=ticket, answer="pong")["isError"]
    assert not marker.exists()
    probe.write_text(json.dumps({"bot_id": "moss", "expires_at": 1}))
    assert client.tool("submit_answer", ticket=ticket, answer="pong")["isError"]
    probe.write_text(json.dumps({"bot_id": "moss", "expires_at": int(time.time() * 1000) + 45_000}))
    assert client.tool("submit_answer", ticket=ticket, answer="other")["isError"]
    assert client.tool("submit_answer", ticket=ticket, answer="pong")["structuredContent"] == {"ok": True, "probe": True}
    assert marker.exists()
    assert not (local[1] / "notify" / "moss-bot-health" / "moss.json").exists()
    with closing(connect_db(local[0])) as database:
        assert database.execute("SELECT COUNT(*) FROM messages").fetchone()[0] == 0


def test_committed_progress_and_answer_refresh_only_this_bots_health(client, local):
    room_id = client.create()["id"]
    _, ticket, _ = client.start(room_id)
    directory = local[1] / "notify" / "moss-bot-health"
    health = directory / "moss.json"
    assert client.tool("report_progress", ticket=ticket, text="")["isError"]
    assert not health.exists()
    assert client.tool("report_progress", ticket=ticket, text="Working")["structuredContent"]["ok"]
    observed = json.loads(health.read_text(encoding="utf-8"))
    assert observed["last_test_at"].endswith("Z")
    assert (observed["last_test_ok"], observed["last_error"]) == (True, "")
    health.write_text(json.dumps({**observed, "last_test_ok": False, "last_error": "mcp_callback_timeout"}))
    assert client.tool("submit_answer", ticket=ticket, answer="Done")["structuredContent"]["ok"]
    refreshed = json.loads(health.read_text(encoding="utf-8"))
    assert (refreshed["last_test_ok"], refreshed["last_error"]) == (True, "")
    assert not (directory / "other.json").exists()


def test_migration_preserves_existing_rooms(local):
    with serve(*local) as base:
        client = BotClient(base)
        status, old_room = client.room("", {"title": "Existing room", "host": "Grok",
            "members": [{"name": "Grok", "token": uuid.uuid4().hex}]})
        assert status == 201, old_room
        old_message = client.prompt(old_room["id"], "old content")
    with closing(connect_db(local[0])) as database, database:
        database.executescript("""DROP TRIGGER bot_cancel_execution;
            DROP TABLE bot_execution_progress;
            DROP TABLE bot_turn_tickets;
            DROP TABLE moss_external_bots;""")
    init_database(local[0], seed=False)
    with serve(*local) as base:
        client.base = base
        assert client.room(f"/{old_room['id']}/messages/{old_message}")[1]["text"] == "old content"
        assert client.create()["system_kind"] == "steward_bot"


def test_avatar_migration_preserves_existing_bot_binding(local):
    with serve(*local) as base:
        client = BotClient(base)
        room = client.create()
    with closing(connect_db(local[0])) as database, database:
        database.execute("ALTER TABLE moss_external_bots DROP COLUMN avatar")
    init_database(local[0], seed=False)
    init_database(local[0], seed=False)
    with serve(*local) as base:
        client.base = base
        assert client.room(f"/{room['id']}")[1]["external_bot"] == room["external_bot"]
        assert room["external_bot"]["avatar"] == ""


def test_answer_rolls_back_if_ticket_receipt_cannot_be_saved(client, local):
    room_id = client.create()["id"]
    execution_id, ticket, _ = client.start(room_id)
    with closing(connect_db(local[0])) as database, database:
        database.execute("""CREATE TRIGGER test_refuse_ticket_receipt BEFORE UPDATE OF receipt_json ON bot_turn_tickets
            BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END""")
    status, _ = client.rpc("tools/call", {"name": "codiscuss_submit_answer",
        "arguments": {"ticket": ticket, "answer": "retry this"}})
    assert status == 500
    assert not (local[1] / "notify" / "moss-bot-health" / "moss.json").exists()
    view = client.room(f"/{room_id}/executions/{execution_id}")[1]
    assert view["status"] in ("dispatched", "started")
    assert view["bot_ticket"]["status"] == "active"
    assert "retry this" not in [item["text"] for item in client.room(f"/{room_id}/messages")[1]["messages"]]
    with closing(connect_db(local[0])) as database, database:
        database.execute("DROP TRIGGER test_refuse_ticket_receipt")
    assert client.tool("submit_answer", ticket=ticket, answer="retry this")["structuredContent"]["ok"]


def test_local_owner_bridge_passes_the_action_to_the_runner(client):
    payload = {"method": "POST", "path": "/launch/moss/bots/test",
               "body": {"bot_id": "moss", "webhook_token": "fixture-token"}}
    expected = {"ok": True, "webhook_accepted": True, "mcp_received": True}
    with patch("backend.server.subprocess.run", return_value=CompletedProcess([], 0, json.dumps(expected), "")) as run:
        status, result = client.request("/api/local/moss-bots", payload, headers={"X-CoDiscuss-Local": "1"})
    assert (status, result) == (200, expected)
    args, kwargs = run.call_args
    assert args[0][2:] == ["moss-bots", "--remote", "--browser", "--stdin"]
    assert json.loads(kwargs["input"]) == payload


def test_local_owner_bridge_rejects_member_and_nonlocal_requests(client):
    payload = {"method": "GET", "path": "/launch/moss/bots", "body": {}}
    with patch("backend.server.subprocess.run", side_effect=AssertionError("unauthorized command")):
        assert client.request("/api/local/moss-bots", payload)[0] == 403
        assert client.request("/api/local/moss-bots", payload, headers={"X-CoDiscuss-Local": "1",
                              "X-Discussion-Token": uuid.uuid4().hex})[0] == 403
        assert client.request("/api/local/moss-bots", payload, headers={"X-CoDiscuss-Local": "1",
                              "Origin": "https://untrusted.invalid"})[0] == 403
