# /// script
# requires-python = ">=3.10"
# dependencies = ["scrapling[fetchers]==0.5.1"]
# ///
"""读取即刻动态（topic 默认走 m.okjike.com __NEXT_DATA__ 免登录快读，失败回退 Chrome）与搜索。"""

import argparse
import json
import logging
import re
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urljoin, urlsplit, urlunsplit
from urllib.request import ProxyHandler, Request, build_opener

from browser_common import Capture, Site
from common import (
    STATE_ROOT,
    _NoRedirectHandler,
    _assert_public_host,
    _host_allowed,
    emit,
    excerpt,
    local_time,
    resolve_proxy,
)

ORIGIN = "https://web.okjike.com"
MOBILE_ORIGIN = "https://m.okjike.com"
ALLOWED_SSR_HOSTS = {".okjike.com"}
POST_ID_RE = re.compile(r"^[a-fA-F0-9]{24}$")
POST_PATH_RE = re.compile(r"/originalPosts/([a-fA-F0-9]{24})")
NEXT_DATA_RE = re.compile(r'<script[^>]*id="__NEXT_DATA__"[^>]*>(.*?)</script>', re.S | re.I)
SSR_MAX_HTML_BYTES = 5 * 1024 * 1024
SSR_MAX_REDIRECTS = 4
SSR_TIMEOUT = 15
LOGGER = logging.getLogger("forum_browsing")
API_HOST = "api.ruguoapp.com"
SEARCH = "/1.0/search/integrate"
DETAIL = "/1.0/originalPosts/get"
COMMENTS = ("/1.0/comments/list", "/1.0/comments/listPrimary")
STATUS_QUERY = "即刻"
SITE = Site(name="即刻", state_dir=STATE_ROOT / "jike", base_url=ORIGIN)
CAPTURE_SECONDS = 18
LOGIN_TIMEOUT = 600


def capture(page, path, endpoints):
    """只收集当前页面发出的指定业务请求，不读取认证头。"""
    with Capture(page, endpoints, host=API_HOST) as captured:
        SITE.wait_for_request()
        page.goto(ORIGIN + path, wait_until="domcontentloaded")
        deadline = time.monotonic() + CAPTURE_SECONDS
        while time.monotonic() < deadline:
            arrived = {key for key, items in captured.responses.items() if items}
            if arrived and (DETAIL not in endpoints or DETAIL in arrived and arrived.intersection(COMMENTS)):
                break
            if "/login" in page.url and SEARCH in endpoints:
                raise RuntimeError("need_login")
            page.wait_for_timeout(250)
        result = {}
        for key, items in captured.responses.items():
            if not items:
                continue
            response = items[-1]
            if response.status == 429:
                SITE.record_rate_limit(response.headers)
            if response.status == 401:
                raise RuntimeError("need_login")
            if response.status >= 400:
                raise RuntimeError(f"{key} HTTP {response.status}")
            result[key] = response.json()
        return result


def digest(item):
    """提取动态或评论的公开字段。"""
    return {"id": item["id"], "author": (item.get("user") or {}).get("screenName"),
            "text": item.get("content", ""), "created_at": local_time(item.get("createdAt"))}


def summary(item):
    """将原创动态转换为话题摘要，即刻无独立标题时取正文首行。"""
    content = item.get("content") or ""
    count = item.get("commentCount")
    title = next((line.strip() for line in content.splitlines() if line.strip()), "")
    return digest(item) | {"title": excerpt(title) or "即刻动态", "summary": excerpt(content),
                           "replies": count, "posts_count": None if count is None else 1 + count,
                           "created": local_time(item.get("createdAt")),
                           "url": ORIGIN + "/originalPosts/" + item["id"]}


def parse_post_id(target):
    """接受 24 位动态 ID 或 okjike.com/originalPosts/<ID> 链接。"""
    text = (target or "").strip()
    if POST_ID_RE.fullmatch(text):
        return text
    parsed = urlsplit(text if "://" in text else "https://" + text)
    host = (parsed.hostname or "").rstrip(".").lower()
    if _host_allowed(host, ALLOWED_SSR_HOSTS):
        match = POST_PATH_RE.search(parsed.path)
        if match:
            return match.group(1)
    raise ValueError("请输入 24 位动态 ID 或即刻动态链接")


def _extract_picture_urls(pictures):
    """从即刻 pictures 字段提取去重后的图片地址。"""
    urls = []
    for pic in pictures or []:
        if not isinstance(pic, dict):
            continue
        for key in ("picUrl", "middlePicUrl", "largePicUrl", "smallPicUrl", "thumbnailUrl"):
            value = pic.get(key)
            if isinstance(value, str) and value.strip().startswith(("https://", "http://")):
                url = value.strip()
                if url not in urls:
                    urls.append(url)
                break
    return urls


def _fetch_mobile_html(url, proxy="", timeout=SSR_TIMEOUT):
    """免登录拉取 m.okjike.com 动态页面（禁自动跳转、逐跳域名与公网 IP 校验）。"""
    current = url
    handlers = ([ProxyHandler({"http": proxy, "https": proxy})] if proxy else []) + [_NoRedirectHandler()]
    opener = build_opener(*handlers)
    for hop in range(SSR_MAX_REDIRECTS + 1):
        parsed = urlsplit(current)
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https"):
            raise RuntimeError(f"拒绝非 http/https 链接：{scheme or '空'}")
        if parsed.username is not None or parsed.password is not None:
            raise RuntimeError("拒绝包含 userinfo 的链接")
        try:
            explicit_port = parsed.port
        except ValueError:
            raise RuntimeError("拒绝包含无效端口的链接") from None
        default_port = 443 if scheme == "https" else 80
        if explicit_port is not None and explicit_port != default_port:
            raise RuntimeError(f"拒绝非默认端口：{explicit_port}")
        host = (parsed.hostname or "").rstrip(".").lower()
        if not _host_allowed(host, ALLOWED_SSR_HOSTS):
            raise RuntimeError(f"跳转到了不允许的主机：{host or '空'}")
        _assert_public_host(host, default_port, allow_fake_ip=True)
        netloc = f"[{host}]" if ":" in host else host
        normalized = urlunsplit((scheme, netloc, parsed.path or "/", parsed.query, ""))
        req = Request(normalized, headers={
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
                          "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9",
        })
        try:
            with opener.open(req, timeout=timeout) as response:
                declared = response.headers.get("Content-Length") or "0"
                if declared.isdigit() and int(declared) > SSR_MAX_HTML_BYTES:
                    raise RuntimeError("即刻页面超过大小限制")
                data = response.read(SSR_MAX_HTML_BYTES + 1)
                if len(data) > SSR_MAX_HTML_BYTES:
                    raise RuntimeError("即刻页面超过大小限制")
                return data.decode("utf-8", "replace")
        except HTTPError as error:
            location = error.headers.get("Location") if error.headers else None
            code = error.code
            error.close()
            if code in (301, 302, 303, 307, 308) and location:
                if hop >= SSR_MAX_REDIRECTS:
                    raise RuntimeError("即刻页面跳转次数过多") from None
                current = urljoin(normalized, location)
                continue
            raise RuntimeError(f"即刻移动端页面请求失败：HTTP {code}") from None
    raise RuntimeError("即刻页面跳转次数过多")


def floor(item, number, parent):
    """提取一层的正文、互动数、引用楼号和媒体信息。"""
    pictures = item.get("pictures") or []
    result = digest(item) | {"n": number, "time": local_time(item.get("createdAt")),
                             "reactions": item.get("likeCount"), "reply_to": parent,
                             "links": [item["linkInfo"]["linkUrl"]] if
                             (item.get("linkInfo") or {}).get("linkUrl") else [],
                             "images": len(pictures)}
    image_urls = _extract_picture_urls(pictures)
    if image_urls:
        result["image_urls"] = image_urls
    return result


def read_topic_ssr(target, proxy=""):
    """免登录读取 m.okjike.com/originalPosts/<ID> 的 __NEXT_DATA__（含正文、图片与可见评论/hotReplies）。"""
    post_id = parse_post_id(target)
    html = _fetch_mobile_html(f"{MOBILE_ORIGIN}/originalPosts/{post_id}", proxy=proxy)
    match = NEXT_DATA_RE.search(html)
    if not match:
        raise RuntimeError("即刻移动端页面未包含 __NEXT_DATA__")
    page_props = ((json.loads(match.group(1)).get("props") or {}).get("pageProps") or {})
    item = page_props.get("post") or page_props.get("originalPost") or {}
    if not isinstance(item, dict) or item.get("id") != post_id:
        raise RuntimeError("即刻移动端页面未包含对应动态详情")
    entries = page_props.get("comments") if isinstance(page_props.get("comments"), list) else []
    posts = [floor(item, 1, None)]
    seen = set()
    partial_threads = 0
    for comment in entries:
        if not isinstance(comment, dict) or not comment.get("id") or comment["id"] in seen:
            continue
        seen.add(comment["id"])
        parent_n = len(posts) + 1
        posts.append(floor(comment, parent_n, 1))
        hot_replies = comment.get("hotReplies") if isinstance(comment.get("hotReplies"), list) else []
        shown_replies = 0
        for reply in hot_replies:
            if not isinstance(reply, dict) or not reply.get("id") or reply["id"] in seen:
                continue
            seen.add(reply["id"])
            shown_replies += 1
            posts.append(floor(reply, len(posts) + 1, parent_n))
        expected = comment.get("replyCount")
        if isinstance(expected, int) and shown_replies < expected:
            partial_threads += 1
    topic = summary(item)
    posts_count = topic["posts_count"]
    complete = posts_count is not None and len(posts) == posts_count and partial_threads == 0
    return topic | {"posts": posts, "read_count": len(posts), "complete": complete,
                    "source": "m_okjike_ssr"}


def session_status(page):
    """受保护搜索返回有效列表时确认登录，其他错误保留原始分类。"""
    try:
        result = capture(page, "/search?" + urlencode({"q": STATUS_QUERY}), {SEARCH})
    except RuntimeError as error:
        if str(error) == "need_login":
            return {"logged_in": False}
        raise
    if not isinstance(result.get(SEARCH, {}).get("data"), list):
        raise RuntimeError("未取得搜索响应，无法确认会话状态")
    return {"logged_in": True}


def read(page, args, ids=None):
    """执行一次搜索，或按 ID 读取动态及首屏评论。"""
    if args.command == "search":
        result = capture(page, "/search?" + urlencode({"q": args.query}), {SEARCH})
        data = result.get(SEARCH, {}).get("data")
        if not isinstance(data, list):
            raise RuntimeError("未取得站内搜索响应")
        topics = []
        for item in data:
            if item.get("type") == "ORIGINAL_POST":
                topic = summary(item)
                topic["hits"] = [{"n": 1, "author": topic["author"], "reactions": item.get("likeCount"),
                                  "blurb": topic["summary"]}]
                topics.append(topic)
        return {"query": args.query, "source": "即刻站内搜索", "page": 1,
                "topics": topics, "has_more": bool(result[SEARCH].get("loadMoreKey"))}
    topics = []
    for raw_target in (ids if ids is not None else args.ids):
        post_id = parse_post_id(raw_target)
        result = capture(page, "/originalPosts/" + post_id, {DETAIL, *COMMENTS})
        item = result.get(DETAIL, {}).get("data")
        if not item or item.get("id") != post_id:
            raise RuntimeError("未取得对应动态详情")
        comments = next((result[k] for k in COMMENTS if k in result), {})
        entries = comments.get("data") or []
        numbers = {comment["id"]: index for index, comment in enumerate(entries, start=2)}
        posts = [floor(item, 1, None)]
        for comment in entries:
            parent = comment.get("replyToComment") or {}
            parent_n = numbers.get(parent.get("id")) if isinstance(parent, dict) and parent else None
            posts.append(floor(comment, numbers[comment["id"]], parent_n if parent else 1))
        topic = summary(item)
        topics.append(topic | {"posts": posts, "read_count": len(posts), "source": "browser",
                               "complete": len(posts) == topic["posts_count"] and not comments.get("loadMoreKey")})
    return {"topics": topics}


def execute(args):
    """topic 优先走 m.okjike.com __NEXT_DATA__ 免登录快读；失败项或其余命令再启动 Chrome。"""
    proxy = resolve_proxy(None)
    if args.command == "topic":
        topics = []
        pending_fallback = []
        for index, raw_target in enumerate(args.ids):
            try:
                post_id = parse_post_id(raw_target)
                topics.append(read_topic_ssr(post_id, proxy=proxy))
            except ValueError:
                raise
            except (RuntimeError, ValueError, URLError, OSError, json.JSONDecodeError) as error:
                LOGGER.info("即刻 m.okjike.com 快读未成功（%s），准备回退浏览器：%s", error, raw_target)
                topics.append(None)
                pending_fallback.append((index, raw_target))
        if not pending_fallback:
            return {"topics": topics}
        with SITE.session_lock(), SITE.browser_session(
                SITE.state_dir / "chrome", proxy, visible=False) as session:
            page = session.context.new_page()
            fallback_result = read(page, args, ids=[raw_target for _, raw_target in pending_fallback])
        for (index, _), item in zip(pending_fallback, fallback_result["topics"]):
            topics[index] = item
        return {"topics": topics}
    with SITE.session_lock(), SITE.browser_session(
            SITE.state_dir / "chrome", proxy, visible=args.command == "login") as session:
        page = session.context.new_page()
        if args.command in ("login", "status"):
            result = session_status(page)
            if args.command == "login" and not result["logged_in"]:
                if "/login" not in page.url:
                    page.goto(ORIGIN + "/login", wait_until="domcontentloaded")
                page = SITE.wait_for_login(session, page,
                    lambda current: current if current.url.startswith(ORIGIN + "/")
                    and "/login" not in current.url else None, LOGIN_TIMEOUT)
                result = session_status(page)
            return result
        return read(page, args)


def main():
    """运行 CLI：topic 优先免登录快读，其余命令打开本站独立 Chrome 配置。"""
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    parser = argparse.ArgumentParser()
    parser.add_argument("--output")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("login")
    commands.add_parser("status")
    commands.add_parser("search").add_argument("query")
    commands.add_parser("topic").add_argument("ids", nargs="+")
    args = parser.parse_args()
    try:
        SITE.check_cooldown(manual=args.command == "login")
        result = execute(args)
        emit({"ok": True, **result}, args.output)
    except Exception as error:
        emit({"ok": False, "error": str(error)}, args.output)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
