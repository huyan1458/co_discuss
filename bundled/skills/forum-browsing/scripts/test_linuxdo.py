"""验证 Cookie 更新/删除持久化、匿名隔离、跨进程锁及限流契约。"""

from contextlib import nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Thread
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import browser_common

import linuxdo as client
import linuxdo_chrome


class CookieHandler(BaseHTTPRequestHandler):
    """本地假服务端发放与轮换测试 Cookie，不接触真实账号。"""

    def do_GET(self):
        """返回实际收到的测试 Cookie，并按路由更新它。"""
        cookie = self.headers.get("Cookie", "")
        if self.path == "/latest.json":
            data = {"topic_list": {"topics": []}}
        elif self.path.startswith("/search.json"):
            if self.headers.get("Sec-Fetch-Dest") != "empty":
                self.send_response(403)
                self.send_header("cf-mitigated", "challenge")
                self.end_headers()
                return
            data = {"topics": [{"id": 1, "title": "Search result"}],
                    "posts": [{"topic_id": 1, "post_number": 1, "blurb": "matched"}]}
        else:
            data = {"received": cookie}
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        if self.path == "/issue":
            self.send_header("Set-Cookie", "_t=first; Max-Age=3600; HttpOnly; Path=/")
        elif self.path == "/rotate":
            self.send_header("Set-Cookie", "_t=second; Max-Age=3600; HttpOnly; Path=/")
        elif self.path == "/delete":
            self.send_header("Set-Cookie", "_t=; Max-Age=0; HttpOnly; Path=/")
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    def log_message(self, format_string, *args):
        """避免测试服务输出请求日志。"""


class SessionTests(unittest.TestCase):
    """覆盖凭据生命周期与请求协作边界。"""

    def setUp(self):
        """每例使用临时状态目录。"""
        self.temporary = tempfile.TemporaryDirectory(prefix="forum-session-test-")
        self.state = Path(self.temporary.name)
        self.state_patch = patch.object(client.SITE, "state_dir", self.state)
        self.state_patch.start()

    def tearDown(self):
        """关闭临时目录和补丁。"""
        self.state_patch.stop()
        self.temporary.cleanup()

    def test_rotation_restart_deletion_and_anonymous_isolation(self):
        """真实 Chrome 接收更新、重启复用，删除后不恢复旧值，匿名不带凭据。"""
        server = ThreadingHTTPServer(("127.0.0.1", 0), CookieHandler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{server.server_port}"
        profile = self.state / "profile"
        try:
            with patch.object(client.SITE, "base_url", base_url), patch.object(client.SITE, "min_interval", 0), \
                    patch.object(client.SITE, "home_settle_ms", 0):
                with patch.object(browser_common, "load_config", return_value={"linuxdo_headful": sys.platform == "win32"}):
                    self.verify_browser_flow(profile)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def verify_browser_flow(self, profile):
        """走正式页面内 GET，验证搜索、会话轮换和匿名隔离。"""
        with client.browser_session(profile, "") as session:
            self.assertEqual(client.fetch_json(session, "/issue")["received"], "")
            self.assertIn("_t=first", client.fetch_json(session, "/rotate")["received"])
            args = SimpleNamespace(query="test", page=1, raw=False)
            self.assertEqual(client.search(session, args)["topics"][0]["id"], 1)
            if sys.platform == "win32":
                self.assertEqual(session.context.pages, [session.command_page])
        with client.browser_session(profile, "") as session:
            self.assertIn("_t=second", client.fetch_json(session, "/check")["received"])
            client.fetch_json(session, "/delete")
        with client.browser_session(profile, "") as session:
            self.assertNotIn("_t=", client.fetch_json(session, "/check")["received"])
            client.fetch_json(session, "/issue")
        with client.browser_session(self.state / "anonymous", "") as session:
            self.assertEqual(client.fetch_json(session, "/check")["received"], "")
            with self.assertRaises(client.ChallengeError):
                client.validate_response(client.ReadResponse(403, "", {"cf-mitigated": "challenge"}))
            self.assertTrue(client.login(session, anonymous=True)["verified"])
            client.check_cooldown()

    @unittest.skipUnless(sys.platform == "win32", "仅 Windows 单命令窗口")
    def test_command_exit_closes_browser(self):
        """命令成功和异常均释放调试端口、进程和状态文件。"""
        profile = self.state / client.LOGIN_PROFILE
        state = self.state / "chrome-profile.cdp.json"
        with patch.object(browser_common, "load_config", return_value={"linuxdo_headful": True}):
            for error in (False, True):
                with self.subTest(error=error):
                    failure = self.assertRaises(client.ChallengeError) if error else nullcontext()
                    with failure, client.browser_session(profile, "") as session:
                        self.assertEqual(session.context.pages, [session.command_page])
                        self.assertEqual(json.loads(state.read_bytes())["pid"], linuxdo_chrome._endpoint(profile)[0])
                        if error:
                            raise client.ChallengeError("验证页")
                    self.assertFalse(state.exists())
                    self.assertIsNone(linuxdo_chrome._endpoint(profile))

    def test_lock_waits_for_other_process(self):
        """另一个进程占用时排队等待：释放后取得锁，超时则报错。"""
        script = (
            "import sys; from pathlib import Path; import linuxdo as c; "
            "c.SITE.state_dir=Path(sys.argv[1]); c.SITE.lock_wait=float(sys.argv[2]); "
            "exec('try:\\n with c.session_lock(): pass\\nexcept c.SessionError:\\n sys.exit(9)')"
        )
        def command(wait):
            return [sys.executable, "-c", script, str(self.state), str(wait)]
        with client.session_lock():
            result = subprocess.run(command(1), cwd=Path(__file__).parent, capture_output=True)
            self.assertEqual(result.returncode, 9, result.stderr.decode(errors="replace"))
            waiting = subprocess.Popen(command(30), cwd=Path(__file__).parent, stderr=subprocess.PIPE)
            time.sleep(2)
            self.assertIsNone(waiting.poll())
        _, stderr = waiting.communicate(timeout=30)
        self.assertEqual(waiting.returncode, 0, stderr.decode(errors="replace"))

    def test_rate_limit_survives_next_call(self):
        """429 的冷却状态由后续调用遵守。"""
        client.record_rate_limit(SimpleNamespace(headers={"retry-after": "600"}))
        with self.assertRaises(client.SessionError):
            client.wait_for_request()

    def test_auth_error_stops_without_retry(self):
        """认证错误直接停止，不重复发出请求。"""
        response = SimpleNamespace(status=403, json=lambda: {"error_type": "not_logged_in"})
        with patch.object(client, "fetch_response", return_value=response) as fetch:
            with self.assertRaisesRegex(client.SessionError, "not_logged_in"):
                client.fetch_json(None, "/search.json?q=test")
            fetch.assert_called_once()

    def test_challenge_stops_next_process_without_opening_browser(self):
        """验证状态跨进程保留，后续普通调用在启动浏览器前停止。"""
        response = client.ReadResponse(403, "challenge", {"cf-mitigated": "challenge"})
        with self.assertRaises(client.ChallengeError):
            client.validate_response(response)
        script = (
            "from pathlib import Path; import sys; import linuxdo as c; "
            "from types import SimpleNamespace; c.SITE.state_dir=Path(sys.argv[1]); "
            "c.browser_session=lambda *a,**kw: sys.exit(8); "
            "exec('try:\\n c.execute(SimpleNamespace(command=\"search\"),\"\")"
            "\\nexcept c.ChallengeError:\\n sys.exit(9)')"
        )
        result = subprocess.run([sys.executable, "-c", script, str(self.state)],
                                cwd=Path(__file__).parent, capture_output=True)
        self.assertEqual(result.returncode, 9, result.stderr.decode(errors="replace"))
        client.check_cooldown(manual=True)
        client.record_rate_limit(SimpleNamespace(headers={"retry-after": "600"}))
        with self.assertRaises(client.RateLimitError):
            client.check_cooldown(manual=True)

    def test_linuxdo_modes_respect_desktop_config_and_login(self):
        """检查实际传给 Chrome 的模式，并确认其他站点默认不变。"""
        with patch.object(browser_common, "StealthySession") as chrome:
            for platform, environment, config, manual, headless in (
                ("win32", {}, {}, False, False),
                ("darwin", {}, {}, False, True),
                ("linux", {"DISPLAY": ":0"}, {}, False, True),
                ("linux", {}, {}, False, True),
                ("win32", {}, {"linuxdo_headful": True}, False, False),
                ("win32", {}, {"linuxdo_headful": False}, False, True),
                ("linux", {}, {"linuxdo_headful": True}, False, False),
                ("win32", {}, {"linuxdo_headful": False}, True, False),
                ("win32", {}, {}, True, False),
            ):
                with self.subTest(platform=platform, config=config, manual=manual), \
                        patch.object(browser_common.sys, "platform", platform), \
                        patch.object(client.SITE, "desktop_headful", platform == "win32"), \
                        patch.dict(os.environ, environment, clear=True), \
                        patch.object(browser_common, "load_config", return_value=config):
                    client.SITE.start_session(self.state / "profile", "", manual)
                    self.assertEqual(chrome.call_args.kwargs["headless"], headless)
                    self.assertTrue(chrome.call_args.kwargs["real_chrome"])
            other = browser_common.Site("Other", self.state, "http://localhost")
            other.start_session(self.state / "other", "", False)
            self.assertTrue(chrome.call_args.kwargs["headless"])

    def test_topic_and_feed_choose_exactly_one_profile(self):
        """覆盖登录目录、无登录目录、显式匿名和旧选项，不切换已选会话。"""
        for command in ("topic", "feed"):
            profile = self.state / client.LOGIN_PROFILE
            for exists, anonymous, authenticated, expected in (
                (False, False, False, client.ANONYMOUS_PROFILE),
                (True, False, False, client.LOGIN_PROFILE),
                (True, True, False, client.ANONYMOUS_PROFILE),
                (False, False, True, client.LOGIN_PROFILE),
            ):
                if authenticated and command != "topic":
                    continue
                if profile.exists():
                    profile.rmdir()
                if exists:
                    profile.mkdir()
                args = SimpleNamespace(command=command, topic_ids=[123], feeds=["latest"],
                                       all=False, raw=False, anonymous=anonymous, authenticated=authenticated)
                with self.subTest(command=command, expected=expected), \
                        patch.object(client, "browser_session", return_value=nullcontext(object())) as browser, \
                        patch.object(client, "read_topic", side_effect=client.NotFoundError), \
                        patch.object(client, "fetch_response", return_value=client.ReadResponse(200, "<rss/>", {})):
                    result = client.execute(args, "")
                    browser.assert_called_once_with(self.state / expected, "", visible=False)
                    if command == "topic":
                        self.assertEqual(result["topics"][0]["error_type"], "not_found")

    def test_challenge_reports_browser_context_in_json_and_stderr(self):
        """验证 CLI 非零退出，且 JSON 与可见日志均标明会话和浏览器模式。"""
        args = SimpleNamespace(command="topic", anonymous=True, output=None, proxy="")
        with patch.object(client, "parse_args", return_value=args), \
                patch.object(client, "find_chrome", return_value=True), \
                patch.object(client.SITE, "resolve_visibility", return_value=False), \
                patch.object(client, "execute", side_effect=client.ChallengeError("验证页")), \
                patch.object(client, "emit") as emit, self.assertLogs(client.LOGGER, level="ERROR") as logs:
            self.assertEqual(client.main(), 2)
        result = emit.call_args.args[0]
        self.assertEqual(result["error_type"], "challenge")
        self.assertEqual(result["profile"], client.ANONYMOUS_PROFILE)
        self.assertEqual(result["browser_mode"], "headless")
        self.assertIn("login --anonymous", result["recovery"])
        for value in ("challenge", client.ANONYMOUS_PROFILE, "headless", "任务栏"):
            self.assertIn(value, logs.output[0])

    def test_failed_search_is_distinct_from_zero_hits(self):
        """受阻返回错误和可用入口，不能被下游当成站内零结果。"""
        args = SimpleNamespace(query="claude code in:title order:latest", command="search")
        result = client.failure_result(args, client.ChallengeError("challenge"))
        self.assertFalse(result["ok"])
        self.assertNotIn("topics", result)
        self.assertEqual(result["fallback"]["query"], "site:linux.do/t/ claude code")


if __name__ == "__main__":
    unittest.main()
