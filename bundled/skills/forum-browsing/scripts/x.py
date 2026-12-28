# /// script
# requires-python = ">=3.10"
# dependencies = ["twscrape>=0.21.0"]
# ///
"""X 只读客户端：搜索、推文及直接回复、用户时间线，使用本机授权会话。"""

import argparse
import asyncio
from contextlib import contextmanager
from email.utils import parsedate_to_datetime
import getpass
import json
import logging
import os
from pathlib import Path
import re
import sys
import time
from types import SimpleNamespace
import urllib.error
import urllib.request
import warnings

if os.name == "nt":
    import msvcrt
else:
    import fcntl

from twscrape import API, gather
from twscrape.account import Account
from twscrape.accounts_pool import AccountsPool, NoAccountError
from twscrape.logger import logger as upstream_logger
from twscrape.queue_client import AbortReqError

from common import STATE_ROOT, emit, excerpt, local_time, protect_state_dir, require_writable, resolve_proxy


STATE_DIR = STATE_ROOT / "x"
DATABASE = STATE_DIR / "accounts.db"
SOURCE = "X 站内接口（twscrape）"
PAGE_SIZE = 20
DEFAULT_REPLIES = 20
ALL_REPLIES_LIMIT = 100
MAX_SEARCH_PAGE = 5
MAX_TARGETS = 3
MAX_DATA_REQUESTS = 24
MIN_REQUEST_INTERVAL = 10
LOCK_WAIT = 30
LOCK_POLL_INTERVAL = 0.5
RATE_LIMIT_PAUSE = 900
BLOCK_PAUSE = 1800
CALL_TIMEOUT = 90
REPLY_TIMEOUT = 180
ACCOUNT_WAIT = 5
ACCOUNT_LABEL = "local"
STATUS_QUERY = "from:NASA"
TWEET_PATTERN = re.compile(r"(?:https?://(?:www\.)?(?:x|twitter)\.com/([^/]+)/status/)?(\d+)(?:[/?#].*)?")
USER_FEED_PATTERN = re.compile(r"user/([A-Za-z0-9_]{1,15})")
FXTWITTER_API = "https://api.fxtwitter.com"
FXTWITTER_TIMEOUT = 15
FALLBACK_ERROR_PREFIXES = ("request_failed:", "timeout:")
LOGGER = logging.getLogger("forum_browsing")
request_count = 0


class ForumError(RuntimeError):
    """可汇报且不含认证数据的错误。"""


class RequestPolicyError(AbortReqError):
    """停止本次调用；沿用上游中止类型，避免被内部自动重试。"""


def try_lock(lock_file):
    """尝试取得跨进程锁，不等待。"""
    try:
        if os.name == "nt":
            msvcrt.locking(lock_file.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


@contextmanager
def command_lock():
    """同一状态目录下每次只运行一个 X 命令，进程退出后锁自动释放。"""
    with (STATE_DIR / "command.lock").open("a+b") as lock_file:
        if lock_file.tell() == 0:
            lock_file.write(b"0")
            lock_file.flush()
        lock_file.seek(0)
        deadline = time.monotonic() + LOCK_WAIT
        while not try_lock(lock_file):
            if time.monotonic() >= deadline:
                raise ForumError("busy: 其他任务正在使用 X，本次停止，请稍后再试")
            time.sleep(LOCK_POLL_INTERVAL)
        try:
            yield
        finally:
            lock_file.seek(0)
            if os.name == "nt":
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock_file, fcntl.LOCK_UN)


def load_rate_state():
    """读取不含凭据的请求时间及冷却记录。"""
    target = STATE_DIR / "rate.json"
    return json.loads(target.read_text(encoding="utf-8")) if target.exists() else {}


def save_rate_state(state):
    """持锁时原子保存时间记录，防止中断留下半个 JSON。"""
    temporary = STATE_DIR / "rate.tmp"
    temporary.write_text(json.dumps(state), encoding="utf-8")
    temporary.replace(STATE_DIR / "rate.json")


async def wait_for_request():
    """在实际数据请求前执行间隔、冷却和单命令预算；重试和翻页也计数。"""
    global request_count
    state = load_rate_state()
    remaining = state.get("blocked_until", 0) - time.time()
    if remaining > 0:
        raise RequestPolicyError(f"cooldown: X 冷却中，至少 {int(remaining) + 1} 秒后再用")
    if request_count >= MAX_DATA_REQUESTS:
        raise RequestPolicyError(f"request_budget: 本次已达到 {MAX_DATA_REQUESTS} 次数据请求上限")
    delay = state.get("last_request", 0) + MIN_REQUEST_INTERVAL - time.time()
    await asyncio.sleep(max(0, delay))
    state["last_request"] = time.time()
    save_rate_state(state)
    request_count += 1


def response_cooldown(response):
    """遇到限流或 HTML 拦截立即停止，遵守服务器要求的更长冷却时间。"""
    is_limited = response.status_code == 429 or response.headers.get("x-rate-limit-remaining") == "0"
    is_blocked = response.status_code >= 400 and "text/html" in response.headers.get("content-type", "")
    try:
        errors = response.json().get("errors", [])
        is_limited = is_limited or any(error.get("code") == 88 for error in errors)
    except (ValueError, AttributeError, TypeError):
        pass
    if not is_limited and not is_blocked:
        return
    now = time.time()
    until = now + (RATE_LIMIT_PAUSE if is_limited else BLOCK_PAUSE)
    for header in ("x-rate-limit-reset", "retry-after"):
        value = response.headers.get(header, "")
        try:
            timestamp = float(value) + (now if header == "retry-after" else 0)
        except (TypeError, ValueError):
            try:
                timestamp = parsedate_to_datetime(value).timestamp()
            except (TypeError, ValueError, OverflowError):
                continue
        until = max(until, timestamp)
    state = load_rate_state()
    state["blocked_until"] = max(state.get("blocked_until", 0), until)
    save_rate_state(state)
    category = "rate_limited" if is_limited else "blocked"
    raise RequestPolicyError(f"{category}: 本次停止，X 至少冷却 {int(until - now)} 秒")


class PacedClient:
    """在上游 HTTP 客户端的数据请求入口统一限制速率，不修改指纹或认证。"""

    def __init__(self, client):
        self.client = client
        self.backend = client.backend

    async def request(self, method, url, **kwargs):
        """每一页及内部重试均先等待，响应限流后不继续重试。"""
        await wait_for_request()
        response = await self.client.request(method, url, **kwargs)
        response_cooldown(response)
        return response

    async def aclose(self):
        """释放上游连接。"""
        await self.client.aclose()


class PacedAccount(Account):
    """保持原会话及代理配置，只包装数据请求客户端。"""

    def make_client(self, proxy=None):
        """创建统一限速的客户端。"""
        return PacedClient(super().make_client(proxy))


class PacedPool(AccountsPool):
    """使用上游的账号锁和会话存储，不另建账号或轮换配置。"""

    async def get_for_queue(self, queue):
        """为取得的账号加上数据请求限速。"""
        account = await super().get_for_queue(queue)
        return PacedAccount(**vars(account)) if account else None


def protect_state():
    """创建仅当前用户和系统可访问的本机会话目录。"""
    if not protect_state_dir(STATE_DIR):
        raise ForumError("state_permissions: 无法限制 X 会话目录权限")


def build_client(proxy):
    """创建明确限制等待时间的客户端；无可用账号时抛错。"""
    pool = PacedPool(str(DATABASE), raise_when_no_account=True,
                     wait_timeout=ACCOUNT_WAIT, wait_interval=1)
    return API(pool, proxy=proxy or None)


async def call_api(operation, timeout=CALL_TIMEOUT):
    """限制请求耗时，将上游错误转换为不含凭据的失败分类。"""
    try:
        return await asyncio.wait_for(operation, timeout=timeout)
    except RequestPolicyError as error:
        raise ForumError(str(error)) from None
    except NoAccountError:
        raise ForumError("no_account: 没有可用会话，或该接口仍在占用/冷却；用 status 检查") from None
    except asyncio.TimeoutError:
        raise ForumError(f"timeout: X 读取超过 {timeout} 秒，未判为空结果") from None
    except Exception as error:
        category = "blocked" if type(error).__name__ == "AbortReqError" else "request_failed"
        raise ForumError(f"{category}: {type(error).__name__}；核对网络或上游接口，未输出认证响应") from None


async def login(client):
    """从用户终端隐去回显地接收两项 Cookie，保存到本机；不接收命令行凭据。"""
    if not sys.stdin.isatty():
        raise ForumError("interactive_required: 请由用户在本机终端运行 login；不要把 Cookie 发到聊天")
    LOGGER.info("在已登录的 X 页面打开 F12 → Application → Cookies → https://x.com，复制对应 Value。")
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        values = {name: getpass.getpass(f"{name}（输入隐藏）: ").strip()
                  for name in ("auth_token", "ct0")}
    if any(not value or any(char in value for char in ";\r\n ") for value in values.values()):
        raise ForumError("invalid_cookie: 请分别输入两项 Cookie 的 Value")
    await call_api(client.pool.add_account_cookies(
        ACCOUNT_LABEL, "; ".join(f"{name}={value}" for name, value in values.items())))
    return {"saved": True, "verified": False, "next": "运行 status 验证读取；Cookie 已保存在本机"}


async def status(client):
    """读取会话可用状态并用一次真实搜索检查连接，不输出凭据或认证头。"""
    accounts = await client.pool.get_all()
    active = any(account.active and account.has_session for account in accounts)
    result = {"logged_in": active, "verified": False, "source": SOURCE,
              "accounts": [{"label": account.username, "active": account.active,
                            "has_session": account.has_session,
                            "locks": {queue: moment.isoformat() for queue, moment in account.locks.items()}}
                           for account in accounts]}
    if active:
        items = await call_api(gather(client.search(STATUS_QUERY, limit=1)))
        if not items:
            raise ForumError("probe_empty: 已保存会话，但已知账号的搜索未返回内容，尚不能判为可用")
        result["verified"] = True
    return result


def tweet_ref(value):
    """把推文数字 ID 或 x.com/twitter.com 推文链接转为 (数字 ID, 用户名或 'i')。"""
    match = TWEET_PATTERN.fullmatch(value)
    if not match:
        raise ForumError("invalid_topic: 请传推文数字 ID 或完整的 X 推文链接")
    return int(match.group(2)), (match.group(1) or "i")


def tweet_id(value):
    """把推文数字 ID 或 x.com/twitter.com 推文链接转为数字 ID。"""
    return tweet_ref(value)[0]


def fetch_fxtwitter(target, proxy, username="i"):
    """通过公开只读接口 FxTwitter 读取单条公开推文正文。"""
    url = f"{FXTWITTER_API}/{username}/status/{target}"
    handlers = [urllib.request.ProxyHandler({"http": proxy, "https": proxy})] if proxy else []
    opener = urllib.request.build_opener(*handlers)
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with opener.open(request, timeout=FXTWITTER_TIMEOUT) as response:
        payload = json.loads(response.read().decode("utf-8"))
    if payload.get("code") != 200 or not isinstance(payload.get("tweet"), dict):
        raise ForumError(f"fallback_failed: FxTwitter 返回异常状态 {payload.get('code')}")
    return payload["tweet"]


def digest_fxtwitter_post(tweet):
    """把 FxTwitter 推文对象转为与 digest_post 一致的首楼结构。"""
    author = (tweet.get("author") or {}).get("screen_name") or ""
    created = tweet.get("created_at") or ""
    try:
        timestamp = local_time(parsedate_to_datetime(created).isoformat()) if created else ""
    except (TypeError, ValueError, OverflowError):
        timestamp = created
    raw_text = tweet.get("raw_text") or {}
    links = [facet["replacement"] for facet in (raw_text.get("facets") or [])
             if facet.get("type") == "url" and facet.get("replacement")]
    quote = tweet.get("quote") or {}
    if quote.get("url"):
        links.append(quote["url"])
    media = tweet.get("media") or {}
    photos = media.get("photos") or []
    videos = media.get("videos") or []
    return {
        "n": 1,
        "id": str(tweet.get("id") or ""),
        "url": tweet.get("url") or f"https://x.com/{author or 'i'}/status/{tweet.get('id') or ''}",
        "author": author,
        "time": timestamp,
        "reactions": tweet.get("likes") or 0,
        "reply_to": tweet.get("replying_to_status") or None,
        "text": tweet.get("text") or "",
        "links": list(dict.fromkeys(links)),
        "images": len(photos),
        "videos": len(videos),
    }


def fetch_monid_replies(target, proxy, read_all):
    """调用同目录 agg_monid 读取 X 推文评论；未配置或失败时返回 (列表, 状态说明)。"""
    try:
        import agg_monid
    except Exception as error:
        return [], f"Monid 模块加载失败（{type(error).__name__}）"
    if not agg_monid.configured():
        return [], "未配置 Monid"
    try:
        data = agg_monid.topic(proxy, SimpleNamespace(
            platform="x", targets=[str(target)], all=read_all, transcript=False))
    except Exception as error:
        category = getattr(error, "error_type", type(error).__name__)
        return [], f"Monid 评论读取失败（{category}）"
    topics = data.get("topics") or []
    return (topics[0].get("posts") or []) if topics else [], ""


async def fallback_topic(value, args, proxy, primary_error):
    """当 twscrape 因解析或超时失败时，单条公开推文自动兜底到 FxTwitter + Monid。"""
    target, username = tweet_ref(value)
    try:
        tweet = await asyncio.to_thread(fetch_fxtwitter, target, proxy, username)
    except Exception as error:
        raise ForumError(f"{primary_error}；FxTwitter 兜底也失败（{type(error).__name__}）") from None
    root_post = digest_fxtwitter_post(tweet)
    raw_replies, monid_note = await asyncio.to_thread(fetch_monid_replies, target, proxy, args.all)
    replies = []
    for index, item in enumerate(raw_replies, start=2):
        reply = dict(item)
        reply["n"] = index
        if reply.get("reply_to") is None:
            reply["reply_to"] = str(target)
        replies.append(reply)
    posts = [root_post, *replies]
    reply_limit = 50 if args.all else 20
    source = "FxTwitter + Monid 兜底" if not monid_note else f"FxTwitter 兜底（{monid_note}）"
    coverage = ("twscrape 暂时失败，已自动回退到 FxTwitter（正文）+ Monid（直接回复）；不包含全部嵌套回复"
                if not monid_note
                else f"twscrape 暂时失败，已自动回退到 FxTwitter（正文）；未拿到评论（{monid_note}）")
    reported_replies = tweet.get("replies")
    return {
        "id": str(target),
        "title": excerpt(root_post["text"]),
        "url": root_post["url"],
        "source": source,
        "fallback": True,
        "fallback_from": SOURCE,
        "fallback_reason": primary_error,
        "created": root_post["time"],
        "tags": [],
        "posts_count": (reported_replies + 1) if isinstance(reported_replies, int) else len(posts),
        "read_count": len(posts),
        "complete": False,
        "coverage": coverage,
        "reply_limit": reply_limit,
        "limit_reached": len(replies) >= reply_limit,
        "related": [],
        "posts": posts,
    }


def digest_summary(tweet):
    """把推文转换为列表摘要，保留原链接与会话 ID。"""
    return {"id": str(tweet.id), "title": excerpt(tweet.rawContent), "url": tweet.url,
            "time": local_time(tweet.date.isoformat()), "author": tweet.user.username,
            "posts_count": tweet.replyCount + 1, "summary": excerpt(tweet.rawContent),
            "tags": tweet.hashtags, "reactions": tweet.likeCount,
            "conversation_id": str(tweet.conversationId)}


def digest_post(tweet, number):
    """保留正文、回复关系和图片数量；编号仅为本次读取顺序。"""
    links = [link.url for link in tweet.links]
    for reference_id in (tweet.quotedTweetId, tweet.retweetedTweetId):
        if reference_id:
            links.append(f"https://x.com/i/status/{reference_id}")
    result = {"n": number, "id": str(tweet.id), "url": tweet.url,
              "author": tweet.user.username, "time": local_time(tweet.date.isoformat()),
              "reactions": tweet.likeCount, "reply_to": str(tweet.inReplyToTweetId) if tweet.inReplyToTweetId else None,
              "text": tweet.rawContent, "links": list(dict.fromkeys(links)),
              "images": len(tweet.media.photos), "videos": len(tweet.media.videos) + len(tweet.media.animated)}
    if tweet.article:
        result["article"] = {"title": tweet.article.title, "preview": tweet.article.previewText,
                             "complete": False, "note": "X Article 未验证全文，只作为线索"}
    return result


def attach_raw(result, tweets):
    """附加不含认证信息的上游推文模型，并标明它不是 HTTP 原始响应。"""
    result["raw"] = [json.loads(tweet.json()) for tweet in tweets]
    result["raw_source"] = "twscrape 解析后的推文模型"
    return result


async def search(client, args):
    """站内搜索；多取一条判断下一页是否存在，翻页重新读取前面的结果。"""
    end = args.page * PAGE_SIZE
    tweets = await call_api(gather(client.search(args.query, limit=end + 1, kv={"product": args.sort})))
    selected = tweets[end - PAGE_SIZE:end]
    topics = []
    for tweet in selected:
        item = digest_summary(tweet)
        item["created"] = item["time"]
        item["hits"] = [{"n": None, "author": tweet.user.username,
                         "reactions": tweet.likeCount, "blurb": excerpt(tweet.rawContent)}]
        topics.append(item)
    result = {"query": args.query, "page": args.page, "source": SOURCE,
              "has_more": len(tweets) > end, "topics": topics}
    return attach_raw(result, selected) if args.raw else result


async def read_topic(client, value, args):
    """读取指定推文和直接回复；即使分页结束，也不宣称读全 X 的回复。"""
    target = tweet_id(value)
    tweet = await call_api(client.tweet_details(target))
    if tweet is None:
        raise ForumError(f"not_found: 推文 {target} 不存在或当前账号不可见")
    limit = ALL_REPLIES_LIMIT if args.all else DEFAULT_REPLIES
    replies = await call_api(gather(client.tweet_replies(target, limit=limit)), REPLY_TIMEOUT)
    posts = [tweet, *replies]
    result = {"id": str(target), "title": excerpt(tweet.rawContent), "url": tweet.url,
              "source": SOURCE, "created": local_time(tweet.date.isoformat()), "tags": tweet.hashtags,
              "posts_count": tweet.replyCount + 1, "read_count": len(posts), "complete": False,
              "coverage": "正文与可见直接回复；不包含全部嵌套回复，接口结束不代表读全",
              "reply_limit": limit, "limit_reached": len(replies) >= limit,
              "related": [], "posts": [digest_post(item, index) for index, item in enumerate(posts, start=1)]}
    return attach_raw(result, posts) if args.raw else result


async def read_feeds(client, args):
    """读取一个或多个 user/<用户名> 时间线，每个最多 20 条。"""
    results, originals = {}, []
    for feed in args.feeds:
        match = USER_FEED_PATTERN.fullmatch(feed)
        if not match:
            raise ForumError("invalid_feed: X 列表格式为 user/<用户名>，例如 user/NASA")
        user = await call_api(client.user_by_login(match.group(1)))
        if user is None:
            raise ForumError(f"not_found: 账号 {match.group(1)} 不存在或不可见")
        tweets = await call_api(gather(client.user_tweets(user.id, limit=PAGE_SIZE)))
        results[feed] = [digest_summary(tweet) for tweet in tweets]
        originals.extend(tweets)
    result = {"source": SOURCE, "feeds": results}
    return attach_raw(result, originals) if args.raw else result


def positive_integer(value):
    """限制搜索页码，避免从头重复读取大量搜索结果。"""
    number = int(value)
    if not 1 <= number <= MAX_SEARCH_PAGE:
        raise argparse.ArgumentTypeError(f"页码限 1–{MAX_SEARCH_PAGE}")
    return number


def parse_args():
    """解析与其他站点一致的命令及本地会话操作。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--proxy", default="")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--raw", action="store_true")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("login", help="由用户在本机终端隐藏输入 X 会话值")
    commands.add_parser("status", help="检查会话并验证一次搜索")
    search_parser = commands.add_parser("search")
    search_parser.add_argument("query")
    search_parser.add_argument("--page", type=positive_integer, default=1)
    search_parser.add_argument("--sort", choices=["Latest", "Top"], default="Latest")
    topic_parser = commands.add_parser("topic")
    topic_parser.add_argument("topic_ids", nargs="+")
    topic_parser.add_argument("--all", action="store_true", help=f"尝试读取最多 {ALL_REPLIES_LIMIT} 条直接回复，仍不保证读全")
    commands.add_parser("feed").add_argument("feeds", nargs="+", help="user/<用户名>，可多个")
    return parser.parse_args()


async def execute(args):
    """按命令路由；缺少会话时不创建空库或假装得到空结果。"""
    global request_count
    if not DATABASE.exists() and args.command != "login":
        if args.command == "status":
            return {"logged_in": False, "verified": False, "source": SOURCE}
        raise ForumError("not_logged_in: 请先由用户运行 x.py login 导入本人 X 会话")
    targets = getattr(args, "topic_ids", getattr(args, "feeds", []))
    if len(targets) > MAX_TARGETS:
        raise ForumError(f"target_limit: 一次最多读取 {MAX_TARGETS} 个帖子或账号")
    protect_state()
    with command_lock():
        request_count = 0
        return await dispatch(build_client(resolve_proxy(args.proxy)), args)


async def dispatch(client, args):
    """在持有跨进程锁时执行命令。"""
    if args.command == "login":
        return await login(client)
    remaining = load_rate_state().get("blocked_until", 0) - time.time()
    if remaining > 0:
        raise ForumError(f"cooldown: X 冷却中，至少 {int(remaining) + 1} 秒后再用")
    if args.command == "status":
        return await status(client)
    if args.command == "search":
        return await search(client, args)
    if args.command == "topic":
        proxy = resolve_proxy(args.proxy)
        topics = []
        for value in args.topic_ids:
            try:
                topics.append(await read_topic(client, value, args))
            except ForumError as error:
                if not str(error).startswith(FALLBACK_ERROR_PREFIXES):
                    raise
                topics.append(await fallback_topic(value, args, proxy, str(error)))
        return {"topics": topics}
    return await read_feeds(client, args)


def main():
    """运行只读命令，确保异常不会把 Cookie、认证头或响应体写入日志。"""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    upstream_logger.remove()
    args = parse_args()
    if not require_writable(STATE_DIR, args.output):
        return 2
    try:
        emit(asyncio.run(execute(args)), args.output)
        return 0
    except ForumError as error:
        LOGGER.error("%s", error)
    except (KeyboardInterrupt, EOFError):
        LOGGER.error("cancelled: 用户取消操作")
    except Exception as error:
        LOGGER.error("local_error: %s；未输出凭据或认证响应", type(error).__name__)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
