"""论坛脚本共用部分：代理与本机配置、会话目录权限、HTML 转文本、时间换算、统一输出。"""

from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from html import unescape
from html.parser import HTMLParser
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import subprocess
import sys
from urllib.error import HTTPError
from urllib.parse import urljoin, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


STATE_ROOT = Path(os.environ.get("FORUM_STATE_DIR") or Path.home() / ".forum-browsing")
CONFIG_FILE = STATE_ROOT / "config.json"
EXCERPT_LENGTH = 200
ISO_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")


def find_chrome():
    """返回本机 Google Chrome 的路径，未安装时返回 None（Linux.do 需要真实 Chrome）。"""
    candidates = {
        "win32": [Path(os.environ.get(name, "")) / "Google/Chrome/Application/chrome.exe"
                  for name in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA") if os.environ.get(name)],
        "darwin": [Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")],
    }.get(sys.platform, [Path("/opt/google/chrome/chrome")])
    found = next((path for path in candidates if path.exists()), None)
    return found or (shutil.which("google-chrome") or shutil.which("google-chrome-stable"))


def process_user():
    """当前进程的真实 Windows 用户名。

    不用 getpass.getuser()：它读 USERNAME 等环境变量，部分宿主把 USERNAME 设成 SYSTEM，
    拿它调 icacls 会把当前用户自己的权限剥掉，脚本随即 PermissionError。
    """
    import ctypes

    buffer = ctypes.create_unicode_buffer(256)
    size = ctypes.c_ulong(len(buffer))
    if ctypes.windll.advapi32.GetUserNameW(buffer, ctypes.byref(size)) and buffer.value:
        return buffer.value
    return os.getlogin()


def protect_state_dir(path):
    """创建会话目录并限制为仅当前用户和 SYSTEM 可访问；失败返回 False，由调用方按本站方式报错。"""
    path = Path(path)
    try:
        path.mkdir(parents=True, exist_ok=True)
    except OSError:
        return False
    if os.name != "nt":
        try:
            if stat.S_IMODE(path.stat().st_mode) != 0o700:
                path.chmod(0o700)
        except OSError:
            return False
        return True
    result = subprocess.run(
        ["icacls", str(path), "/inheritance:r", "/grant:r",
         f"{process_user()}:(OI)(CI)F", "/grant:r", "*S-1-5-18:(OI)(CI)F"],
        capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW,
    )
    return result.returncode == 0


class _NoRedirectHandler(HTTPRedirectHandler):
    """禁用自动重定向，交由调用方逐跳校验目标主机。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _host_allowed(host, allowed_hosts):
    """精确匹配主机名，或匹配 `.domain` 形式的子域后缀。"""
    normalized = (host or "").rstrip(".").lower()
    if not normalized:
        return False
    for rule in allowed_hosts:
        rule = rule.rstrip(".").lower()
        if rule.startswith("."):
            if normalized == rule[1:] or normalized.endswith(rule):
                return True
        elif normalized == rule:
            return True
    return False


FAKE_IP_NETWORK = ipaddress.ip_network("198.18.0.0/15")


def _is_disallowed_ip(address, allow_fake_ip=False):
    """拒绝非全球单播地址（含回环、私网、链路本地、CGNAT 100.64.0.0/10、保留、组播、未指定及 IPv4 映射 IPv6）。

    allow_fake_ip=True 时仅放行纯 IPv4 的代理/TUN Fake-IP 段（198.18.0.0/15，RFC 2544），
    供已做严格域名白名单校验的短链解析使用；IP 字面量与 IPv4 映射 IPv6 仍一律拒绝。
    """
    mapped = getattr(address, "ipv4_mapped", None)
    if mapped is not None:
        address = mapped
    if allow_fake_ip and mapped is None and address.version == 4 and address in FAKE_IP_NETWORK:
        return False
    return (not address.is_global or address.is_private or address.is_loopback or address.is_link_local
            or address.is_multicast or address.is_reserved or address.is_unspecified)


def _assert_public_host(host, port=None, allow_fake_ip=False):
    """校验主机名不是内网/回环/链路本地 IP，且 DNS 解析结果不包含此类地址。"""
    normalized = (host or "").rstrip(".").lower()
    if not normalized:
        raise ValueError("链接缺少主机名")
    try:
        ip = ipaddress.ip_address(normalized)
    except ValueError:
        ip = None
    if ip is not None:
        if _is_disallowed_ip(ip):
            raise ValueError(f"拒绝访问内网或保留地址：{host}")
        return
    try:
        infos = socket.getaddrinfo(normalized, port, type=socket.SOCK_STREAM)
    except OSError as error:
        raise ValueError(f"无法解析主机 {host}：{error}") from None
    if not infos:
        raise ValueError(f"主机没有可用解析结果：{host}")
    for info in infos:
        raw_ip = info[4][0].split("%", 1)[0]
        try:
            addr = ipaddress.ip_address(raw_ip)
        except ValueError:
            raise ValueError(f"主机解析结果无效：{host}") from None
        if _is_disallowed_ip(addr, allow_fake_ip=allow_fake_ip):
            raise ValueError(f"拒绝访问解析到内网或保留地址的主机：{host}")


def resolve_short_url(url, short_hosts, allowed_hosts, headers=None, method="GET",
                      timeout=20, max_redirects=5, proxy="", extra_handlers=()):
    """安全展开短链：首跳限 http/https 与精确短链主机，禁自动跳转并逐跳校验域名、端口、凭据与公网 IP。

    边界说明：代理为空时不传 ProxyHandler({})，沿用 urllib 默认系统代理行为；
    直连下在发起请求前用 socket.getaddrinfo 校验全部解析 IP，但不对 urllib 底层连接做 IP 绑定（仍受极短窗口 DNS 重绑定限制）。
    对域名 DNS 结果放行 198.18.0.0/15（Clash/TUN Fake-IP，同 runner/adapters/api_web.mjs）；IP 字面量、IPv4 映射 IPv6 及其他内网/保留地址仍拒绝。
    使用显式或系统代理时，本机仍会预检 DNS，解析失败会拒绝请求。代理可能独立解析目标，本机预检无法保证出口实际连接的地址，公网限制需由可信代理在出口执行。
    """
    current = (url or "").strip()
    handlers = ([ProxyHandler({"http": proxy, "https": proxy})] if proxy else []) + [
        _NoRedirectHandler(), *extra_handlers,
    ]
    opener = build_opener(*handlers)
    for hop in range(max_redirects + 1):
        parsed = urlsplit(current)
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https"):
            raise ValueError(f"拒绝非 http/https 短链协议：{scheme or '空'}")
        if parsed.username is not None or parsed.password is not None:
            raise ValueError("拒绝包含 userinfo 的短链 URL")
        try:
            explicit_port = parsed.port
        except ValueError:
            raise ValueError("拒绝包含无效端口的短链 URL") from None
        default_port = 443 if scheme == "https" else 80
        if explicit_port is not None and explicit_port != default_port:
            raise ValueError(f"拒绝非默认端口：{explicit_port}")
        host = (parsed.hostname or "").rstrip(".").lower()
        expected = short_hosts if hop == 0 else allowed_hosts
        if not _host_allowed(host, expected):
            label = "短链主机" if hop == 0 else "重定向目标主机"
            raise ValueError(f"拒绝不允许的{label}：{host or '空'}")
        _assert_public_host(host, default_port, allow_fake_ip=True)
        netloc = f"[{host}]" if ":" in host else host
        normalized_url = urlunsplit((scheme, netloc, parsed.path or "/", parsed.query, ""))
        req = Request(normalized_url, headers=headers or {}, method=method)
        try:
            with opener.open(req, timeout=timeout) as response:
                return response.geturl()
        except HTTPError as error:
            location = error.headers.get("Location") if error.headers else None
            code = error.code
            error.close()
            if code in (301, 302, 303, 307, 308) and location:
                if hop >= max_redirects:
                    raise ValueError(f"短链重定向超过 {max_redirects} 次上限") from None
                current = urljoin(normalized_url, location)
                continue
            raise
    raise ValueError(f"短链重定向超过 {max_redirects} 次上限")


def load_config():
    """读取本机配置（如代理）；文件不存在时返回空配置。"""
    if not CONFIG_FILE.exists():
        return {}
    return json.loads(CONFIG_FILE.read_text(encoding="utf-8"))


def resolve_proxy(cli_value):
    """代理优先级：命令行 > FORUM_PROXY > 本机配置 > HTTPS_PROXY/HTTP_PROXY > 不用代理。"""
    for value in (cli_value, os.environ.get("FORUM_PROXY"), load_config().get("proxy"),
                  os.environ.get("HTTPS_PROXY"), os.environ.get("HTTP_PROXY")):
        if value:
            return value
    return ""


class _TextExtractor(HTMLParser):
    """收集正文文本、链接与图片数量；跳过表情图标。"""

    BLOCK_TAGS = {"p", "br", "div", "li", "blockquote", "aside", "pre", "h1", "h2", "h3", "h4", "tr"}

    def __init__(self):
        super().__init__()
        self.parts, self.links, self.images = [], [], 0

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag in self.BLOCK_TAGS:
            self.parts.append("\n")
        if tag == "a" and attributes.get("href", "").startswith("http"):
            self.links.append(attributes["href"])
        if tag == "img" and "emoji" not in (attributes.get("class") or ""):
            self.images += 1

    def handle_data(self, data):
        self.parts.append(data)


def html_digest(html):
    """把 HTML 正文转为纯文本，并返回其中的外链与图片数。"""
    extractor = _TextExtractor()
    extractor.feed(html or "")
    lines = (" ".join(line.split()) for line in unescape("".join(extractor.parts)).splitlines())
    text = "\n".join(line for line in lines if line)
    return text, list(dict.fromkeys(extractor.links)), extractor.images


def excerpt(text, length=EXCERPT_LENGTH):
    """截取摘要，超长时以省略号结尾。"""
    text = " ".join((text or "").split())
    return text if len(text) <= length else text[:length] + "…"


def user_timezone():
    """用户所在时区：取本机配置的 utc_offset（如 "+08:00"），未配置时用系统时区。

    系统时区不一定是用户时区（例如机器设为美国时区，用户在国内），所以允许单独配置。
    """
    offset = load_config().get("utc_offset")
    if not offset:
        return None
    sign = -1 if offset.startswith("-") else 1
    hours, minutes = offset.lstrip("+-").split(":")
    return timezone(sign * timedelta(hours=int(hours), minutes=int(minutes)))


def local_time(value):
    """把 ISO 字符串、RFC 822 字符串或 Unix 时间戳换算为用户时区，便于按用户的“今天”判断。"""
    if value in (None, ""):
        return None
    if isinstance(value, (int, float)):
        moment = datetime.fromtimestamp(value, timezone.utc)
    elif ISO_DATE.match(value):
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    else:
        moment = parsedate_to_datetime(value)
    return moment.astimezone(USER_TIMEZONE).isoformat(timespec="minutes")


def emit(result, output_path):
    """写出 JSON 结果：给了路径就写文件，否则打印到标准输出。"""
    text = json.dumps(result, ensure_ascii=False, indent=1)
    if output_path:
        Path(output_path).write_text(text, encoding="utf-8")
        sys.stderr.write(f"结果已保存至 {output_path}\n")
    else:
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8")
        sys.stdout.write(text + "\n")


def require_writable(state_dir, output_path):
    """确认状态目录可写；不可写时输出 state_not_writable 并返回 False。

    限速记录、锁和登录会话都在状态目录里，多个窗口靠它共享冷却时间。
    沙箱（如 Codex 可写模式）通常只放行工作区，写这里会被拒绝；
    不要把 FORUM_STATE_DIR 改到临时目录绕过，那样会丢失登录、绕开共享限速。
    """
    probe = Path(state_dir) / ".write-probe"
    try:
        Path(state_dir).mkdir(parents=True, exist_ok=True)
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        return True
    except OSError as error:
        emit({"ok": False, "error": "state_not_writable", "path": str(state_dir),
              "detail": f"{type(error).__name__}: {error.strerror or error}",
              "fix": "当前进程不能写状态目录，常见于沙箱运行。不要改用临时状态目录。"
                     "能申请提权时，申请提权后重跑同一条命令（如 Codex 自动档会自动审核放行）；"
                     "不能提权或被拒时，请主持人或用户把 ~/.forum-browsing 加为该成员的可写目录，"
                     "或改派给不受沙箱限制的成员（如 Claude Code）。"}, output_path)
        sys.stderr.write(f"state_not_writable: {state_dir}" + chr(10))
        return False


USER_TIMEZONE = user_timezone()
