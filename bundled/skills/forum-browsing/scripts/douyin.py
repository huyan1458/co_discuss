# /// script
# requires-python = ">=3.10"
# dependencies = ["scrapling[fetchers]==0.5.1"]
# ///
"""抖音客户端：独立 Chrome 会话，截获页面自己发出的数据请求，输出与 linuxdo.py 相同结构的精简摘要。

命令：search（视频搜索，需登录）、topic（读视频文案与热门评论，匿名可用；加 --meta-only 时优先走免登录 iesdouyin H5 快读元信息，不启动浏览器）、status、login。
抖音的 /aweme/ 接口要求页面 JS 计算的签名与设备标识，脚本自己在页面里发请求会被拦
（实测 403 "Blocked by ArgusSecurityPlugin Uifid Not Found"）。所以只打开正常网页，
读取网页自己请求回来的 JSON，不伪造签名。接口与字段参考 OpenCLI clis/douyin（Apache-2.0）。
抖音是国内站，默认不走代理。
"""

import argparse
import json
import logging
import re
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urljoin, urlparse, urlsplit, urlunsplit
from urllib.request import ProxyHandler, Request, build_opener

from browser_common import BadInputError, describe_error, Capture, ChallengeError, NotFoundError, NotLoggedInError, SessionError, Site
from common import (
    STATE_ROOT,
    _NoRedirectHandler,
    _assert_public_host,
    _host_allowed,
    emit,
    find_chrome,
    require_writable,
    resolve_short_url,
)
from video_common import ALL_COMMENTS, DEFAULT_COMMENTS, MAX_TARGETS, build_topic, comment_post, search_item


SITE = Site(
    name="抖音", state_dir=STATE_ROOT / "douyin", base_url="https://www.douyin.com", direct=True,
    min_interval=10, challenge_pause=1800, headful_key="douyin_headful",
    challenge_hint="需要立即恢复时由用户运行 login，在打开的搜索页里亲自完成验证码。",
)
BASE_URL = SITE.base_url
PROFILE_DIR = SITE.state_dir / "chrome-profile"
CAPTURE_TIMEOUT = 15
SCROLL_ROUNDS = 8
SCROLL_PAUSE_MS = 2500
LOGIN_TIMEOUT = 600
SEARCH_LIMIT = 30
LOGIN_COOKIES = {"sessionid", "sessionid_ss"}
VERIFY_QUERY = "咖啡"
SEARCH_RESULTS_JS = "() => document.querySelectorAll('[data-e2e=\"scroll-list\"] li a[href*=\"/video/\"]').length"
VIDEO_ID = re.compile(r"^\d{16,20}$")
VIDEO_PATH = re.compile(r"/(?:share/)?(?:video|note)/(\d{16,20})")
DETAIL_API = "/aweme/v1/web/aweme/detail/"
COMMENT_API = "/aweme/v1/web/comment/list/"
SEARCH_APIS = ("/aweme/v1/web/search/item/", "/aweme/v1/web/general/search/single/")
CAPTCHA_FRAME = re.compile(r"verify\.zijieapi|verify\.snssdk|verifycenter/captcha|/captcha/(?!.*nocaptcha)")
COMMENT_LOGIN_WALL = "登录后可查看更多评论"
LOGIN_WALL = re.compile(r"登录后即可搜索|登录后查看")
CHALLENGE_TEXT = re.compile(r"安全验证|请完成下列验证|拖动滑块|按住左边按钮拖动")
H5_USER_AGENT = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)
H5_SHORT_HOSTS = {"v.douyin.com"}
H5_ALLOWED_HOSTS = {"v.douyin.com", ".douyin.com", ".iesdouyin.com"}
H5_MAX_HTML_BYTES = 5 * 1024 * 1024
H5_TIMEOUT = 15
H5_MAX_REDIRECTS = 5
LOGGER = logging.getLogger("forum_browsing")


def logged_in(session):
    """只看本工具浏览器里是否有登录 Cookie，不输出值。"""
    return SITE.has_cookie(session, LOGIN_COOKIES)


def page_text(page):
    """页面可见文字，用于识别登录墙与验证页。"""
    try:
        return page.evaluate("() => (document.body && document.body.innerText) || ''")
    except Exception:
        return ""


def challenge_present(page):
    """页面上是否有验证码弹窗或验证提示（不记冷却）。"""
    if any(CAPTCHA_FRAME.search(frame.url) for frame in page.frames):
        return True
    if page.evaluate("() => !!document.querySelector('#captcha_container, .captcha_verify_container')"):
        return True
    return bool(CHALLENGE_TEXT.search(page_text(page)[:3000]))


def check_challenge(page):
    """出现验证码时记录冷却并停止，不自动拖滑块。

    页面常驻一个 rmc-nocaptcha 后台框架，不代表弹了验证，所以只认验证码弹窗本身。
    """
    if challenge_present(page):
        SITE.record_challenge()
        raise ChallengeError("抖音弹出安全验证，已停止并冷却 30 分钟；不自动处理验证码。")


def open_page(session, url, paths, manual=False):
    """限速后打开网页并开始截获；返回 (page, capture)。"""
    SITE.wait_for_request(manual)
    page = session.context.pages[0] if session.context.pages else session.context.new_page()
    capture = Capture(page, paths)
    page.goto(url, wait_until="domcontentloaded", timeout=SITE.request_timeout)
    return page, capture


def resolve_video_id(session, target):
    """接受数字 ID、/video/ 链接、modal_id 链接；v.douyin.com 短链交给浏览器跟随跳转。"""
    text = target.strip()
    if VIDEO_ID.match(text):
        return text
    parsed = urlparse(text if "://" in text else "https://" + text)
    if not parsed.hostname or not parsed.hostname.endswith(("douyin.com", "iesdouyin.com")):
        raise BadInputError(f"不是抖音链接或视频 ID：{target}")
    modal = parse_qs(parsed.query).get("modal_id", [""])[0]
    match = VIDEO_PATH.search(parsed.path)
    if match or VIDEO_ID.match(modal):
        return match.group(1) if match else modal
    if parsed.hostname == "v.douyin.com":
        SITE.wait_for_request()
        page = session.context.new_page()
        page.goto(parsed.geturl(), wait_until="domcontentloaded", timeout=SITE.request_timeout)
        final = urlparse(page.url)
        page.close()
        match = VIDEO_PATH.search(final.path)
        modal = parse_qs(final.query).get("modal_id", [""])[0]
        if match or VIDEO_ID.match(modal):
            return match.group(1) if match else modal
    raise BadInputError(f"链接里找不到视频 ID：{target}")


def digest_comment(item):
    """评论的精简表示；IP 属地并入作者后。"""
    user = item.get("user") or {}
    author = user.get("nickname") or ""
    if item.get("ip_label"):
        author += f"（{item['ip_label']}）"
    post = comment_post(None, author, item.get("create_time"), item.get("digg_count"), None, item.get("text"))
    post["replies_count"] = item.get("reply_comment_total") or 0
    return post


def load_more_comments(page, capture, limit):
    """在评论区滚动，让网页自己加载下一页；读够 limit 或没有更多时停止。"""
    for _ in range(SCROLL_ROUNDS):
        pages = capture.json(COMMENT_API)
        if sum(len(body.get("comments") or []) for body in pages) >= limit or not pages[-1].get("has_more"):
            return
        if COMMENT_LOGIN_WALL in page_text(page):
            return
        before = len(pages)
        page.evaluate("""() => {
            const box = document.querySelector('[data-e2e="comment-list"]');
            let node = box;
            while (node && node.scrollHeight <= node.clientHeight + 10) node = node.parentElement;
            (node || document.scrollingElement).scrollBy(0, 4000);
        }""")
        page.wait_for_timeout(SCROLL_PAUSE_MS)
        if len(capture.json(COMMENT_API)) == before:
            page.mouse.wheel(0, 4000)
            page.wait_for_timeout(SCROLL_PAUSE_MS)


def _extract_router_data(html):
    """用括号配对从 iesdouyin 分享页 HTML 提取 window._ROUTER_DATA JSON 对象文本。"""
    marker = "window._ROUTER_DATA"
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


def _resolve_video_id_http(target, proxy=""):
    """免浏览器从 ID、链接或 v.douyin.com 短链提取视频 ID。"""
    text = target.strip()
    if VIDEO_ID.match(text):
        return text
    parsed = urlparse(text if "://" in text else "https://" + text)
    host = (parsed.hostname or "").rstrip(".").lower()
    if not _host_allowed(host, H5_ALLOWED_HOSTS):
        raise BadInputError(f"不是抖音链接或视频 ID：{target}")
    modal = parse_qs(parsed.query).get("modal_id", [""])[0]
    match = VIDEO_PATH.search(parsed.path)
    if match or VIDEO_ID.match(modal):
        return match.group(1) if match else modal
    if host in H5_SHORT_HOSTS:
        try:
            final_url = resolve_short_url(
                parsed.geturl(),
                H5_SHORT_HOSTS,
                H5_ALLOWED_HOSTS,
                headers={"User-Agent": H5_USER_AGENT},
                method="GET",
                timeout=H5_TIMEOUT,
                proxy=proxy,
            )
        except (ValueError, URLError, OSError) as error:
            raise SessionError(f"展开抖音短链失败：{error}") from None
        final = urlparse(final_url)
        match = VIDEO_PATH.search(final.path)
        modal = parse_qs(final.query).get("modal_id", [""])[0]
        if match or VIDEO_ID.match(modal):
            return match.group(1) if match else modal
    raise BadInputError(f"链接里找不到视频 ID：{target}")


def _fetch_h5_html(url, proxy="", timeout=H5_TIMEOUT):
    """用 iPhone Safari UA 拉取 iesdouyin 分享页 HTML（禁自动重定向、逐跳域名与公网 IP 校验）。"""
    current = url
    handlers = ([ProxyHandler({"http": proxy, "https": proxy})] if proxy else []) + [_NoRedirectHandler()]
    opener = build_opener(*handlers)
    for hop in range(H5_MAX_REDIRECTS + 1):
        parsed = urlsplit(current)
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https"):
            raise SessionError(f"拒绝非 http/https 链接：{scheme or '空'}")
        if parsed.username is not None or parsed.password is not None:
            raise SessionError("拒绝包含 userinfo 的链接")
        try:
            explicit_port = parsed.port
        except ValueError:
            raise SessionError("拒绝包含无效端口的链接") from None
        default_port = 443 if scheme == "https" else 80
        if explicit_port is not None and explicit_port != default_port:
            raise SessionError(f"拒绝非默认端口：{explicit_port}")
        host = (parsed.hostname or "").rstrip(".").lower()
        if not _host_allowed(host, H5_ALLOWED_HOSTS):
            raise SessionError(f"跳转到了不允许的主机：{host or '空'}")
        _assert_public_host(host, default_port, allow_fake_ip=True)
        netloc = f"[{host}]" if ":" in host else host
        normalized = urlunsplit((scheme, netloc, parsed.path or "/", parsed.query, ""))
        req = Request(normalized, headers={
            "User-Agent": H5_USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7",
        })
        try:
            with opener.open(req, timeout=timeout) as response:
                declared = response.headers.get("Content-Length") or "0"
                if declared.isdigit() and int(declared) > H5_MAX_HTML_BYTES:
                    raise SessionError("抖音分享页超过大小限制")
                data = response.read(H5_MAX_HTML_BYTES + 1)
                if len(data) > H5_MAX_HTML_BYTES:
                    raise SessionError("抖音分享页超过大小限制")
                return data.decode("utf-8", "replace")
        except HTTPError as error:
            location = error.headers.get("Location") if error.headers else None
            code = error.code
            error.close()
            if code in (301, 302, 303, 307, 308) and location:
                if hop >= H5_MAX_REDIRECTS:
                    raise SessionError("抖音分享页跳转次数过多") from None
                current = urljoin(normalized, location)
                continue
            raise SessionError(f"抖音 H5 页面请求失败：HTTP {code}") from None
    raise SessionError("抖音分享页跳转次数过多")


def _build_douyin_topic(video_id, detail, comments, source, note=""):
    """把浏览器接口或 iesdouyin H5 拿到的视频详情统一转为输出结构。"""
    stats = detail.get("statistics") or {}
    author = detail.get("author") or {}
    video = {
        "id": video_id, "title": (detail.get("desc") or "").split("\n")[0][:80] or video_id,
        "url": f"{BASE_URL}/video/{video_id}", "author": author.get("nickname"),
        "timestamp": detail.get("create_time"), "description": detail.get("desc") or "",
        "duration": round(((detail.get("video") or {}).get("duration") or 0) / 1000) or None,
        "views": stats.get("play_count") or None, "likes": stats.get("digg_count"),
        "comment_count": stats.get("comment_count"),
        "tags": [item.get("hashtag_name") for item in detail.get("text_extra") or [] if item.get("hashtag_name")],
    }
    result = build_topic(video, comments, "抖音不提供字幕", "")
    result.update({"author_sec_uid": author.get("sec_uid"), "collects": stats.get("collect_count"),
                   "shares": stats.get("share_count"), "images": len(detail.get("images") or []),
                   "source": source})
    if note:
        result["note"] = note
    return result


def read_topic_h5(target, proxy=""):
    """免登录 H5 快读单条抖音视频元信息与文案（不含评论，不启动 Chrome）。"""
    video_id = _resolve_video_id_http(target, proxy=proxy)
    html = _fetch_h5_html(f"https://www.iesdouyin.com/share/video/{video_id}/", proxy=proxy)
    raw = _extract_router_data(html)
    if not raw:
        raise NotFoundError("抖音 H5 分享页未包含 _ROUTER_DATA")
    data = json.loads(raw)
    loader_data = data.get("loaderData") or {}
    detail = None
    for value in loader_data.values():
        if not isinstance(value, dict):
            continue
        items = (value.get("videoInfoRes") or {}).get("item_list") or []
        match = next((item for item in items if isinstance(item, dict)
                      and str(item.get("aweme_id") or "") == video_id), None)
        if match:
            detail = match
            break
        if not detail and items and isinstance(items[0], dict):
            detail = items[0]
    if not detail:
        raise NotFoundError(f"抖音 H5 分享页没有返回视频 {video_id} 的详情：可能已删除、受限或非公开。")
    return _build_douyin_topic(
        video_id, detail, [], "iesdouyin_h5",
        note="免登录 H5 快读：仅返回文案与元信息，不含评论；需要评论时去掉 --meta-only",
    )


def read_topic(session, target, read_all):
    """读一个视频：打开视频页，截获详情和评论接口的响应。"""
    video_id = resolve_video_id(session, target)
    page, capture = open_page(session, f"{BASE_URL}/video/{video_id}", (DETAIL_API, COMMENT_API))
    try:
        capture.wait((DETAIL_API,), CAPTURE_TIMEOUT)
        check_challenge(page)
        details = [body.get("aweme_detail") for body in capture.json(DETAIL_API)]
        detail = next((item for item in details if item and item.get("aweme_id") == video_id), None)
        if not detail:
            raise NotFoundError(f"视频 {video_id} 页面没有返回详情：可能已删除、仅登录可见或页面结构变了。")
        limit = ALL_COMMENTS if read_all else DEFAULT_COMMENTS
        capture.wait((COMMENT_API,), CAPTURE_TIMEOUT)
        if capture.json(COMMENT_API):
            load_more_comments(page, capture, limit)
        comments = [item for body in capture.json(COMMENT_API) for item in body.get("comments") or []]
    finally:
        capture.close()
    note = ""
    if not logged_in(session):
        note = "未登录：抖音匿名最多显示约 15 条评论；需要更多时由用户运行 login"
    elif not comments and ((detail.get("statistics") or {}).get("comment_count")):
        note = "页面未返回评论：可能被折叠或加载超时"
    return _build_douyin_topic(video_id, detail, [digest_comment(item) for item in comments[:limit]], "browser", note)


def search_from_dom(page):
    """接口没截到时，退回读搜索页渲染出的卡片（只有链接、文案、作者和点赞数）。"""
    cards = page.evaluate("""() => [...document.querySelectorAll('[data-e2e="scroll-list"] li')].map(li => {
        const link = li.querySelector('a[href*="/video/"]');
        const texts = [...li.querySelectorAll('*')].filter(el => !el.children.length)
            .map(el => (el.textContent || '').trim()).filter(Boolean);
        return {href: link ? link.getAttribute('href') : '', texts};
    })""")
    topics = []
    for card in cards:
        match = VIDEO_PATH.search(card["href"] or "")
        if not match:
            continue
        texts = card["texts"]
        author = texts[texts.index("@") + 1] if "@" in texts[:-1] else None
        desc = max((text for text in texts if text != author and len(text) > 6), key=len, default="")
        topics.append(search_item(match.group(1), desc[:80], f"{BASE_URL}/video/{match.group(1)}",
                                  author, None, None, desc))
    return topics


def digest_search_item(info):
    """搜索接口里一条视频的精简表示。"""
    stats = info.get("statistics") or {}
    desc = info.get("desc") or ""
    return search_item(info.get("aweme_id"), desc.split("\n")[0][:80], f"{BASE_URL}/video/{info.get('aweme_id')}",
                       (info.get("author") or {}).get("nickname"), info.get("create_time"),
                       stats.get("comment_count"), desc, likes=stats.get("digg_count"),
                       duration=round(((info.get("video") or {}).get("duration") or 0) / 1000) or None)


def search(session, query):
    """打开视频搜索页，截获网页自己的搜索请求；需要登录。"""
    if not logged_in(session):
        raise NotLoggedInError("抖音搜索需要登录（匿名只显示登录框）；请用户运行 login。")
    page, capture = open_page(session, f"{BASE_URL}/search/{quote(query)}?type=video", SEARCH_APIS)
    try:
        captured = capture.wait(SEARCH_APIS, CAPTURE_TIMEOUT)
        check_challenge(page)
        if LOGIN_WALL.search(page_text(page)):
            raise NotLoggedInError("搜索页显示登录框，会话可能已失效；请用户运行 login。")
        items = [entry.get("aweme_info") for path in SEARCH_APIS for body in capture.json(path)
                 for entry in body.get("data") or []]
        topics = [digest_search_item(info) for info in items if info and info.get("aweme_id")]
        source = "抖音站内搜索（接口）"
        if not captured or not topics:
            topics, source = search_from_dom(page), "抖音站内搜索（页面卡片）"
    finally:
        capture.close()
    unique = list({topic["id"]: topic for topic in topics}.values())[:SEARCH_LIMIT]
    return {"query": query, "page": 1, "source": source, "has_more": False, "topics": unique}


def verify_search(session, page):
    """已登录时打开搜索页，等用户在可见窗口里亲自过验证码；页面出现视频结果，或连续两轮（约 6 秒）没有验证码，就算通过并解除验证冷却。"""
    page.goto(f"{BASE_URL}/search/{quote(VERIFY_QUERY)}?type=video", wait_until="domcontentloaded",
              timeout=SITE.request_timeout)
    LOGGER.info("已登录。如果搜索页弹出验证码，请在窗口里亲自完成；验证码消失后自动关闭，最长等待 10 分钟。")

    clear_rounds = {"count": 0}

    def check(current):
        if challenge_present(current):
            clear_rounds["count"] = 0
            return None
        clear_rounds["count"] += 1
        results = current.evaluate(SEARCH_RESULTS_JS)
        if not results and clear_rounds["count"] < 2:
            return None
        SITE.clear_challenge()
        return {"logged_in": True, "search_verified": True, "results_on_page": results}

    return SITE.wait_for_login(session, page, check, LOGIN_TIMEOUT)


def login(session):
    """弹出可见窗口：未登录时等用户扫码或验证码登录；已登录时打开搜索页，让用户手动过验证码。"""
    page = session.context.pages[0] if session.context.pages else session.context.new_page()
    SITE.wait_for_request(manual=True)
    if logged_in(session):
        return verify_search(session, page)
    page.goto(BASE_URL + "/", wait_until="domcontentloaded", timeout=SITE.request_timeout)
    LOGGER.info("请在弹出的 Chrome 窗口里点「登录」并完成扫码或验证；检测到登录后自动保存并关闭，最长等待 10 分钟。")

    def check(current):
        if not logged_in(session):
            return None
        current.wait_for_timeout(3000)
        SITE.clear_challenge()
        return {"logged_in": True}

    return SITE.wait_for_login(session, page, check, LOGIN_TIMEOUT)


def execute(args, proxy):
    """按命令打开会话并执行；topic --meta-only 先走免登录 H5 快读，失败再回退浏览器。"""
    SITE.check_cooldown(manual=args.command == "login")
    if args.command == "topic" and args.meta_only:
        results = []
        pending_fallback = []
        for index, target in enumerate(args.targets):
            try:
                results.append(read_topic_h5(target, proxy=proxy))
            except BadInputError as error:
                results.append({"id": target, "error": error.kind, "message": str(error)})
            except (SessionError, ValueError, URLError, OSError, json.JSONDecodeError) as error:
                LOGGER.info("抖音 H5 快读未成功（%s），准备回退浏览器：%s", error, target)
                results.append(None)
                pending_fallback.append((index, target))
        if not pending_fallback:
            return {"topics": results}
        if not find_chrome():
            for index, target in pending_fallback:
                results[index] = {"id": target, "error": "session_error",
                                  "message": "抖音 H5 快读未成功，且本机未安装 Google Chrome 无法回退浏览器。"}
            return {"topics": results}
        with SITE.browser_session(PROFILE_DIR, proxy, visible=False) as session:
            for index, target in pending_fallback:
                try:
                    results[index] = read_topic(session, target, False)
                except SessionError as error:
                    if error.kind == "challenge":
                        raise
                    results[index] = {"id": target, "error": error.kind, "message": str(error)}
        return {"topics": results}
    if not find_chrome():
        raise SessionError("未找到 Google Chrome：抖音脚本需要本机安装 Chrome。")
    with SITE.browser_session(PROFILE_DIR, proxy, visible=args.command == "login") as session:
        if args.command == "login":
            return login(session)
        if args.command == "status":
            return {"logged_in": logged_in(session), "verified_by": "本工具 Chrome 配置中的登录 Cookie"}
        if args.command == "search":
            return search(session, args.query)
        results = []
        for target in args.targets:
            try:
                results.append(read_topic(session, target, args.all))
            except SessionError as error:
                if error.kind == "challenge":
                    raise
                results.append({"id": target, "error": error.kind, "message": str(error)})
        return {"topics": results}


def parse_args():
    """解析有限的只读命令。"""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--proxy", default="", help="默认不走代理；确需代理时显式传入")
    parser.add_argument("--output", help="结果写入文件；默认打印到标准输出")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("login")
    commands.add_parser("status")
    commands.add_parser("search").add_argument("query")
    topic_parser = commands.add_parser("topic")
    topic_parser.add_argument("targets", nargs="+", help="视频 ID、视频链接或 v.douyin.com 分享短链")
    topic_parser.add_argument("--all", action="store_true", help=f"滚动评论区，最多读 {ALL_COMMENTS} 条")
    topic_parser.add_argument("--meta-only", action="store_true",
                              help="只读文案与元信息（不拉评论）：优先走免登录 iesdouyin H5 快读，无需启动 Chrome，失败回退浏览器")
    args = parser.parse_args()
    if args.command == "topic" and len(args.targets) > MAX_TARGETS:
        parser.error(f"一次最多 {MAX_TARGETS} 个视频")
    return args


def main():
    """运行 CLI；凭据只在独立 Chrome 配置里，错误不输出原始请求。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    logging.getLogger("scrapling").setLevel(logging.ERROR)
    args = parse_args()
    if not require_writable(SITE.state_dir, args.output):
        return 2
    try:
        with SITE.session_lock():
            result = execute(args, args.proxy)
        emit(result, args.output)
        return 0
    except SessionError as error:
        emit({"ok": False, "error_type": error.kind, "message": str(error)}, args.output)
        LOGGER.error("%s", error)
        return 2
    except Exception as error:
        LOGGER.error("执行失败（%s）；未输出可能含凭据的异常详情。", describe_error(error))
        return 3


if __name__ == "__main__":
    raise SystemExit(main())
