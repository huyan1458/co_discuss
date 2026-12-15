"""验证 X 凭据持久化与保密、缺少会话的失败路径和回复覆盖契约。"""

from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from twscrape.logger import logger

import x as client


class SessionTests(unittest.IsolatedAsyncioTestCase):
    """使用临时 SQLite 数据库和假会话，不访问真实 X 账号。"""

    def setUp(self):
        """将客户端状态限定在本例临时目录。"""
        logger.remove()
        self.temporary = tempfile.TemporaryDirectory(prefix="forum-x-test-")
        self.state = Path(self.temporary.name) / "x"
        self.patch_state = patch.object(client, "STATE_DIR", self.state)
        self.patch_database = patch.object(client, "DATABASE", self.state / "accounts.db")
        self.patch_state.start()
        self.patch_database.start()
        client.request_count = 0

    def tearDown(self):
        """清理测试库与客户端补丁。"""
        self.patch_database.stop()
        self.patch_state.stop()
        self.temporary.cleanup()

    async def test_missing_session_is_not_successful_empty_search(self):
        """新机器 status 不联网；搜索明确失败且不创建空数据库。"""
        result = await client.execute(SimpleNamespace(command="status"))
        self.assertFalse(result["logged_in"])
        with self.assertRaisesRegex(client.ForumError, "not_logged_in"):
            await client.execute(SimpleNamespace(command="search"))
        self.assertFalse(client.DATABASE.exists())

    async def test_session_refresh_persists_without_disclosing_credentials(self):
        """两次导入更新同一条记录，新建客户端可读，返回值不含凭据。"""
        client.protect_state()
        api = client.build_client("")
        for token in ("fake-first-secret", "fake-refreshed-secret"):
            with patch("sys.stdin.isatty", return_value=True), patch("getpass.getpass", side_effect=[token, "fake-csrf"]):
                result = await client.login(api)
            self.assertNotIn(token, json.dumps(result))
        accounts = await client.build_client("").pool.get_all()
        self.assertEqual(len(accounts), 1)
        self.assertEqual(accounts[0].cookies["auth_token"], "fake-refreshed-secret")
        self.assertTrue(accounts[0].active)
        with patch("sys.stdin.isatty", return_value=False):
            with self.assertRaisesRegex(client.ForumError, "interactive_required"):
                await client.login(api)

    async def test_upstream_error_does_not_disclose_auth_response(self):
        """上游异常包含认证值时，用户只看到失败类别。"""
        operation = AsyncMock(side_effect=RuntimeError("auth_token=secret-value"))
        with self.assertRaises(client.ForumError) as raised:
            await client.call_api(operation())
        self.assertIn("request_failed", str(raised.exception))
        self.assertNotIn("secret-value", str(raised.exception))

    async def test_pagination_end_never_claims_all_replies(self):
        """即使读到计数对应的直接回复，也不宣称覆盖全部嵌套讨论。"""
        tweet = SimpleNamespace(id=123, url="https://x.com/example/status/123", rawContent="正文",
                                date=datetime.now(timezone.utc), replyCount=0, hashtags=[],
                                user=SimpleNamespace(username="example"), likeCount=0,
                                inReplyToTweetId=None, links=[], quotedTweetId=None,
                                retweetedTweetId=None, media=SimpleNamespace(photos=[], videos=[], animated=[]),
                                article=None)
        api = SimpleNamespace(tweet_details=AsyncMock(return_value=tweet), tweet_replies=lambda *args, **kwargs: None)
        with patch.object(client, "gather", new=AsyncMock(return_value=[])):
            result = await client.read_topic(api, tweet.url, SimpleNamespace(all=True, raw=False))
        self.assertEqual(result["read_count"], 1)
        self.assertEqual(result["posts"][0]["text"], "正文")
        self.assertFalse(result["complete"])


    def test_commands_are_exclusive_and_crash_releases_lock(self):
        """另一个进程持锁时拒绝并行运行，该进程退出后可恢复。"""
        client.protect_state()
        script = (
            "import sys\nfrom pathlib import Path\nimport x\n"
            "x.STATE_DIR = Path(sys.argv[1])\n"
            "with x.command_lock():\n"
            " sys.stdout.write('locked\\n'); sys.stdout.flush()\n"
            " sys.stdin.read()\n"
        )
        worker = subprocess.Popen([sys.executable, "-c", script, str(self.state)],
                                  cwd=Path(__file__).parent, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            self.assertEqual(worker.stdout.readline().strip(), "locked")
            with patch.object(client, "LOCK_WAIT", 0.1), patch.object(client, "LOCK_POLL_INTERVAL", 0.02):
                with self.assertRaisesRegex(client.ForumError, "busy"):
                    with client.command_lock():
                        self.fail("another process still holds the lock")
        finally:
            worker.terminate()
            worker.communicate(timeout=10)
        with client.command_lock():
            self.assertIsNotNone(worker.poll())

    async def test_request_spacing_persists_and_budget_stops_network(self):
        """新客户端继续遵守之前的请求时间，预算耗尽后不再发请求。"""
        client.protect_state()
        response = SimpleNamespace(status_code=200, headers={}, json=lambda: {})
        transport = SimpleNamespace(backend="fake", request=AsyncMock(return_value=response))
        await client.PacedClient(transport).request("GET", "https://example.invalid/data")
        last_request = client.load_rate_state()["last_request"]
        with patch.object(client, "MIN_REQUEST_INTERVAL", 0.1), patch.object(client, "MAX_DATA_REQUESTS", 2):
            await client.PacedClient(transport).request("GET", "https://example.invalid/data")
            self.assertGreaterEqual(client.load_rate_state()["last_request"] - last_request, 0.09)
            with self.assertRaisesRegex(client.RequestPolicyError, "request_budget"):
                await client.PacedClient(transport).request("GET", "https://example.invalid/data")
        self.assertEqual(transport.request.await_count, 2)

    async def test_rate_limit_stops_upstream_and_persists_across_processes(self):
        """真实上游调用链遇到 429 不重试，重启 CLI 后仍不访问网络。"""
        client.protect_state()
        api = client.build_client("")
        await api.pool.add_account_cookies("test", "auth_token=fake; ct0=fake-csrf")
        reset_at = int(time.time()) + 3600
        response = SimpleNamespace(status_code=429, headers={"x-rate-limit-reset": str(reset_at)}, json=lambda: {})
        transport = SimpleNamespace(backend="fake", request=AsyncMock(return_value=response), aclose=AsyncMock())
        generator = SimpleNamespace(calc=lambda method, path: "fake")
        with patch.object(client.Account, "make_client", return_value=transport), patch(
                "twscrape.queue_client.XClIdGenStore.get", new=AsyncMock(return_value=generator)):
            with self.assertRaisesRegex(client.ForumError, "rate_limited"):
                await client.call_api(client.gather(api.search("test", limit=1)))
        self.assertEqual(transport.request.await_count, 1)
        self.assertGreaterEqual(client.load_rate_state()["blocked_until"], reset_at)
        script = (
            "import asyncio, sys\nfrom pathlib import Path\nfrom types import SimpleNamespace\nimport x\n"
            "x.STATE_DIR=Path(sys.argv[1]); x.DATABASE=x.STATE_DIR/'accounts.db'\n"
            "async def forbidden(_): raise AssertionError('network should not run')\n"
            "x.status=forbidden\n"
            "try: asyncio.run(x.execute(SimpleNamespace(command='status', proxy='')))\n"
            "except x.ForumError as error: sys.stdout.write(str(error))\n"
            "else: raise AssertionError('cooldown lost')\n"
        )
        result = subprocess.run([sys.executable, "-c", script, str(self.state)], cwd=Path(__file__).parent,
                                capture_output=True, encoding="utf-8", timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("cooldown", result.stdout)


if __name__ == "__main__":
    unittest.main()
