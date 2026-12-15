# /// script
# requires-python = ">=3.10"
# dependencies = ["scrapling[fetchers]==0.5.1", "beautifulsoup4>=4.12"]
# ///
"""用独立 Chrome 读取百度贴吧站内搜索、吧列表和帖子。"""

import argparse
import logging
from pathlib import Path
import re
from urllib.parse import urlencode, urlsplit

from bs4 import BeautifulSoup

from browser_common import (BadInputError, Capture, ChallengeError, NotFoundError, NotLoggedInError,
                            RateLimitError, SessionError, Site)
from common import STATE_ROOT, emit, excerpt, find_chrome, html_digest, local_time, require_writable

SITE = Site("百度贴吧", STATE_ROOT / "tieba", "https://tieba.baidu.com", direct=True)
PROFILE = SITE.state_dir / "chrome-profile"
LOGIN_TIMEOUT = 600
PROBE_QUERY = "迷你主机"
THREAD_PATH = re.compile(r"/p/([0-9]+)/?")
CHALLENGE = re.compile("百度安全验证|安全验证中心|访问异常|请完成下方验证|请向右滑动完成拼图")
SEARCH = "/mo/q/search/thread"
FEED = "/c/f/frs/page_pc"
TOPIC = "/c/f/pb/page_pc"
LOAD_SECONDS = 12
MAX_SCROLLS = 30
SCROLL_PAUSE_MS = 1500


def thread_id(value):
    """只接受纯数字或本站帖子链接，丢弃查询参数和片段。"""
    if re.fullmatch("[0-9]+", value):
        return value
    link = urlsplit(value)
    match = THREAD_PATH.fullmatch(link.path)
    if link.scheme in ("http", "https") and link.hostname == "tieba.baidu.com" and match:
        return match[1]
    raise BadInputError("请输入贴吧数字帖 ID 或 https://tieba.baidu.com/p/数字。")


def navigate(page, path, manual=False):
    """按站点限速打开网页，交互模式允许用户亲自完成验证。"""
    SITE.wait_for_request(manual)
    response = page.goto(SITE.base_url + path, wait_until="domcontentloaded", timeout=SITE.request_timeout)
    if not response:
        raise SessionError("贴吧未返回网页。")
    if response.status == 429:
        SITE.record_rate_limit(response.headers)
        raise RateLimitError("HTTP 429，等待限流冷却。")
    page.wait_for_timeout(SITE.home_settle_ms)
    if challenged(page):
        SITE.record_challenge()
        if manual:
            return None
        raise ChallengeError(f"HTTP {response.status}，百度安全验证。请在本机运行 login。")
    if response.status == 404:
        raise NotFoundError("HTTP 404，帖子或吧不可用。")
    if manual:
        return None
    if response.status == 401 or urlsplit(page.url).hostname == "passport.baidu.com":
        raise NotLoggedInError("贴吧要求登录，请运行 login。")
    if response.status != 200 or not page.url.startswith(SITE.base_url + "/"):
        raise SessionError(f"贴吧 HTTP {response.status} 或跳离本站，未取得目标网页。")


def challenged(page):
    """识别百度安全验证页，不尝试操作验证码。"""
    return bool(CHALLENGE.search(page.title()) or urlsplit(page.url).hostname == "wappass.baidu.com"
                or page.get_by_text("请完成下方验证后继续操作", exact=True).count())


def text_of(node, selector):
    """提取可选的页面文本。"""
    item = node.select_one(selector)
    return item.get_text(strip=True) if item else ""


def response_data(page, captured, endpoint):
    """检查网页自身的响应，不返回请求头或会话信息。"""
    responses = captured.responses[endpoint]
    if not responses:
        captured.wait([endpoint], LOAD_SECONDS, stop=lambda: challenged(page))
    if challenged(page):
        SITE.record_challenge()
        raise ChallengeError("百度安全验证，请运行 login。")
    if not responses:
        raise SessionError("未取得贴吧页面数据。")
    response = responses[-1]
    if response.status == 429:
        SITE.record_rate_limit(response.headers)
        raise RateLimitError("HTTP 429，等待冷却。")
    if response.status == 401:
        raise NotLoggedInError("请运行 login。")
    if response.status != 200:
        raise SessionError(f"贴吧数据请求 HTTP {response.status}。")
    data = response.json()
    if str(data.get("error_code", data.get("errno", 0))) != "0":
        message = str(data.get("error_msg") or data.get("errmsg") or "")
        if "验证" in message:
            SITE.record_challenge()
            raise ChallengeError("贴吧需要安全验证，请运行 login。")
        if "登录" in message:
            raise NotLoggedInError("请运行 login。")
        raise SessionError("贴吧未返回正常业务数据。")
    return data


def select_tab(page, selector, label):
    """使用网页自身的标签切换结果。"""
    SITE.wait_for_request()
    page.locator(selector).get_by_text(label, exact=True).first.click(timeout=SITE.request_timeout)


def search_item(item):
    """从站内命中提取摘要，去掉关键词高亮。"""
    identifier = thread_id(str(item["tid"]))
    user = item.get("user") or {}
    created = item.get("create_time") or item.get("time")
    blurb = excerpt(html_digest(item.get("content"))[0])
    return {"id": identifier, "title": html_digest(item.get("title"))[0] or blurb,
            "url": f"{SITE.base_url}/p/{identifier}", "bar": item.get("forum_name"),
            "author": user.get("show_nickname") or user.get("user_name"),
            "time": local_time(int(created)) if created else None,
            "posts_count": int(item["post_num"]) + 1 if str(item.get("post_num")).isdigit() else None,
            "blurb": blurb}


def search(page, query, number):
    """滚动到指定结果页，核对服务端页码后才交付。"""
    navigate(page, "/f/search/res?" + urlencode({"ie": "utf-8", "qw": query}))
    with Capture(page, [SEARCH], host="tieba.baidu.com") as captured:
        select_tab(page, ".search-page-wrapper .tab-item", "贴")
        for current in range(1, number + 1):
            if current > 1:
                SITE.wait_for_request()
                captured.responses[SEARCH].clear()
                page.locator(".search-page-wrapper .container.styled-scrollbar").first.evaluate(
                    "el => el.scrollTop = el.scrollHeight")
            data = response_data(page, captured, SEARCH)["data"]
            if int(data["current_page"]) != current:
                raise SessionError("贴吧实际页码与请求不符。")
            more = str(data.get("has_more")) == "1"
            if current < number and not more:
                raise BadInputError(f"搜索仅有 {current} 页。")
    return {"source": "site_search", "query": query, "page": number,
            "topics": [search_item(item) for item in data["post_list"]], "has_more": more}


def feed_item(row, bar):
    """提取最新标签中可见的帖子卡片。"""
    path = urlsplit(row.select_one("a.thread-content-link")["href"]).path
    identifier = thread_id(SITE.base_url + path)
    replies = text_of(row, ".comment-link-zone ~ .action-item .action-number")
    blurb = excerpt(text_of(row, ".thread-content"))
    return {"id": identifier, "url": SITE.base_url + path, "bar": bar,
            "title": text_of(row, ".thread-title .text") or text_of(row, ".thread-title") or blurb,
            "author": text_of(row, ".head-name"), "time": text_of(row, ".desc-info"),
            "posts_count": int(replies) + 1 if replies.isdigit() else None, "blurb": blurb}


def feed(page, bar):
    """读取最新标签，排除置顶和广告。"""
    navigate(page, "/f?" + urlencode({"kw": bar, "ie": "utf-8"}))
    tabs = ".main-tab .tab-item"
    if page.locator(tabs + ".active").first.inner_text().strip() != "最新":
        with Capture(page, [FEED], host="tieba.baidu.com") as captured:
            select_tab(page, tabs, "最新")
            response_data(page, captured, FEED)
            page.wait_for_timeout(SCROLL_PAUSE_MS)
    if page.locator(tabs + ".active").first.inner_text().strip() != "最新":
        raise SessionError("未切换到最新列表。")
    doc = BeautifulSoup(page.content(), "html.parser")
    rows = [feed_item(row, bar) for row in doc.select(".frs-feed-list .thread-card")
            if row.select_one("a.thread-content-link")]
    if not rows:
        raise SessionError("未取得最新帖子，不能判为零命中。")
    return rows


def floor(row, number, time):
    """提取主帖或一条主层回复，排除楼中楼。"""
    node = row.select_one(".pb-content-wrap" if number == 1 else ".comment-content .pb-rich-text")
    body, links, images = html_digest(str(node) if node else "")
    return {"n": number, "author": text_of(row, ".head-name"), "time": time, "text": body,
            "links": links, "images": images}


def collect_replies(page, posts, read_all):
    """滚动收集已展示的主楼层，遇登录遮罩立即停止。"""
    for _ in range(MAX_SCROLLS):
        doc = BeautifulSoup(page.content(), "html.parser")
        for row in doc.select(".pb-comment-item"):
            stamp = row.select(".comment-desc-left > span")
            match = re.search(r"第(\d+)楼", stamp[0].text) if stamp else None
            if match:
                number = int(match[1])
                posts[number] = floor(row, number, stamp[1].text.strip() if len(stamp) > 1 else "")
        if doc.select_one(".login-guard-mask"):
            return "登录后可查看更多评论"
        if "已加载全部" in text_of(doc, ".pc-pb-comments .loading"):
            return ""
        if not read_all:
            break
        SITE.wait_for_request()
        with Capture(page, [TOPIC], host="tieba.baidu.com") as captured:
            moved = page.locator(".pc-pb-box").evaluate(
                "el => {const y=el.scrollTop; el.scrollTop+=el.clientHeight; return el.scrollTop>y}")
            page.wait_for_timeout(SCROLL_PAUSE_MS)
            if captured.responses[TOPIC]:
                response_data(page, captured, TOPIC)
        if challenged(page):
            SITE.record_challenge()
            raise ChallengeError("百度安全验证，请运行 login。")
        if not moved:
            break
    return "仅读取部分楼层"


def read_topic(page, target, read_all):
    """核对页面 ID 和总数，正文与回复仅读取页面展示的内容。"""
    identifier = thread_id(target)
    path = "/p/" + identifier
    with Capture(page, [TOPIC], host="tieba.baidu.com") as captured:
        navigate(page, path)
        data = response_data(page, captured, TOPIC)
    thread = data.get("thread") or {}
    if str(thread.get("id")) != identifier:
        raise NotFoundError("未取得指定帖子，请核对 ID 或访问权限。")
    doc = BeautifulSoup(page.content(), "html.parser")
    first = doc.select_one(".image-text")
    if not first or not first.select_one(".pb-content-wrap"):
        raise SessionError("未取得主帖正文。")
    replies = re.search(r"全部回复\s*[（(](\d+)", text_of(doc, ".pc-pb-reply-top"))
    count = int(replies[1]) + 1 if replies else None
    posts = {1: floor(first, 1, text_of(first, ".post-num"))}
    note = collect_replies(page, posts, read_all)
    complete = not note and len(posts) == count and max(posts) == count and not doc.select_one(".lzl-wrapper")
    result = {"id": identifier, "url": SITE.base_url + path, "title": thread.get("title"),
              "bar": data.get("forum", {}).get("name"), "posts_count": count,
              "posts": [posts[key] for key in sorted(posts)], "complete": complete, "read_count": len(posts)}
    if note:
        result["note"] = note
    return result


def identity(page):
    """仅判断贴吧网页返回的登录标记，不读凭据。"""
    if not page.url.startswith(SITE.base_url + "/") or challenged(page):
        return None
    flag = page.evaluate("() => window.PageData?.user?.is_login", isolated_context=False)
    if str(flag).lower() in ("0", "1", "true", "false"):
        return str(flag).lower() in ("1", "true")
    if page.locator('a[href*="logout"]:visible, .u_username:visible, .user-or-login .avatar:visible').count():
        return True
    if page.locator(".user-or-login .login-btn:visible").count():
        return False
    return None


def execute(session, args):
    """单次调用共用一个标签页。"""
    page = session.context.new_page()
    if args.command == "login":
        logging.info("请在贴吧窗口完成安全验证并点击登录，等待检测到登录后自动关闭。")
        navigate(page, "/", manual=True)
        SITE.wait_for_login(session, page, identity, LOGIN_TIMEOUT)
        SITE.clear_challenge()
        return {"logged_in": True}
    if args.command == "status":
        result = search(page, PROBE_QUERY, 1)
        logged_in = identity(page)
        return {"logged_in": logged_in, "search_ok": bool(result["topics"]),
                "search_count": len(result["topics"])}
    if args.command == "search":
        return search(page, args.query, args.page)
    if args.command == "feed":
        return {"feeds": {bar: feed(page, bar)
                          for bar in dict.fromkeys(args.bars)}}
    return {"topics": [read_topic(page, target, args.all) for target in args.targets]}


def main():
    """运行只读命令，失败时返回可供预检使用的错误分类。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--proxy", default="")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("login")
    commands.add_parser("status")
    commands.add_parser("feed").add_argument("bars", nargs="+")
    query = commands.add_parser("search")
    query.add_argument("query")
    query.add_argument("--page", type=int, default=1)
    topic = commands.add_parser("topic")
    topic.add_argument("targets", nargs="+")
    topic.add_argument("--all", action="store_true")
    args = parser.parse_args()
    if getattr(args, "page", 1) < 1:
        parser.error("页码从 1 开始")
    if not require_writable(SITE.state_dir, args.output):
        return 2
    try:
        if not find_chrome():
            raise SessionError("未找到 Google Chrome。")
        with SITE.session_lock():
            manual = args.command == "login"
            SITE.check_cooldown(manual)
            with SITE.browser_session(PROFILE, args.proxy, visible=manual) as session:
                result = execute(session, args)
        emit({"ok": True, **result}, args.output)
        return 0
    except SessionError as error:
        emit({"ok": False, "error_type": error.kind, "message": str(error)}, args.output)
    except Exception as error:
        emit({"ok": False, "error_type": "session_error", "message": f"贴吧读取失败（{type(error).__name__}）"}, args.output)
    return 2


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    logging.getLogger("scrapling").setLevel(logging.ERROR)
    raise SystemExit(main())
