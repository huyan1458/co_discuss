# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""Monid 的 Sft 免费端点与论坛输出结构之间的适配。"""

from datetime import datetime, timedelta, timezone
import json
import os
import re
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from common import STATE_ROOT, excerpt, local_time
from video_common import SEGMENT_SECONDS, clock

API = "https://api.monid.ai/v1/"
KEY_FILE = STATE_ROOT / "monid.key"
REQUEST_TIMEOUT = 90
POLL_TIMEOUT = 150
POLL_INTERVAL = 3
DEFAULT_REPLIES = 20
MAX_TARGET_LENGTH = 500
SEARCH_WINDOWS = dict(day="yesterday", week="this-week", month="this-month",
                      year="this-year", all="all-time")
WINDOW_DAYS = dict(day=1, week=7, month=30, year=365)
SEARCH_LIMITS = dict(reddit=10, youtube=10, x=10, tiktok=20)
DETAILS = dict(reddit="post", youtube="video", tiktok="video")
COMMENTS = dict(reddit=("comments", "post", 25), youtube=("comments", "video", 20),
                tiktok=("comments", "video", 20), x=("replies", "post", 50),
                instagram=("comments", "post", 50))
FEEDS = dict(reddit=("subreddit-posts", "subreddit", 25), youtube=("channel-videos", "channel", 10),
             tiktok=("videos", "handle", 10), instagram=("posts", "handle", 12))
PLATFORMS = {
    platform: tuple(command for command, supported in
                    (("search", SEARCH_LIMITS), ("topic", COMMENTS), ("feed", FEEDS))
                    if platform in supported)
    for platform in COMMENTS
}
FREE_ENDPOINTS = (
    {f"/free/{platform}/search" for platform in SEARCH_LIMITS}
    | {f"/free/{platform}/{action}" for platform, action in DETAILS.items()}
    | {f"/free/{platform}/{action}" for platform, (action, _, _) in COMMENTS.items()}
    | {f"/free/{platform}/{action}" for platform, (action, _, _) in FEEDS.items()}
    | {"/free/youtube/transcript"}
)
LIST_KEYS = dict(reddit="posts", youtube="videos", tiktok="videos", x="posts", instagram="posts")
VIDEO_SITES = ("youtube", "tiktok")
LINK = re.compile(r"https?://[^\s)\]>]+")
TARGET_IDS = dict(reddit=r"[a-z0-9]{3,10}", youtube=r"[\w-]{11}", tiktok=r"[0-9]{15,}",
                  x=r"[0-9]{5,}", instagram=r"[\w-]{5,}")
TARGET_PATHS = dict(x=r"/status/([0-9]+)(?:/|$)", instagram=r"/(?:p|reel|reels|tv)/([\w-]+)(?:/|$)")
TARGET_URLS = dict(x="https://x.com/i/status/{}", instagram="https://www.instagram.com/p/{}/")
PENDING = {"PENDING", "QUEUED", "RUNNING", "PROCESSING"}
MAX_QUERY_LENGTH = dict(reddit=300, youtube=200, x=300, tiktok=200)
MAX_FEED_LENGTH = dict(reddit=200, youtube=500, tiktok=200, instagram=200)


class ProviderError(RuntimeError):
    """Monid 错误分类及可公开的说明。"""

    def __init__(self, error_type, message):
        super().__init__(message)
        self.error_type = error_type


class NoRedirect(HTTPRedirectHandler):
    """将 API 重定向视为失败，避免转发鉴权头。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_key():
    """从环境变量或本机状态文件获取密钥。"""
    override = os.environ.get("MONID_API_KEY", "").strip()
    if override:
        return override
    try:
        return KEY_FILE.read_text(encoding="utf-8-sig").strip()
    except (OSError, UnicodeError):
        return ""


def configured():
    """检查本地是否有密钥，无需发出请求。"""
    return bool(read_key())


def http_error(code):
    """映射网关和下游 HTTP 状态。"""
    if code in (400, 422):
        kind = "bad_input"
    elif code in (401, 403):
        kind = "auth"
    elif code in (402, 429):
        kind = "quota"
    else:
        kind = "unavailable"
    return ProviderError(kind, f"Monid HTTP {code}")


def no_match(data):
    """识别 Monid 返回的下游 404 空结果。"""
    return (isinstance(data, dict) and "output" in data and data["output"] is None
            and isinstance(data.get("providerResponse"), dict)
            and data["providerResponse"].get("httpStatus") == 404)


class Client:
    """复用连接配置，提交和轮询只访问 Monid API。"""

    def __init__(self, proxy):
        self.key = read_key()
        if not self.key:
            raise ProviderError("auth", "请配置 MONID_API_KEY 或 ~/.forum-browsing/monid.key")
        proxies = {"https": proxy, "http": proxy} if proxy else {}
        self.opener = build_opener(ProxyHandler(proxies), NoRedirect())

    def request(self, path, payload=None):
        """返回 HTTP 状态与 JSON 对象，不透出原始错误内容。"""
        request = Request(API + path,
                          data=json.dumps(payload).encode("utf-8") if payload is not None else None,
                          headers={"Authorization": "Bearer " + self.key,
                                   "Content-Type": "application/json"})
        try:
            with self.opener.open(request, timeout=REQUEST_TIMEOUT) as response:
                code, data = response.status, json.load(response)
        except HTTPError as error:
            with error:
                if error.code == 404 and (path == "run" or path.startswith("runs/")):
                    try:
                        data = json.load(error)
                    except (OSError, ValueError):
                        data = None
                    if no_match(data):
                        return error.code, data
            raise http_error(error.code) from None
        except (URLError, OSError, ValueError) as error:
            raise ProviderError("unavailable", f"Monid 请求失败（{type(error).__name__}）") from None
        if not isinstance(data, dict):
            raise ProviderError("unavailable", "Monid 响应格式不符")
        return code, data

    def run(self, platform, action, params):
        """只提交登记的免费端点，异步执行按原运行 ID 轮询。"""
        endpoint = f"/free/{platform}/{action}"
        if endpoint not in FREE_ENDPOINTS:
            raise ProviderError("bad_input", "Monid 端点未登记")
        code, data = self.request("run", {"provider": "sft", "endpoint": endpoint, "input": params})
        if code == 202:
            data = self.poll(data.get("runId"))
        response = data.get("providerResponse") or {}
        status = response.get("httpStatus")
        output = data.get("output")
        if no_match(data):
            return None
        if isinstance(status, int) and status >= 400:
            raise http_error(status)
        if data.get("status") != "COMPLETED" or not isinstance(output, dict):
            raise ProviderError("unavailable", "Monid 未返回有效结果")
        return output

    def poll(self, run_id):
        """等待异步运行进入终态，不重新提交运行。"""
        if not isinstance(run_id, str) or not run_id:
            raise ProviderError("unavailable", "Monid 异步响应缺少运行 ID")
        deadline = monotonic() + POLL_TIMEOUT
        while monotonic() < deadline:
            sleep(POLL_INTERVAL)
            _, data = self.request("runs/" + quote(run_id, safe=""))
            if data.get("status") not in PENDING:
                return data
        raise ProviderError("unavailable", "Monid 异步运行等待超时")


def status(proxy):
    """读账户余额与按 UTC 自然日统计的 Monid 用量。"""
    client = Client(proxy)
    _, wallet = client.request("wallet/balance")
    _, usage = client.request("usage?range=7d")
    today = datetime.now(timezone.utc).date().isoformat()
    buckets = usage.get("buckets", [])
    if today not in buckets:
        raise ProviderError("unavailable", "Monid 用量缺少当日统计")
    index = buckets.index(today)
    series = usage.get("series", {})
    if any(index >= len(series.get(field, [])) for field in ("runs", "cost")):
        raise ProviderError("unavailable", "Monid 当日用量格式不符")
    return {"balance": wallet.get("balance"),
            "usage_today": {"date_utc": today, "runs": series["runs"][index],
                            "cost": series["cost"][index], "currency": usage.get("currency")}}


def rows(output, key):
    """取已知列表字段，区分空结果和响应结构变化。"""
    if output is None:
        return []
    values = output.get(key)
    if not isinstance(values, list) or any(not isinstance(row, dict) for row in values):
        raise ProviderError("unavailable", f"Monid 响应缺少 {key} 列表")
    return values


def author_of(item):
    """将 Monid 作者对象映射为站点脚本使用的作者名。"""
    author = item.get("author")
    return (author.get("handle") or author.get("displayName")) if isinstance(author, dict) else author


def time_of(item):
    """对可用的发布时间按本机配置换算时区。"""
    try:
        return local_time(item.get("postedAt"))
    except (ValueError, TypeError, OverflowError, OSError):
        return None


def summary(platform, item):
    """将服务结果转换成站点脚本的列表条目。"""
    subreddit = item.get("subreddit")
    count = item.get("comments")
    duration = item.get("durationSeconds")
    body = excerpt(item.get("text"))
    result = {"id": item.get("id"), "title": item.get("title") or body or None,
              "url": item.get("url"), "created": time_of(item), "author": author_of(item),
              "tags": ["r/" + subreddit.removeprefix("r/")] if subreddit else item.get("hashtags") or [],
              "posts_count": count + 1 if isinstance(count, int) else None,
              "reactions": item.get("likes"), "link": None, "summary": body}
    if platform in VIDEO_SITES:
        result.update(views=item.get("views"), duration=clock(duration) if duration is not None else None)
    return result


def search_input(platform, query, within):
    """生成搜索参数，明确拒绝端点无对应能力的时间范围。"""
    if platform == "reddit" and within:
        return {"query": query, "postedWithin": SEARCH_WINDOWS[within]}
    if platform == "x" and within in WINDOW_DAYS:
        after = datetime.now(timezone.utc).date() - timedelta(days=WINDOW_DAYS[within])
        query += f" after:{after}"
    if platform == "tiktok" and within in ("day", "week", "month"):
        return {"query": query, "postedWithin": SEARCH_WINDOWS[within]}
    if (platform == "youtube" and within in WINDOW_DAYS) or (platform == "tiktok" and within == "year"):
        raise ProviderError("bad_input", f"{platform} 搜索不支持 --within {within}")
    return {"query": query}


def search(proxy, args):
    """搜索公开帖子或视频，返回第一页。"""
    platform = args.platform
    params = search_input(platform, args.query.strip(), args.within)
    query_limit = MAX_QUERY_LENGTH[platform]
    if not args.query.strip() or len(params["query"]) > query_limit:
        raise ProviderError("bad_input", f"搜索词需要 1 到 {query_limit} 个字符（含日期条件）")
    output = Client(proxy).run(platform, "search", params | {"limit": SEARCH_LIMITS[platform]})
    return {"query": args.query, "page": 1, "has_more": False,
            "topics": [summary(platform, row) for row in rows(output, LIST_KEYS[platform])]}


def floor(item, number, parent):
    """将正文或评论映射为统一楼层。"""
    body = item.get("text") or ""
    links = LINK.findall(body)
    if item.get("url") and parent is not None:
        links.append(item["url"])
    return {"n": number, "reply_to": parent, "author": author_of(item), "time": time_of(item),
            "reactions": item.get("likes"), "text": body, "links": list(dict.fromkeys(links)),
            "images": int(bool(item.get("thumbnailUrl")))}


def reddit_id(value):
    """统一 Reddit 帖子和评论 ID 的前缀，便于父子匹配。"""
    return str(value or "").removeprefix("t1_").removeprefix("t3_")


def comment_floors(platform, comments, root):
    """将评论的父 ID 转为楼号，缺失的父楼保留未知。"""
    first = 2 if root else 1
    numbers = {reddit_id(row["id"]): number for number, row in enumerate(comments, first)
               if row.get("id")}
    root_id = reddit_id(root.get("id")) if root else ""
    if root_id:
        numbers[root_id] = 1
    for number, item in enumerate(comments, first):
        parent_id = reddit_id(item.get("parentId"))
        parent = numbers.get(parent_id) if parent_id else None
        if root and (platform != "reddit" or item.get("depth") == 0 or (not parent_id and "depth" not in item)):
            parent = 1
        yield floor(item, number, parent)


def transcript(output):
    """将毫秒级字幕合并为约 20 秒一段的 [mm:ss] 文本。"""
    segments = []
    for row in rows(output, "segments"):
        start = row.get("startMs")
        words = " ".join((row.get("text") or "").split())
        if not isinstance(start, (int, float)) or not words:
            continue
        seconds = int(start // 1000)
        if segments and seconds - segments[-1][0] < SEGMENT_SECONDS:
            segments[-1][1].append(words)
        else:
            segments.append((seconds, [words]))
    return [f"[{start // 60:02d}:{start % 60:02d}] {' '.join(parts)}" for start, parts in segments]


def topic_reference(platform, target):
    """校验目标类型，保留输入的帖子链接或 ID。"""
    if len(target) <= MAX_TARGET_LENGTH and re.fullmatch(TARGET_IDS[platform], target, re.ASCII):
        return target
    try:
        url = urlsplit(target)
        host = (url.hostname or "").lower()
    except ValueError:
        host = ""
    domains = {"reddit": ("reddit.com", "redd.it"), "youtube": ("youtube.com", "youtu.be"),
               "x": ("x.com", "twitter.com"), "tiktok": ("tiktok.com",),
               "instagram": ("instagram.com",)}
    if (host and len(target) <= MAX_TARGET_LENGTH and url.scheme in ("https", "http")
            and any(host == domain or host.endswith("." + domain) for domain in domains[platform])):
        if platform not in ("x", "instagram"):
            return target
        match = re.search(TARGET_PATHS[platform], url.path, re.ASCII)
        if match and re.fullmatch(TARGET_IDS[platform], match.group(1), re.ASCII):
            return target
    raise ProviderError("bad_input", f"请输入有效的 {platform} 帖子链接或 ID")


def comment_only_summary(platform, target):
    """记录只读到评论时实际可用的元数据和原始链接。"""
    match = re.search(TARGET_PATHS[platform], urlsplit(target).path, re.ASCII)
    topic_id = match.group(1) if match else target
    return {"id": topic_id, "url": target if match else TARGET_URLS[platform].format(topic_id),
            "title": None, "created": None, "author": None, "posts_count": None,
            "note": "Monid 仅返回评论，未读取原帖正文"}


def discussion(client, platform, target, args):
    """读取一个主题的已知正文、评论和可选字幕。"""
    action, parameter, maximum = COMMENTS[platform]
    has_detail = platform in DETAILS
    metadata = None if has_detail else comment_only_summary(platform, target)
    reference = {parameter: target if has_detail else metadata["id"]}
    root = client.run(platform, DETAILS[platform], reference) if has_detail else None
    if has_detail and root is None:
        return None
    replies = client.run(platform, action, reference | {"limit": maximum if args.all else DEFAULT_REPLIES})
    comments = rows(replies, action)
    if root is None and replies is None:
        return None
    result = summary(platform, root) if root is not None else metadata
    posts = ([floor(root, 1, None)] if root else []) + list(comment_floors(platform, comments, root))
    complete = (platform == "reddit" and len(posts) == result["posts_count"]
                and all(post["reply_to"] is not None for post in posts[1:]))
    result.update(posts=posts, read_count=len(posts), complete=complete, related=[])
    if args.transcript:
        output = client.run(platform, "transcript", reference)
        result.update(transcript=transcript(output),
                      transcript_source=f"Monid（{output.get('language') or '语言未知'}）" if output else "Monid 无字幕")
    return result


def topic(proxy, args):
    """读取一个或多个主题，跳过未找到的目标。"""
    if args.transcript and args.platform != "youtube":
        raise ProviderError("bad_input", "Monid 仅支持 YouTube 字幕")
    targets = [topic_reference(args.platform, value.strip()) for value in args.targets]
    client = Client(proxy)
    found = [discussion(client, args.platform, target, args) for target in targets]
    return {"topics": [item for item in found if item is not None]}


def feed(proxy, args):
    """读取版块或账号的最新列表。"""
    platform = args.platform
    action, parameter, limit = FEEDS[platform]
    length = MAX_FEED_LENGTH[platform]
    names = [name.strip() for name in args.feeds]
    if any(not name or len(name) > length for name in names):
        raise ProviderError("bad_input", f"{platform} 列表目标需要 1 到 {length} 个字符")
    client = Client(proxy)
    feeds = {}
    for name in dict.fromkeys(names):
        params = {parameter: name, "limit": limit}
        if platform == "reddit":
            params["sort"] = "new"
        output = client.run(platform, action, params)
        feeds[name] = [summary(platform, row) for row in rows(output, LIST_KEYS[platform])]
    return {"feeds": feeds}

