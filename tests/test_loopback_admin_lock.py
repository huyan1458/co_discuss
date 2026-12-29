"""Tests for disabling implicit loopback administrator authentication."""

from contextlib import closing
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock
from urllib import error, request

import sys
ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend import server as srv


def http_json(url, *, method="GET", body=None, headers=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req_headers = {"Content-Type": "application/json"} if data is not None else {}
    if headers:
        req_headers.update(headers)
    req = request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with request.urlopen(req, timeout=5) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else None, dict(resp.headers)
    except error.HTTPError as exc:
        raw = exc.read().decode("utf-8")
        try:
            payload = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            payload = {"raw": raw}
        return exc.code, payload, dict(exc.headers)


class LoopbackAdminLockTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = str(Path(self.tmp.name) / "discuss.sqlite3")
        srv.init_database(self.db, seed=False)
        self.owner_token_1 = "1" * 48
        self.owner_token_2 = "2" * 48
        with closing(srv.connect_db(self.db)) as conn, conn:
            self.room = srv.create_room(conn, {"title": "Test Room", "members": []}, self.owner_token_1)
            self.other_room = srv.create_room(conn, {"title": "Other Room", "members": []}, self.owner_token_2)
        self.servers = []

    def tearDown(self):
        for httpd in self.servers:
            httpd.shutdown()
            httpd.server_close()
        self.tmp.cleanup()

    def start_server(self, *, disable_loopback_admin=None, local_launch=True):
        httpd = srv.DiscussionServer(
            ("127.0.0.1", 0),
            self.db,
            local_launch=local_launch,
            disable_loopback_admin=disable_loopback_admin,
        )
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        self.servers.append(httpd)
        return f"http://127.0.0.1:{httpd.server_port}", httpd

    def test_default_keeps_implicit_loopback_admin(self):
        base, httpd = self.start_server()
        self.assertFalse(httpd.disable_loopback_admin)
        self.assertTrue(httpd.loopback_bound)
        status, data, _ = http_json(f"{base}/api/rooms")
        self.assertEqual(status, 200)
        self.assertFalse(data.get("login_required", False))
        self.assertEqual(len(data["rooms"]), 2)
        status, _, _ = http_json(f"{base}/api/rooms/{self.room['id']}")
        self.assertEqual(status, 200)

    def test_disabled_rejects_anonymous_loopback_and_allows_scoped_credentials(self):
        base, httpd = self.start_server(disable_loopback_admin=True)
        self.assertTrue(httpd.disable_loopback_admin)
        self.assertFalse(httpd.loopback_bound)

        # Anonymous loopback list hides rooms and signals login_required.
        status, data, _ = http_json(f"{base}/api/rooms")
        self.assertEqual(status, 200)
        self.assertTrue(data.get("login_required"))
        self.assertEqual(data["rooms"], [])

        # Anonymous loopback direct room read is refused with 401.
        status, _, _ = http_json(f"{base}/api/rooms/{self.room['id']}")
        self.assertEqual(status, 401)

        # Anonymous loopback local-launch route with X-CoDiscuss-Local is refused with 403.
        status, _, _ = http_json(
            f"{base}/api/local/settings",
            method="GET",
            headers={"X-CoDiscuss-Local": "1"},
        )
        self.assertEqual(status, 403)

        # Valid room token is allowed on its own room, refused on the other room.
        status, _, _ = http_json(
            f"{base}/api/rooms/{self.room['id']}",
            headers={"X-Discussion-Token": self.owner_token_1},
        )
        self.assertEqual(status, 200)
        status, _, _ = http_json(
            f"{base}/api/rooms/{self.other_room['id']}",
            headers={"X-Discussion-Token": self.owner_token_1},
        )
        self.assertEqual(status, 401)

        # Valid trial lease headers from loopback gateway allow only the bound room.
        trial_headers = {
            "X-CoDiscuss-Trial-Lease": "trial-0123456789ab",
            "X-CoDiscuss-Trial-Room": self.room["id"],
        }
        status, _, _ = http_json(f"{base}/api/rooms/{self.room['id']}", headers=trial_headers)
        self.assertEqual(status, 200)
        status, _, _ = http_json(f"{base}/api/rooms/{self.other_room['id']}", headers=trial_headers)
        self.assertEqual(status, 403)

        # Locked loopback node is still local and must not advertise pairing.
        status, admin_info, _ = http_json(f"{base}/api/admin")
        self.assertEqual(status, 200)
        self.assertFalse(admin_info.get("pairing"))

        # Registering and logging in as admin works on a locked-down loopback node.
        status, _, headers = http_json(
            f"{base}/api/admin/register",
            method="POST",
            body={
                "username": "admin",
                "password": "a-very-strong-password-123",
                "setup_key": httpd.admin_setup_key,
            },
        )
        self.assertEqual(status, 201)
        cookie = headers.get("Set-Cookie", "").split(";", 1)[0]
        self.assertTrue(cookie)
        status, data, _ = http_json(f"{base}/api/rooms", headers={"Cookie": cookie})
        self.assertEqual(status, 200)
        self.assertEqual(len(data["rooms"]), 2)
        status, _, _ = http_json(f"{base}/api/rooms/{self.other_room['id']}", headers={"Cookie": cookie})
        self.assertEqual(status, 200)

    def test_env_var_enables_lock(self):
        with mock.patch.dict(os.environ, {"CODISCUSS_DISABLE_LOOPBACK_ADMIN": "1"}):
            base, httpd = self.start_server()
            self.assertTrue(httpd.disable_loopback_admin)
            status, _, _ = http_json(f"{base}/api/rooms/{self.room['id']}")
            self.assertEqual(status, 401)


if __name__ == "__main__":
    unittest.main()
