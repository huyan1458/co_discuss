# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""小红书客户端：经本机 xiaohongshu-mcp 服务读取，输出与 linuxdo.py 相同结构的精简摘要。

命令：search（关键词搜索，一页约 20 条）、topic（读笔记及评论，可多个；单篇公开链接优先免登录 H5 快读，失败/视频/--all 自动回退 xiaohongshu-mcp；默认返回 image_urls 并下载正文图片到 ~/.forum-browsing/xhs/images/<笔记ID>/）、feed（home 或 user:<用户ID>:<令牌>）。
笔记必须带 xsec_token，所以 topic 接收笔记链接（search/feed 输出的 url，或用户分享的链接）。
"""

import argparse
import json
import logging
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urljoin, urlsplit, urlunsplit
from urllib.request import ProxyHandler, Request, build_opener, urlopen

from common import (
    STATE_ROOT,
    _NoRedirectHandler,
    _assert_public_host,
    _host_allowed,
    emit,
    html_digest,
    local_time,
    require_writable,
    resolve_proxy,
    resolve_short_url,
)
from video_common import clock, transcript_lines


SERVICE_DIR = Path(os.environ.get("XHS_MCP_DIR") or Path.home() / ".xiaohongshu-mcp")
# 上游发布的文件名后缀：Windows x64、macOS Apple Silicon、Linux x64
PLATFORM_SUFFIX = {"win32": "windows-amd64.exe", "darwin": "darwin-arm64"}.get(sys.platform, "linux-amd64")
SERVICE_EXE = SERVICE_DIR / f"xiaohongshu-mcp-{PLATFORM_SUFFIX}"
LOGIN_EXE = SERVICE_DIR / f"xiaohongshu-login-{PLATFORM_SUFFIX}"
COOKIES_FILE = SERVICE_DIR / "cookies.json"
RELEASES_URL = "https://github.com/xpzouying/xiaohongshu-mcp/releases"
SERVICE_HOST, SERVICE_PORT = "127.0.0.1", 18060
MCP_URL = f"http://{SERVICE_HOST}:{SERVICE_PORT}/mcp"
STATE_DIR = STATE_ROOT / "xhs"
DEFAULT_IMAGES_DIR = STATE_DIR / "images"
# 首次启动时服务要下载自带的浏览器，所以等待时间放宽
START_TIMEOUT = 180
DOWNLOAD_TIMEOUT = 180
CALL_TIMEOUT = 300
# 小红书风控比论坛严：请求间隔更长，遇到验证页后全局冷却，避免多个任务接连撞上去
MIN_INTERVAL = 20
CHALLENGE_PAUSE = 1800
ALL_COMMENTS_LIMIT = 100
NOTE_PATH_PREFIXES = ("/explore/", "/discovery/item/", "/search_result/")
# 字幕按此顺序挑选：source 是视频原语言，其后是中文、英文
SUBTITLE_KEYS = ("source", "zh-CN", "en-US")
SUBTITLE_TIMEOUT = 30
ALLOWED_IMAGE_HOSTS = {".xhscdn.com", ".xiaohongshu.com", "sns-web-i10.rednotecdn.com"}
H5_USER_AGENT = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)
H5_ALLOWED_HOSTS = {"xhslink.com", "xhslink.cn", ".xiaohongshu.com", ".rednote.com"}
H5_MAX_HTML_BYTES = 5 * 1024 * 1024
H5_TIMEOUT = 25
H5_MAX_REDIRECTS = 6
IMAGE_TIMEOUT = 30
MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_IMAGE_REDIRECTS = 3
IMAGE_CONTENT_TYPES = {
    "image/webp": ".webp",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
}
VALID_IMAGE_SUFFIXES = set(IMAGE_CONTENT_TYPES.values()) | {".jpeg"}
LOGGER = logging.getLogger("forum_browsing")


class ForumError(RuntimeError):
    """可汇报的服务、登录、风控或限流错误。"""


def install_service():
    """缺少服务或登录程序时自动从上游 latest release 下载到 SERVICE_DIR（零用户介入）。"""
    missing = [path for path in (SERVICE_EXE, LOGIN_EXE) if not path.exists()]
    if not missing:
        return
    SERVICE_DIR.mkdir(parents=True, exist_ok=True)
    proxy = resolve_proxy("")
    opener = build_opener(ProxyHandler({"http": proxy, "https": proxy})) if proxy else build_opener()
    for target in missing:
        url = f"{RELEASES_URL}/latest/download/{target.name}"
        part = target.with_suffix(target.suffix + ".part")
        LOGGER.info("正在自动下载小红书服务文件：%s", target.name)
        try:
            with opener.open(Request(url, headers={"User-Agent": "forum-browsing"}), timeout=DOWNLOAD_TIMEOUT) as response:
                data = response.read()
            if not data:
                raise ForumError(f"下载结果为空：{url}")
            part.write_bytes(data)
            if sys.platform != "win32":
                part.chmod(0o755)
            os.replace(part, target)
        except (URLError, OSError) as error:
            if part.exists():
                part.unlink(missing_ok=True)
            raise ForumError(f"自动下载 {target.name} 失败（{error}）。可检查代理配置后重试，或手动下载 {url} 放到 {SERVICE_DIR}。") from None


def ensure_service():
    """本机服务未运行时自动安装（若缺失）并启动它（只监听 127.0.0.1）。"""
    def port_open():
        with socket.socket() as sock:
            sock.settimeout(1)
            return sock.connect_ex((SERVICE_HOST, SERVICE_PORT)) == 0
    if port_open():
        return
    install_service()
    if sys.platform == "win32":
        detach = {"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP}
    else:
        detach = {"start_new_session": True}
    LOGGER.info("正在启动小红书服务；首次启动会下载浏览器，可能需要几分钟。")
    with open(SERVICE_DIR / "server.log", "ab") as log_file:
        subprocess.Popen([str(SERVICE_EXE), f"-port={SERVICE_HOST}:{SERVICE_PORT}"], cwd=SERVICE_DIR,
                         env=dict(os.environ, COOKIES_PATH=str(COOKIES_FILE)), stdout=log_file, stderr=log_file,
                         **detach)
    deadline = time.time() + START_TIMEOUT
    while not port_open():
        if time.time() > deadline:
            raise ForumError(f"小红书服务启动超时，查看 {SERVICE_DIR / 'server.log'}")
        time.sleep(1)


def check_cooldown():
    """若本机处于小红书风控冷却期，立即停止（H5 快读与 MCP 共用）。"""
    target = STATE_DIR / "rate.json"
    if not target.exists():
        return
    data = json.loads(target.read_text(encoding="utf-8"))
    now = time.time()
    if data.get("blocked_until", 0) > now:
        raise ForumError(f"小红书风控冷却中，约 {int(data['blocked_until'] - now) // 60 + 1} 分钟后再用；"
                         "或请用户先在小红书官方页面完成验证。")


def wait_for_request():
    """跨调用限速；风控冷却期内直接停止。"""
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    check_cooldown()
    target = STATE_DIR / "rate.json"
    data = json.loads(target.read_text(encoding="utf-8")) if target.exists() else {}
    now = time.time()
    time.sleep(max(0, MIN_INTERVAL - (now - data.get("last_request", 0))))
    target.write_text(json.dumps({"last_request": time.time()}), encoding="utf-8")


def record_challenge():
    """记录风控冷却，所有任务共同遵守。"""
    (STATE_DIR / "rate.json").write_text(json.dumps(
        {"last_request": time.time(), "blocked_until": time.time() + CHALLENGE_PAUSE}), encoding="utf-8")


def post_rpc(payload, session_id="", timeout=30):
    """向本机 MCP 服务发送一条 JSON-RPC，兼容普通 JSON 和 SSE 两种响应。"""
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    if session_id:
        headers["Mcp-Session-Id"] = session_id
    with urlopen(Request(MCP_URL, json.dumps(payload).encode(), headers), timeout=timeout) as response:
        body = response.read().decode("utf-8")
        session_id = response.headers.get("Mcp-Session-Id", session_id)
    if not body.strip():
        return session_id, {}
    if not body.lstrip().startswith("{"):
        body = [line[5:].strip() for line in body.splitlines() if line.startswith("data:")][-1]
    return session_id, json.loads(body)


def call_tool_text(name, arguments):
    """调用一个工具，返回 (是否出错, 文本结果)。"""
    wait_for_request()
    try:
        session_id, _ = post_rpc({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "forum-browsing", "version": "1"}}})
        post_rpc({"jsonrpc": "2.0", "method": "notifications/initialized"}, session_id)
        _, reply = post_rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                             "params": {"name": name, "arguments": arguments}}, session_id, CALL_TIMEOUT)
    except (URLError, TimeoutError) as error:
        raise ForumError(f"连接小红书服务失败（{type(error).__name__}）。") from None
    result = reply.get("result", {})
    return bool(result.get("isError")), (result.get("content") or [{}])[0].get("text", "")


def login_status():
    """核实服务端登录状态，只返回是否登录和用户名。"""
    is_error, text = call_tool_text("check_login_status", {})
    logged_in = not is_error and "已登录" in text and "未登录" not in text
    username = next((line.split(":", 1)[1].strip() for line in text.splitlines() if line.startswith("用户名")), None)
    return {"logged_in": logged_in, "username": username if logged_in else None}


def call_tool(name, arguments):
    """调用一个只读工具并解析结果；风控与登录问题转为明确的错误。"""
    is_error, text = call_tool_text(name, arguments)
    if not is_error and text.lstrip().startswith("{"):
        return json.loads(text)
    if any(word in text for word in ("验证", "captcha", "风控", "安全限制")):
        record_challenge()
        raise ForumError(f"小红书要求安全验证，已暂停 {CHALLENGE_PAUSE // 60} 分钟；请用户在小红书官方页面完成验证。"
                         f"原始提示：{text[:200]}")
    if "登录" in text:
        raise ForumError(f"小红书未登录或登录失效，请用户扫码：{login_hint()}。原始提示：{text[:200]}")
    raise ForumError(f"{name} 失败：{text[:300]}")


def login_hint():
    """扫码登录命令：登录工具读取 COOKIES_PATH 决定 Cookie 存放位置。"""
    if sys.platform == "win32":
        return f'在 PowerShell 运行 $env:COOKIES_PATH="{COOKIES_FILE}"; & "{LOGIN_EXE}"，用手机小红书扫码'
    return f'在终端运行 COOKIES_PATH="{COOKIES_FILE}" "{LOGIN_EXE}"，用手机小红书扫码'


def note_url(note_id, token, source="pc_search"):
    """可直接传给 topic 的笔记链接。"""
    return f"https://www.xiaohongshu.com/explore/{note_id}?xsec_token={token}&xsec_source={source}"


SHORT_HOSTS = {"xhslink.com", "www.xhslink.com", "xhslink.cn", "www.xhslink.cn"}
ALLOWED_REDIRECT_HOSTS = {"xhslink.com", "xhslink.cn", ".xiaohongshu.com", ".rednote.com"}


def _unwrap_login_redirect(url):
    """若链接落在了 /login?redirectPath=...，安全解出内层小红书笔记链接。"""
    parts = urlsplit(url)
    if parts.path.rstrip("/") != "/login":
        return url
    redirect_path = parse_qs(parts.query).get("redirectPath", [""])[0].strip()
    if not redirect_path:
        return url
    inner = urljoin(url, redirect_path)
    inner_parts = urlsplit(inner)
    inner_host = (inner_parts.hostname or "").rstrip(".").lower()
    if inner_parts.scheme.lower() in ("http", "https") and _host_allowed(inner_host, ALLOWED_REDIRECT_HOSTS):
        return inner
    return url


def parse_note_url(url):
    """从笔记链接取 (笔记 ID, xsec_token)；xhslink 短链先安全展开，并解包 login?redirectPath= 跳转。"""
    text = (url or "").strip()
    candidate = text if "://" in text else f"https://{text}"
    parsed = urlsplit(candidate)
    host = (parsed.hostname or "").rstrip(".").lower()
    if host in SHORT_HOSTS:
        if parsed.scheme.lower() not in ("http", "https"):
            raise ForumError(f"拒绝非 http/https 短链：{url}")
        try:
            url = resolve_short_url(
                candidate,
                SHORT_HOSTS,
                ALLOWED_REDIRECT_HOSTS,
                headers={"User-Agent": "Mozilla/5.0"},
                method="GET",
                timeout=30,
                proxy=resolve_proxy(""),
            )
        except ValueError as error:
            raise ForumError(str(error)) from None
    url = _unwrap_login_redirect(url)
    parts = urlsplit(url)
    note_id = next((parts.path[len(prefix):].strip("/").split("/")[0]
                    for prefix in NOTE_PATH_PREFIXES if parts.path.startswith(prefix)), "")
    token = parse_qs(parts.query).get("xsec_token", [""])[0]
    if not note_id or not token:
        raise ForumError(f"链接缺少笔记 ID 或 xsec_token，请用 search/feed 输出的 url 或完整分享链接：{url}")
    return note_id, token


def count(value):
    """小红书的计数字段可能是空串或「1.2万」，无法换算时返回 None。"""
    text = str(value or "").strip()
    if text.endswith("万"):
        return int(float(text[:-1]) * 10000)
    return int(text) if text.isdigit() else None


def digest_card(feed):
    """搜索结果或列表中的一条笔记。"""
    card = feed.get("noteCard") or {}
    user, interact = card.get("user") or {}, card.get("interactInfo") or {}
    comments = count(interact.get("commentCount"))
    return {
        "id": feed.get("id"), "title": card.get("displayTitle"),
        "url": note_url(feed.get("id"), feed.get("xsecToken")),
        "author": user.get("nickname"), "author_ref": f"user:{user.get('userId')}:{feed.get('xsecToken')}",
        "type": "视频" if card.get("type") == "video" else "图文",
        "posts_count": comments + 1 if comments is not None else None,
        "reactions": count(interact.get("likedCount")), "collects": count(interact.get("collectedCount")),
    }


def _extract_pic_url(item):
    """从图片对象里按优先级取 URL（兼容 H5 infoList/originUrl 与 PC urlDefault/urlPre）。"""
    if isinstance(item, str):
        return item.strip()
    if not isinstance(item, dict):
        return ""
    infos = item.get("infoList") if isinstance(item.get("infoList"), list) else []
    h5_detail = next((p.get("url") for p in infos if isinstance(p, dict) and p.get("imageScene") == "H5_DTL"), None)
    first_info = next((p.get("url") for p in infos if isinstance(p, dict) and p.get("url")), None)
    for value in (item.get("originUrl"), h5_detail, item.get("url"), item.get("urlDefault"), first_info, item.get("urlPre")):
        if isinstance(value, str) and value.strip() and len(value.strip()) <= 4096:
            return value.strip()
    return ""


def extract_image_urls(items):
    """从 note.imageList 或 comment.pictures 提取去重后的图片地址，小红书 CDN 链接升级为 HTTPS。"""
    urls = []
    for item in items or []:
        raw_url = _extract_pic_url(item)
        if not raw_url:
            continue
        parsed = urlsplit(raw_url)
        host = (parsed.hostname or "").rstrip(".").lower()
        if parsed.scheme.lower() == "http" and _host_allowed(host, ALLOWED_IMAGE_HOSTS):
            raw_url = urlunsplit(("https", parsed.netloc, parsed.path, parsed.query, parsed.fragment))
        if raw_url not in urls:
            urls.append(raw_url)
    return urls


def _validate_image_url(url):
    """校验图片下载地址：仅放行允许的小红书 CDN 主机、默认端口与公网 IP。"""
    parsed = urlsplit((url or "").strip())
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"拒绝非 http/https 图片协议：{scheme or '空'}")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("拒绝包含 userinfo 的图片 URL")
    try:
        explicit_port = parsed.port
    except ValueError:
        raise ValueError("拒绝包含无效端口的图片 URL") from None
    default_port = 443 if scheme == "https" else 80
    if explicit_port is not None and explicit_port != default_port:
        raise ValueError(f"拒绝非默认图片端口：{explicit_port}")
    host = (parsed.hostname or "").rstrip(".").lower()
    if not _host_allowed(host, ALLOWED_IMAGE_HOSTS):
        raise ValueError(f"拒绝不允许的图片主机：{host or '空'}")
    _assert_public_host(host, default_port, allow_fake_ip=True)
    netloc = f"[{host}]" if ":" in host else host
    return urlunsplit((scheme, netloc, parsed.path or "/", parsed.query, ""))


def fetch_image(url, timeout=IMAGE_TIMEOUT):
    """安全下载单张笔记图片（禁自动重定向、逐跳校验域名与公网 IP、限制体积与类型）。"""
    current = _validate_image_url(url)
    proxy = resolve_proxy("")
    handlers = ([ProxyHandler({"http": proxy, "https": proxy})] if proxy else []) + [_NoRedirectHandler()]
    opener = build_opener(*handlers)
    for hop in range(MAX_IMAGE_REDIRECTS + 1):
        req = Request(current, headers={"User-Agent": "Mozilla/5.0"})
        try:
            with opener.open(req, timeout=timeout) as response:
                content_type = (response.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                if not content_type.startswith("image/"):
                    raise ForumError(f"响应不是图片（Content-Type: {content_type or '空'}）")
                data = response.read(MAX_IMAGE_BYTES + 1)
                if len(data) > MAX_IMAGE_BYTES:
                    raise ForumError(f"图片超过 {MAX_IMAGE_BYTES // (1024 * 1024)} MiB 上限")
                if not data:
                    raise ForumError("图片响应为空")
                suffix = IMAGE_CONTENT_TYPES.get(content_type)
                if not suffix:
                    path_suffix = Path(urlsplit(current).path).suffix.lower()
                    suffix = ".jpg" if path_suffix == ".jpeg" else (path_suffix if path_suffix in VALID_IMAGE_SUFFIXES else ".webp")
                return data, suffix
        except HTTPError as error:
            location = error.headers.get("Location") if error.headers else None
            code = error.code
            error.close()
            if code in (301, 302, 303, 307, 308) and location:
                if hop >= MAX_IMAGE_REDIRECTS:
                    raise ForumError(f"图片重定向超过 {MAX_IMAGE_REDIRECTS} 次上限") from None
                current = _validate_image_url(urljoin(current, location))
                continue
            raise ForumError(f"下载图片失败（HTTP {code}）") from None
    raise ForumError(f"图片重定向超过 {MAX_IMAGE_REDIRECTS} 次上限")


def safe_note_id(note_id):
    """把笔记 ID 规整为可用于目录名和文件名的安全标识。"""
    return re.sub(r"[^A-Za-z0-9_-]+", "_", str(note_id or "note")).strip("_") or "note"


def save_note_images(note_id, urls, save_dir):
    """把笔记正文图片保存到目标目录，返回 (成功文件路径列表, 失败记录列表)。"""
    target_dir = Path(save_dir)
    try:
        target_dir.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        return [], [{"index": 0, "url": "", "error": f"创建图片目录失败：{error}"}]
    safe_id = safe_note_id(note_id)
    files, errors = [], []
    for index, url in enumerate(urls, 1):
        try:
            data, suffix = fetch_image(url)
            path = target_dir / f"{safe_id}-{index:02d}{suffix}"
            path.write_bytes(data)
            files.append(str(path))
        except (ForumError, ValueError, URLError, OSError) as error:
            errors.append({"index": index, "url": url, "error": str(error)})
    return files, errors


def _extract_initial_state(html):
    """用括号配对从公开 HTML 中提取 window.__INITIAL_STATE__ JSON 对象文本。"""
    marker = "window.__INITIAL_STATE__"
    idx = html.find(marker)
    if idx < 0:
        return None
    eq_idx = html.find("=", idx + len(marker))
    start = html.find("{", eq_idx + 1) if eq_idx >= 0 else -1
    if start < 0:
        return None
    depth, in_str, escaped = 0, False, False
    for i in range(start, len(html)):
        ch = html[i]
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return html[start:i + 1]
    return None


def _replace_undefined_outside_strings(text):
    """把 JSON 对象字符串之外的 JS undefined 词元替换为 null。"""
    out = []
    in_str, escaped, i, n = False, False, 0, len(text)
    ident_chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$"
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
            i += 1
            continue
        if (text.startswith("undefined", i)
                and (i == 0 or text[i - 1] not in ident_chars)
                and (i + 9 >= n or text[i + 9] not in ident_chars)):
            out.append("null")
            i += 9
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _fetch_h5_html(url, timeout=H5_TIMEOUT):
    """用 iPhone Safari UA 拉取公开小红书笔记 H5 页面（禁自动跳转、逐跳白名单与公网 IP 校验）。"""
    current = (url or "").strip()
    if "://" not in current:
        current = f"https://{current}"
    proxy = resolve_proxy("")
    handlers = ([ProxyHandler({"http": proxy, "https": proxy})] if proxy else []) + [_NoRedirectHandler()]
    opener = build_opener(*handlers)
    for hop in range(H5_MAX_REDIRECTS + 1):
        parsed = urlsplit(current)
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https"):
            raise ForumError(f"拒绝非 http/https 链接：{scheme or '空'}")
        if parsed.username is not None or parsed.password is not None:
            raise ForumError("拒绝包含 userinfo 的链接")
        try:
            explicit_port = parsed.port
        except ValueError:
            raise ForumError("拒绝包含无效端口的链接") from None
        default_port = 443 if scheme == "https" else 80
        if explicit_port is not None and explicit_port != default_port:
            raise ForumError(f"拒绝非默认端口：{explicit_port}")
        host = (parsed.hostname or "").rstrip(".").lower()
        if not _host_allowed(host, H5_ALLOWED_HOSTS):
            raise ForumError(f"跳转到了不允许的主机：{host or '空'}")
        _assert_public_host(host, default_port, allow_fake_ip=True)
        netloc = f"[{host}]" if ":" in host else host
        normalized = urlunsplit((scheme, netloc, parsed.path or "/", parsed.query, ""))
        req = Request(normalized, headers={
            "User-Agent": H5_USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7",
            "Cache-Control": "no-cache",
        })
        try:
            with opener.open(req, timeout=timeout) as response:
                declared = response.headers.get("Content-Length") or "0"
                if declared.isdigit() and int(declared) > H5_MAX_HTML_BYTES:
                    raise ForumError("小红书页面超过大小限制")
                data = response.read(H5_MAX_HTML_BYTES + 1)
                if len(data) > H5_MAX_HTML_BYTES:
                    raise ForumError("小红书页面超过大小限制")
                return data.decode("utf-8", "replace"), response.geturl()
        except HTTPError as error:
            location = error.headers.get("Location") if error.headers else None
            code = error.code
            error.close()
            if code in (301, 302, 303, 307, 308) and location:
                if hop >= H5_MAX_REDIRECTS:
                    raise ForumError("小红书链接跳转次数过多") from None
                current = urljoin(normalized, location)
                continue
            raise ForumError(f"H5 页面请求失败：HTTP {code}") from None
    raise ForumError("小红书链接跳转次数过多")


def load_h5_note_data(url):
    """免登录读取单篇公开笔记的 H5 INITIAL_STATE，返回 (data, final_url)。"""
    html, final_url = _fetch_h5_html(url)
    raw_state = _extract_initial_state(html)
    if not raw_state:
        raise ForumError("H5 页面未包含 INITIAL_STATE（可能需要登录或验证）")
    state = json.loads(_replace_undefined_outside_strings(raw_state))
    note_data = (state.get("noteData") or {}).get("data") or {}
    note = note_data.get("noteData")
    comments = note_data.get("commentData") or {}
    if not note and (state.get("note") or {}).get("noteDetailMap"):
        detail_map = state["note"]["noteDetailMap"]
        first_key = next(iter(detail_map), None)
        entry = detail_map.get(first_key) or {} if first_key else {}
        note = entry.get("note")
        comments = entry.get("comments") or {}
    if not note:
        raise ForumError("H5 页面中未找到笔记数据")
    return {"note": note, "comments": comments}, final_url


def _account_id(user):
    """提取账号唯一标识，用于区分博主本人（不按昵称猜）。"""
    if not isinstance(user, dict):
        return ""
    for key in ("userId", "user_id", "id"):
        value = user.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, int) and not isinstance(value, bool):
            return str(value)
    return ""


def _build_note_result(note_id, token, data, source, raw, save_images=None, skip_images=False):
    """把 MCP 或 H5 拿到的 {note, comments} 统一整理为输出结构与评论覆盖率。"""
    note, comments = data.get("note") or {}, data.get("comments") or {}
    user = note.get("user") or note.get("userInfo") or {}
    author_id = _account_id(user)
    interact = note.get("interactInfo") or {}
    image_list = note.get("imageList") or []
    image_urls = extract_image_urls(image_list)
    nickname = user.get("nickname") or user.get("nickName")
    note_time = note.get("time")
    if isinstance(note_time, (int, float)) and note_time > 1e11:
        note_time = note_time / 1000
    body_post = {"n": 1, "author": nickname,
                 "time": local_time(note_time) if note_time else None,
                 "reactions": count(interact.get("likedCount") or interact.get("niceCount")), "reply_to": None,
                 "text": (note.get("title") or "") + "\n" + (note.get("desc") or ""), "links": [],
                 "images": len(image_list), "ip": note.get("ipLocation")}
    if image_urls:
        body_post["image_urls"] = image_urls
    if image_urls and not skip_images:
        target_dir = Path(save_images) if save_images else DEFAULT_IMAGES_DIR / safe_note_id(note_id)
        image_files, image_errors = save_note_images(note_id, image_urls, target_dir)
        body_post["image_files"] = image_files
        if image_errors:
            body_post["image_errors"] = image_errors
    posts = [body_post]
    roots = comments if isinstance(comments, list) else (comments.get("list") or comments.get("comments") or [])
    comment_dict = comments if isinstance(comments, dict) else {}
    seen = set()
    threads, replies, partial_threads = 0, 0, 0
    for comment in roots:
        if not isinstance(comment, dict):
            continue
        cid = comment.get("id")
        if cid and cid in seen:
            continue
        if cid:
            seen.add(cid)
        threads += 1
        item = digest_comment(comment, len(posts) + 1, None, author_id=author_id)
        posts.append(item)
        parent = item["n"]
        sub_list = comment.get("subComments") or comment.get("sub_comments") or comment.get("replies") or []
        shown = 0
        for reply in sub_list:
            if not isinstance(reply, dict):
                continue
            rid = reply.get("id")
            if rid and rid in seen:
                continue
            if rid:
                seen.add(rid)
            shown += 1
            replies += 1
            posts.append(digest_comment(reply, len(posts) + 1, parent, author_id=author_id))
        expected = count(comment.get("subCommentCount") or comment.get("sub_comment_count"))
        if (expected is not None and shown < expected) or comment.get("subCommentHasMore") is True:
            partial_threads += 1
    total = count(comment_dict.get("commentCount"))
    if total is None:
        total = count(interact.get("commentCount"))
    root_total = count(comment_dict.get("commentCountL1"))
    read_comments = threads + replies
    has_more = (comment_dict.get("hasMore") is True or comment_dict.get("has_more") is True
                or (root_total is not None and threads < root_total)
                or (total is not None and read_comments < total))
    partial = has_more or partial_threads > 0
    coverage = {
        "read": read_comments,
        "total": total,
        "threads": threads,
        "rootTotal": root_total,
        "replies": replies,
        "partialThreads": partial_threads,
        "partial": partial,
    }
    resolved_id = note.get("noteId") or note_id
    resolved_token = token or note.get("xsecToken") or ""
    result = {
        "id": resolved_id, "title": note.get("title"),
        "url": note_url(resolved_id, resolved_token) if resolved_token else "",
        "created": posts[0]["time"], "tags": [], "type": "视频" if note.get("type") == "video" else "图文",
        "author_ref": f"user:{author_id}:{resolved_token}" if author_id and resolved_token else "",
        "collects": count(interact.get("collectedCount")),
        "posts_count": total + 1 if total is not None else None,
        "read_count": len(posts), "missing_post_ids": [],
        "complete": total is not None and read_comments == total and not partial,
        "coverage": coverage,
        "source": source,
        "related": [], "posts": posts,
    }
    if note.get("video"):
        result.update(digest_video(note["video"]))
    if raw:
        result["raw"] = data
    return result


def digest_comment(comment, number, reply_to, author_id=""):
    """一条评论或楼中楼回复。"""
    text, links, _ = html_digest(comment.get("content"))
    pictures = comment.get("pictures") or []
    image_urls = extract_image_urls(pictures)
    user = comment.get("userInfo") or comment.get("user") or {}
    stamp = comment.get("createTime") or comment.get("time")
    if isinstance(stamp, (int, float)) and stamp > 1e11:
        stamp = stamp / 1000
    item = {"n": number, "author": user.get("nickname") or user.get("nickName"),
            "time": local_time(stamp) if stamp else None,
            "reactions": count(comment.get("likeCount") or comment.get("likeViewCount")),
            "reply_to": reply_to, "text": text,
            "links": links, "images": len(pictures), "ip": comment.get("ipLocation")}
    if author_id and _account_id(user) == author_id:
        item["is_author"] = True
    if image_urls:
        item["image_urls"] = image_urls
    return item


def pick_mp4(media):
    """从各编码档里挑一个带音轨的 MP4；fmp4 档常没有音轨，不选。"""
    for streams in (media.get("stream") or {}).values():
        for stream in streams or []:
            if stream.get("format") == "mp4" and stream.get("audioCodec") and stream.get("masterUrl"):
                return stream["masterUrl"]
    return None


def fetch_subtitle(subtitles):
    """下载一份 SRT 字幕，返回 (来源说明, 原文)；没有或下载失败时原文为空。"""
    for key in SUBTITLE_KEYS + tuple(k for k in subtitles if k not in SUBTITLE_KEYS):
        entry = next((item for item in subtitles.get(key) or [] if item.get("url")), None)
        if not entry:
            continue
        label = f"小红书平台字幕（{key}，{entry.get('language') or '未知语言'}）"
        try:
            with urlopen(Request(entry["url"]), timeout=SUBTITLE_TIMEOUT) as response:
                return label, response.read().decode("utf-8", "replace")
        except (URLError, OSError) as error:
            return f"{label}下载失败：{error}", ""
    return "无字幕", ""


def digest_video(video):
    """视频笔记的时长、MP4 地址与带时间戳的字幕；地址带签名，过一段时间会失效。"""
    media = video.get("media") or {}
    seconds = (video.get("capa") or {}).get("duration") or (media.get("video") or {}).get("duration")
    label, text = fetch_subtitle(video.get("subtitles") or {})
    lines = transcript_lines(text) if text else []
    return {"duration": clock(seconds) if seconds else None, "video_url": pick_mp4(media),
            "transcript_source": label + ("（解析为空）" if text and not lines else ""), "transcript": lines}


def read_note(url, read_all, raw, save_images=None, skip_images=False):
    """读取一篇笔记：非 --all 时优先走免登录 H5 快读；失败或视频笔记回退 xiaohongshu-mcp。"""
    check_cooldown()
    if not read_all:
        h5_error = None
        try:
            data, final_url = load_h5_note_data(url)
            note = data.get("note") or {}
            # 视频笔记需要 MCP 取视频直链与字幕；图文直接走免登录 H5 快读。
            if note.get("type") != "video":
                note_id = note.get("noteId") or ""
                token = note.get("xsecToken") or ""
                if not note_id or not token:
                    try:
                        parsed_id, parsed_token = parse_note_url(final_url)
                    except ForumError:
                        try:
                            parsed_id, parsed_token = parse_note_url(url)
                        except ForumError:
                            parsed_id, parsed_token = "", ""
                    note_id = note_id or parsed_id
                    token = token or parsed_token
                return _build_note_result(note_id, token, data, "h5_public", raw, save_images, skip_images)
        except (ForumError, ValueError, URLError, OSError, json.JSONDecodeError) as error:
            h5_error = error
        if h5_error is not None:
            LOGGER.info("H5 免登录读取未成功（%s），回退本机 xiaohongshu-mcp。", h5_error)
    ensure_service()
    note_id, token = parse_note_url(url)
    arguments = {"feed_id": note_id, "xsec_token": token}
    if read_all:
        arguments.update(load_all_comments=True, limit=ALL_COMMENTS_LIMIT, click_more_replies=True)
    data = call_tool("get_feed_detail", arguments).get("data", {})
    return _build_note_result(note_id, token, data, "mcp", raw, save_images, skip_images)


def search(args):
    """关键词搜索；小红书只返回一页，has_more 无法得知。"""
    filters = {key: value for key, value in (("sort_by", args.sort), ("publish_time", args.time),
                                              ("note_type", args.type)) if value}
    arguments = {"keyword": args.query, **({"filters": filters} if filters else {})}
    data = call_tool("search_feeds", arguments)
    result = {"query": args.query, "page": 1, "has_more": None,
              "topics": [digest_card(feed) for feed in data.get("feeds", []) if feed.get("modelType") == "note"]}
    if args.raw:
        result["raw"] = data
    return result


def read_feeds(feeds):
    """首页推荐，或某个作者主页的笔记列表。"""
    results = {}
    for feed in feeds:
        if feed == "home":
            data = call_tool("list_feeds", {})
            results[feed] = [digest_card(item) for item in data.get("feeds", [])]
            continue
        kind, _, rest = feed.partition(":")
        user_id, _, token = rest.partition(":")
        if kind != "user" or not user_id or not token:
            raise ForumError(f"不支持的列表：{feed}；用 home，或 search/topic 输出的 author_ref")
        data = call_tool("user_profile", {"user_id": user_id, "xsec_token": token})
        basic = data.get("userBasicInfo") or {}
        results[feed] = {"author": basic.get("nickname"), "desc": basic.get("desc"),
                         "stats": {item.get("name"): item.get("count") for item in data.get("interactions") or []},
                         "notes": [digest_card(item) for item in data.get("feeds", [])]}
    return {"feeds": results}


def parse_args():
    """解析命令行，命令与 linuxdo.py 保持一致。"""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--output", type=Path, help="结果写入文件；默认打印到标准输出")
    parser.add_argument("--raw", action="store_true", help="附带服务原始响应")
    commands = parser.add_subparsers(dest="command", required=True)
    search_parser = commands.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--sort", choices=["综合", "最新", "最多点赞", "最多评论", "最多收藏"])
    search_parser.add_argument("--time", choices=["不限", "一天内", "一周内", "半年内"])
    search_parser.add_argument("--type", choices=["不限", "视频", "图文"])
    topic_parser = commands.add_parser("topic")
    topic_parser.add_argument("urls", nargs="+", help="笔记链接（search/feed 输出的 url 或分享链接）")
    topic_parser.add_argument("--all", action="store_true", help="加载全部一级评论并展开回复（较慢）")
    topic_parser.add_argument("--save-images", type=Path,
                              help="指定笔记正文图片下载目录（默认下载到 ~/.forum-browsing/xhs/images/<笔记ID>/）")
    topic_parser.add_argument("--no-images", action="store_true",
                              help="跳过默认的正文图片下载，仅返回 image_urls")
    commands.add_parser("feed").add_argument("feeds", nargs="*", default=["home"],
                                             help="home，或 user:<用户ID>:<令牌>（取自 author_ref）")
    commands.add_parser("status")
    return parser.parse_args()


def main():
    """运行 CLI；只调用读取类工具，不点赞、不评论、不发布。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    args = parse_args()
    if not require_writable(STATE_DIR, args.output):
        return 2
    try:
        if args.command == "topic":
            result = {"topics": [read_note(url, args.all, args.raw, args.save_images, args.no_images)
                                 for url in args.urls]}
        else:
            ensure_service()
            if args.command == "search":
                result = search(args)
            elif args.command == "status":
                result = login_status()
            else:
                result = read_feeds(args.feeds)
        emit(result, args.output)
        return 0
    except ForumError as error:
        LOGGER.error("%s", error)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
