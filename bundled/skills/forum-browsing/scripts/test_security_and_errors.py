"""离线单元测试：短链 SSRF 与逐跳重定向校验、知乎错误分类拆分、protect_state_dir 幂等与异常兜底。"""

from email.message import Message
import io
import json
import os
from pathlib import Path
import socket
import stat
import sys
import tempfile
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError


SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def _ensure_browser_stubs():
    """若当前 Python 环境未安装 patchright/scrapling，仅在测试进程内提供最小桩以便离线导入 zhihu.py。"""
    if "patchright" not in sys.modules:
        try:
            import patchright.sync_api  # noqa: F401
        except ImportError:
            patchright_mod = ModuleType("patchright")
            sync_api_mod = ModuleType("patchright.sync_api")

            class _FakeBrowserError(Exception):
                pass

            sync_api_mod.Error = _FakeBrowserError
            patchright_mod.sync_api = sync_api_mod
            sys.modules["patchright"] = patchright_mod
            sys.modules["patchright.sync_api"] = sync_api_mod
    if "scrapling" not in sys.modules:
        try:
            import scrapling.fetchers  # noqa: F401
        except ImportError:
            scrapling_mod = ModuleType("scrapling")
            fetchers_mod = ModuleType("scrapling.fetchers")
            fetchers_mod.StealthySession = object
            scrapling_mod.fetchers = fetchers_mod
            sys.modules["scrapling"] = scrapling_mod
            sys.modules["scrapling.fetchers"] = fetchers_mod


_ensure_browser_stubs()

import bilibili  # noqa: E402
from browser_common import ChallengeError, NotFoundError, RateLimitError, ReadResponse  # noqa: E402
import common  # noqa: E402
import xhs  # noqa: E402
import zhihu  # noqa: E402


def _fake_addrinfo(ip):
    """构造 socket.getaddrinfo 返回值。"""
    family = socket.AF_INET6 if ":" in ip else socket.AF_INET
    return [(family, socket.SOCK_STREAM, 6, "", (ip, 443))]


class _FakeResponse:
    def __init__(self, url):
        self._url = url

    def geturl(self):
        return self._url

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def _redirect_error(url, code, location):
    headers = Message()
    headers["Location"] = location
    return HTTPError(url, code, "Redirect", headers, io.BytesIO(b""))


class ShortUrlSsrfTests(unittest.TestCase):
    """验证短链首跳、逐跳重定向域名与内网地址拦截。"""

    def test_bilibili_valid_short_url_redirect(self):
        responses = [
            _redirect_error("https://b23.tv/abc", 302, "https://www.bilibili.com/video/BV1xx411c7mD?p=2"),
            _FakeResponse("https://www.bilibili.com/video/BV1xx411c7mD?p=2"),
        ]
        opener = MagicMock()
        opener.open.side_effect = responses
        fake_client = SimpleNamespace(proxy="", jar=MagicMock())
        with patch.object(common.socket, "getaddrinfo", return_value=_fake_addrinfo("93.184.216.34")), \
                patch.object(common, "build_opener", return_value=opener):
            bvid, page = bilibili.parse_target(fake_client, "https://b23.tv/abc")
        self.assertEqual((bvid, page), ("BV1xx411c7mD", 2))
        self.assertEqual(opener.open.call_count, 2)

    def test_xhs_valid_short_url_redirect(self):
        target = "https://www.xiaohongshu.com/explore/65abc123?xsec_token=tok123&xsec_source=pc_share"
        responses = [
            _redirect_error("https://xhslink.com/a/abc", 302, target),
            _FakeResponse(target),
        ]
        opener = MagicMock()
        opener.open.side_effect = responses
        with patch.object(common.socket, "getaddrinfo", return_value=_fake_addrinfo("93.184.216.34")), \
                patch.object(common, "build_opener", return_value=opener):
            note_id, token = xhs.parse_note_url("https://xhslink.com/a/abc")
        self.assertEqual((note_id, token), ("65abc123", "tok123"))

    def test_substring_spoof_never_requests_short_url(self):
        fake_client = SimpleNamespace(proxy="", jar=MagicMock())
        with patch.object(bilibili, "resolve_short_url") as mock_bili_resolve, \
                patch.object(xhs, "resolve_short_url") as mock_xhs_resolve:
            with self.assertRaises(bilibili.VideoError):
                bilibili.parse_target(fake_client, "https://evil.example/?next=b23.tv")
            with self.assertRaises(xhs.ForumError):
                xhs.parse_note_url("https://evil.example/?next=xhslink.com")
        mock_bili_resolve.assert_not_called()
        mock_xhs_resolve.assert_not_called()

    def test_non_http_scheme_rejected(self):
        fake_client = SimpleNamespace(proxy="", jar=MagicMock())
        with patch.object(common, "build_opener") as mock_opener:
            with self.assertRaises(bilibili.VideoError):
                bilibili.parse_target(fake_client, "file://b23.tv/etc/passwd")
            with self.assertRaises(xhs.ForumError):
                xhs.parse_note_url("ftp://xhslink.com/a/abc")
        mock_opener.assert_not_called()

    def test_cross_site_redirect_rejected(self):
        opener = MagicMock()
        opener.open.side_effect = [
            _redirect_error("https://b23.tv/abc", 302, "https://evil.example/video/BV1xx411c7mD"),
        ]
        with patch.object(common.socket, "getaddrinfo", return_value=_fake_addrinfo("93.184.216.34")), \
                patch.object(common, "build_opener", return_value=opener):
            with self.assertRaisesRegex(ValueError, "重定向目标主机"):
                common.resolve_short_url("https://b23.tv/abc", {"b23.tv"}, {"b23.tv", ".bilibili.com"})

    def test_private_and_loopback_ips_rejected(self):
        for bad_ip in ("127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "::1", "::ffff:127.0.0.1", "::ffff:198.18.4.75"):
            with self.subTest(ip=bad_ip):
                opener = MagicMock()
                with patch.object(common.socket, "getaddrinfo", return_value=_fake_addrinfo(bad_ip)), \
                        patch.object(common, "build_opener", return_value=opener):
                    with self.assertRaisesRegex(ValueError, "内网或保留地址"):
                        common.resolve_short_url("https://b23.tv/abc", {"b23.tv"}, {"b23.tv", ".bilibili.com"})
                opener.open.assert_not_called()
        with self.assertRaisesRegex(ValueError, "内网或保留地址"):
            common._assert_public_host("127.0.0.1", 80)
        with self.assertRaisesRegex(ValueError, "内网或保留地址"):
            common._assert_public_host("198.18.4.75", 443)
        with self.assertRaisesRegex(ValueError, "内网或保留地址"):
            common._assert_public_host("198.18.4.75", 443, allow_fake_ip=True)

    def test_fake_ip_dns_allowed_for_allowlisted_short_url_only(self):
        target = "https://www.xiaohongshu.com/discovery/item/65abc123?xsec_token=tok123&xsec_source=pc_share"
        responses = [
            _redirect_error("https://xhslink.com/m/abc", 302, target),
            _FakeResponse(target),
        ]
        opener = MagicMock()
        opener.open.side_effect = responses
        with patch.object(common.socket, "getaddrinfo", return_value=_fake_addrinfo("198.18.4.75")), \
                patch.object(common, "build_opener", return_value=opener):
            note_id, token = xhs.parse_note_url("https://xhslink.com/m/abc")
        self.assertEqual((note_id, token), ("65abc123", "tok123"))
        self.assertEqual(opener.open.call_count, 2)
        mixed_fake_and_loopback = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("198.18.4.75", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443)),
        ]
        with patch.object(common.socket, "getaddrinfo", return_value=mixed_fake_and_loopback):
            with self.assertRaisesRegex(ValueError, "内网或保留地址"):
                common.resolve_short_url("https://xhslink.com/m/abc", {"xhslink.com"}, {"xhslink.com", ".xiaohongshu.com"})

    def test_mixed_dns_userinfo_and_non_default_port_rejected(self):
        mixed = [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443)),
        ]
        with patch.object(common.socket, "getaddrinfo", return_value=mixed):
            with self.assertRaisesRegex(ValueError, "内网或保留地址"):
                common.resolve_short_url("https://b23.tv/abc", {"b23.tv"}, {"b23.tv", ".bilibili.com"})
        for bad_url, msg in (
            ("https://user:pass@b23.tv/abc", "userinfo"),
            ("https://b23.tv:8080/abc", "非默认端口"),
            ("http://b23.tv:0/abc", "非默认端口"),
        ):
            with self.subTest(url=bad_url):
                with self.assertRaisesRegex(ValueError, msg):
                    common.resolve_short_url(bad_url, {"b23.tv"}, {"b23.tv", ".bilibili.com"})

    def test_relative_location_resolved_and_validated(self):
        responses = [
            _redirect_error("https://b23.tv/abc", 302, "/next"),
            _FakeResponse("https://b23.tv/next"),
        ]
        opener = MagicMock()
        opener.open.side_effect = responses
        with patch.object(common.socket, "getaddrinfo", return_value=_fake_addrinfo("93.184.216.34")), \
                patch.object(common, "build_opener", return_value=opener):
            final = common.resolve_short_url("https://b23.tv/abc", {"b23.tv"}, {"b23.tv", ".bilibili.com"})
        self.assertEqual(final, "https://b23.tv/next")
        self.assertEqual(opener.open.call_args_list[1].args[0].full_url, "https://b23.tv/next")

    def test_empty_proxy_does_not_force_empty_proxy_handler(self):
        opener = MagicMock()
        opener.open.return_value = _FakeResponse("https://b23.tv/abc")
        with patch.object(common.socket, "getaddrinfo", return_value=_fake_addrinfo("93.184.216.34")), \
                patch.object(common, "build_opener", return_value=opener) as mock_build:
            common.resolve_short_url("https://b23.tv/abc", {"b23.tv"}, {"b23.tv"}, proxy="")
        handler_types = [type(arg).__name__ for arg in mock_build.call_args.args]
        self.assertNotIn("ProxyHandler", handler_types)

    def test_redirect_limit_exceeded(self):
        opener = MagicMock()
        opener.open.side_effect = [
            _redirect_error("https://b23.tv/1", 302, "https://b23.tv/2"),
            _redirect_error("https://b23.tv/2", 302, "https://b23.tv/3"),
        ]
        with patch.object(common.socket, "getaddrinfo", return_value=_fake_addrinfo("93.184.216.34")), \
                patch.object(common, "build_opener", return_value=opener):
            with self.assertRaisesRegex(ValueError, "重定向超过"):
                common.resolve_short_url("https://b23.tv/1", {"b23.tv"}, {"b23.tv"}, max_redirects=1)


class ZhihuErrorClassificationTests(unittest.TestCase):
    """验证知乎 403 / 404 / 410 / 429 / 验证页分类准确。"""

    def _call_fetch(self, response):
        with patch.object(zhihu.SITE, "data_page", return_value=object()), \
                patch.object(zhihu.SITE, "page_fetch", return_value=response), \
                patch.object(zhihu.SITE, "record_challenge") as mock_challenge, \
                patch.object(zhihu.SITE, "record_rate_limit") as mock_rate:
            return zhihu.fetch_json(object(), "/api/v4/test"), mock_challenge, mock_rate

    def test_fetch_404_and_410_raise_not_found(self):
        for status in (404, 410):
            with self.subTest(status=status):
                response = ReadResponse(status=status, body=json.dumps({"error": {"code": 404}}), headers={})
                with self.assertRaises(NotFoundError):
                    self._call_fetch(response)

    def test_fetch_403_plain_raises_forbidden_not_not_found(self):
        response = ReadResponse(status=403, body=json.dumps({"error": {"code": 403, "message": "Forbidden"}}), headers={})
        with self.assertRaises(zhihu.ForbiddenError) as raised:
            self._call_fetch(response)
        self.assertEqual(raised.exception.kind, "forbidden")
        self.assertNotIsInstance(raised.exception, NotFoundError)

    def test_fetch_200_html_challenge_raises_challenge_and_records_cooldown(self):
        response = ReadResponse(status=200, body="<html><title>安全验证 - 知乎</title></html>", headers={})
        with patch.object(zhihu.SITE, "data_page", return_value=object()), \
                patch.object(zhihu.SITE, "page_fetch", return_value=response), \
                patch.object(zhihu.SITE, "record_challenge") as mock_challenge:
            with self.assertRaises(ChallengeError):
                zhihu.fetch_json(object(), "/api/v4/search_v3")
        mock_challenge.assert_called_once()

    def test_fetch_anomaly_code_raises_challenge(self):
        response = ReadResponse(status=403, body=json.dumps({"error": {"code": 40362, "message": "请求异常"}}), headers={})
        with patch.object(zhihu.SITE, "data_page", return_value=object()), \
                patch.object(zhihu.SITE, "page_fetch", return_value=response), \
                patch.object(zhihu.SITE, "record_challenge") as mock_challenge:
            with self.assertRaises(ChallengeError):
                zhihu.fetch_json(object(), "/api/v4/search_v3")
        mock_challenge.assert_called_once()

    def test_fetch_429_records_rate_limit_even_for_non_json(self):
        response = ReadResponse(status=429, body="Too Many Requests", headers={"retry-after": "60"})
        with patch.object(zhihu.SITE, "data_page", return_value=object()), \
                patch.object(zhihu.SITE, "page_fetch", return_value=response), \
                patch.object(zhihu.SITE, "record_rate_limit") as mock_rate:
            with self.assertRaises(RateLimitError):
                zhihu.fetch_json(object(), "/api/v4/search_v3")
        mock_rate.assert_called_once_with({"retry-after": "60"})

    def test_open_page_classifies_403_410_and_429(self):
        for status, expected in ((403, zhihu.ForbiddenError), (410, NotFoundError), (429, RateLimitError)):
            with self.subTest(status=status):
                fake_page = MagicMock()
                fake_page.url = "https://www.zhihu.com/question/123"
                fake_page.title.return_value = "问题"
                fake_page.goto.return_value = SimpleNamespace(status=status, headers={})
                fake_session = SimpleNamespace(context=SimpleNamespace(pages=[fake_page]))
                with patch.object(zhihu.SITE, "wait_for_request"), \
                        patch.object(zhihu.SITE, "record_rate_limit"), \
                        patch.object(zhihu, "Capture") as mock_capture:
                    mock_capture.return_value = MagicMock()
                    with self.assertRaises(expected):
                        zhihu.open_page(fake_session, fake_page.url)

    def test_open_page_allows_captcha_keyword_in_normal_question_title(self):
        for title in ("How does captcha work? - 知乎", "验证码怎么实现 - 知乎"):
            with self.subTest(title=title):
                fake_page = MagicMock()
                fake_page.url = "https://www.zhihu.com/question/123"
                fake_page.title.return_value = title
                fake_page.goto.return_value = SimpleNamespace(status=200, headers={})
                fake_page.evaluate.return_value = json.dumps({"initialState": {"entities": {"questions": {"123": {}}}}})
                fake_session = SimpleNamespace(context=SimpleNamespace(pages=[fake_page]))
                with patch.object(zhihu.SITE, "wait_for_request"), \
                        patch.object(zhihu.SITE, "record_challenge") as mock_challenge, \
                        patch.object(zhihu, "Capture") as mock_capture:
                    mock_capture.return_value = MagicMock()
                    _, _, state = zhihu.open_page(fake_session, fake_page.url)
                self.assertIn("questions", state["entities"])
                mock_challenge.assert_not_called()

    def test_open_page_429_beats_challenge_when_title_contains_captcha(self):
        fake_page = MagicMock()
        fake_page.url = "https://www.zhihu.com/account/unhuman?type=1"
        fake_page.title.return_value = "安全验证 - 知乎"
        fake_page.goto.return_value = SimpleNamespace(status=429, headers={"retry-after": "120"})
        fake_session = SimpleNamespace(context=SimpleNamespace(pages=[fake_page]))
        with patch.object(zhihu.SITE, "wait_for_request"), \
                patch.object(zhihu.SITE, "record_rate_limit") as mock_rate, \
                patch.object(zhihu.SITE, "record_challenge") as mock_challenge, \
                patch.object(zhihu, "Capture") as mock_capture:
            mock_capture.return_value = MagicMock()
            with self.assertRaises(RateLimitError):
                zhihu.open_page(fake_session, "https://www.zhihu.com/question/123")
        mock_rate.assert_called_once_with({"retry-after": "120"})
        mock_challenge.assert_not_called()

    def test_fetch_non_json_403_with_weak_captcha_word_stays_forbidden(self):
        response = ReadResponse(status=403, body="<html>captcha policy denied</html>", headers={})
        with patch.object(zhihu.SITE, "data_page", return_value=object()), \
                patch.object(zhihu.SITE, "page_fetch", return_value=response), \
                patch.object(zhihu.SITE, "record_challenge") as mock_challenge:
            with self.assertRaises(zhihu.ForbiddenError):
                zhihu.fetch_json(object(), "/api/v4/test")
        mock_challenge.assert_not_called()

    def test_feed_answers_records_non_json_429(self):
        fake_resp = MagicMock()
        fake_resp.status = 429
        fake_resp.headers = {"retry-after": "90"}
        fake_resp.json.side_effect = ValueError("not json")
        fake_capture = SimpleNamespace(responses={"/api/v4/questions/1/feeds": [fake_resp]})
        with patch.object(zhihu.SITE, "record_rate_limit") as mock_rate:
            with self.assertRaises(RateLimitError):
                zhihu.feed_answers(fake_capture, ("/api/v4/questions/1/feeds",))
        mock_rate.assert_called_once_with({"retry-after": "90"})


class ProtectStateDirTests(unittest.TestCase):
    """验证 protect_state_dir 在非 Windows 分支的幂等性与 OSError 处理。"""

    def test_posix_skips_chmod_when_already_0o700(self):
        fake_path = MagicMock()
        fake_path.stat.return_value = SimpleNamespace(st_mode=stat.S_IFDIR | 0o700)
        with patch.object(common, "Path", return_value=fake_path), \
                patch.object(common.os, "name", "posix"):
            self.assertTrue(common.protect_state_dir("state"))
        fake_path.mkdir.assert_called_once_with(parents=True, exist_ok=True)
        fake_path.chmod.assert_not_called()

    def test_posix_calls_chmod_when_mode_differs(self):
        fake_path = MagicMock()
        fake_path.stat.return_value = SimpleNamespace(st_mode=stat.S_IFDIR | 0o755)
        with patch.object(common, "Path", return_value=fake_path), \
                patch.object(common.os, "name", "posix"):
            self.assertTrue(common.protect_state_dir("state"))
        fake_path.chmod.assert_called_once_with(0o700)

    def test_posix_returns_false_on_mkdir_stat_or_chmod_oserror(self):
        fake_mkdir_fail = MagicMock()
        fake_mkdir_fail.mkdir.side_effect = PermissionError("denied")
        with patch.object(common, "Path", return_value=fake_mkdir_fail), \
                patch.object(common.os, "name", "posix"):
            self.assertFalse(common.protect_state_dir("state"))

        fake_stat_fail = MagicMock()
        fake_stat_fail.stat.side_effect = OSError("stat failed")
        with patch.object(common, "Path", return_value=fake_stat_fail), \
                patch.object(common.os, "name", "posix"):
            self.assertFalse(common.protect_state_dir("state"))

        fake_chmod_fail = MagicMock()
        fake_chmod_fail.stat.return_value = SimpleNamespace(st_mode=stat.S_IFDIR | 0o755)
        fake_chmod_fail.chmod.side_effect = PermissionError("denied")
        with patch.object(common, "Path", return_value=fake_chmod_fail), \
                patch.object(common.os, "name", "posix"):
            self.assertFalse(common.protect_state_dir("state"))

    def test_windows_branch_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "state"
            with patch.object(common.os, "name", "nt"), \
                    patch.object(common, "process_user", return_value="alice"), \
                    patch.object(common.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as mock_run:
                self.assertTrue(common.protect_state_dir(target))
            self.assertEqual(mock_run.call_args.args[0][0], "icacls")


if __name__ == "__main__":
    unittest.main()
