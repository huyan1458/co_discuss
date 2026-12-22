# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""环境检查：逐站报告能否使用、缺什么、怎么补，并把结果写入 ~/.forum-browsing/sites.json。

状态：ready（可用）、partial（部分可用，见说明）、unavailable（不可用）。
Agent 只使用 ready/partial 的站点；用户补齐环境后重新运行本检查。
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit

from common import CONFIG_FILE, STATE_ROOT, emit, find_chrome, load_config, local_time, resolve_proxy


SCRIPTS = Path(__file__).parent
SITES_FILE = STATE_ROOT / "sites.json"
# 首次运行要下载 Scrapling 依赖、首次启动小红书服务要下载浏览器，所以放宽
CHECK_TIMEOUT = 600
UV_URL = "https://docs.astral.sh/uv/getting-started/installation/"
PROXY_FIX = f"网络不通时，在 {CONFIG_FILE} 写入 {{\"proxy\": \"http://127.0.0.1:端口\"}}，或设置环境变量 FORUM_PROXY"


UV_SCRIPTS = ("linuxdo.py", "x.py", "bilibili.py", "youtube.py", "weixin.py", "douyin.py", "zhihu.py", "jike.py", "tieba.py")
UV_FIX = f"征得用户同意后安装 uv（当前账号即可，不需要管理员），命令见 references/setup.md 首配第 2 步；官方说明 {UV_URL}"


def find_uv():
    """返回 uv 路径；刚安装、当前会话 PATH 还没刷新时也查官方安装位置 ~/.local/bin。"""
    found = shutil.which("uv")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / ("uv.exe" if os.name == "nt" else "uv")
    return str(candidate) if candidate.is_file() else None


def run_script(name, *arguments):
    """运行同目录脚本，返回 (退出码, 解析后的输出, 错误信息最后一行)。"""
    if name in UV_SCRIPTS:
        command = [find_uv() or "uv", "run", str(SCRIPTS / name), *arguments]
    else:
        command = [sys.executable, str(SCRIPTS / name), *arguments]
    try:
        completed = subprocess.run(command, capture_output=True, timeout=CHECK_TIMEOUT,
                                   encoding="utf-8", errors="replace")
    except OSError as error:
        return 127, None, str(error)
    except subprocess.TimeoutExpired:
        return 124, None, f"超过 {CHECK_TIMEOUT} 秒未完成"
    lines = [line for line in (completed.stderr or "").splitlines() if line.strip()]
    try:
        output = json.loads(completed.stdout) if completed.stdout.strip() else None
    except json.JSONDecodeError:
        output = None
    return completed.returncode, output, lines[-1] if lines else ""


def check_linuxdo():
    """Linux.do：需要 uv、Chrome；搜索还需要登录。"""
    if not find_uv():
        return {"status": "unavailable", "detail": "未安装 uv", "fix": [UV_FIX]}
    if not find_chrome():
        return {"status": "unavailable", "detail": "未安装 Google Chrome", "fix": ["安装 Google Chrome"]}
    code, output, message = run_script("linuxdo.py", "status")
    if code != 0:
        kind = (output or {}).get("error_type")
        if kind in {"challenge", "rate_limited", "not_logged_in"}:
            fix = ("由用户在同一机器运行 Linux.do login 完成验证或登录"
                   if kind != "rate_limited" else "遵守冷却时间，不重复请求本站")
            return {"status": "partial", "detail": message + "；可用公开搜索索引继续，覆盖不完整",
                    "fix": [fix, "使用宿主 web 搜索 site:linux.do/t/ 加关键词，不将索引当作站内实时搜索"]}
        return {"status": "unavailable", "detail": message, "fix": [PROXY_FIX]}
    if output and output.get("logged_in"):
        return {"status": "ready", "detail": f"已登录 {output.get('username')}"}
    # 未登录时 status 不发网络请求，另读一次列表确认网络可达
    code, _, message = run_script("linuxdo.py", "feed", "latest")
    if code != 0:
        return {"status": "unavailable", "detail": f"未登录，且读取列表失败：{message}", "fix": [PROXY_FIX]}
    return {"status": "partial", "detail": "未登录：可以读列表和公开帖，不能站内搜索",
            "fix": [f'由用户运行 uv run "{SCRIPTS / "linuxdo.py"}" login，从任务栏打开专用 Chrome 登录']}


def check_v2ex():
    """V2EX：只需要网络。"""
    code, _, message = run_script("v2ex.py", "feed", "hot")
    if code == 0:
        return {"status": "ready", "detail": "公开 API 可用"}
    return {"status": "unavailable", "detail": message, "fix": [PROXY_FIX]}


def check_xhs():
    """小红书：需要本机 xiaohongshu-mcp 服务和扫码登录。"""
    sys.path.insert(0, str(SCRIPTS))
    import xhs  # 只取路径与安装说明，不在此发请求
    if not xhs.SERVICE_EXE.exists():
        return {"status": "unavailable", "detail": f"未安装服务：{xhs.SERVICE_EXE}",
                "fix": [f"征得用户同意后从 {xhs.RELEASES_URL}/latest/download/ 下载 {xhs.SERVICE_EXE.name} 和 "
                        f"{xhs.LOGIN_EXE.name}，放到 {xhs.SERVICE_DIR}（命令见 references/setup.md）",
                        f"然后请用户扫码登录：{xhs.login_hint()}"]}
    code, output, message = run_script("xhs.py", "status")
    if code != 0:
        return {"status": "unavailable", "detail": message, "fix": [f"查看 {xhs.SERVICE_DIR / 'server.log'}"]}
    if output and output.get("logged_in"):
        return {"status": "ready", "detail": f"已登录 {output.get('username')}"}
    return {"status": "unavailable", "detail": "服务可用但未登录", "fix": [f"扫码登录：{xhs.login_hint()}"]}


def check_x():
    """X：需要 uv 和用户授权的本机会话，以一次真实搜索验收。"""
    if not find_uv():
        return {"status": "unavailable", "detail": "未安装 uv", "fix": [UV_FIX]}
    login_fix = f'由用户在本机终端运行 uv run "{SCRIPTS / "x.py"}" login，隐藏输入本人 X 会话；不要发到聊天'
    code, output, message = run_script("x.py", "status")
    if code != 0:
        return {"status": "unavailable", "detail": message,
                "fix": ["按错误分类检查：no_account 等待接口冷却或重新登录；timeout/request_failed 核对代理或上游；blocked 在 X 页面检查验证"]}
    if output and output.get("verified"):
        return {"status": "ready", "detail": "已授权本机会话，真实搜索通过；回复不保证完整"}
    return {"status": "unavailable", "detail": "未保存可用的 X 会话", "fix": [login_fix]}


def check_bilibili():
    """B 站：匿名可搜索和读简介；字幕与完整评论需要用户扫码登录。"""
    if not find_uv():
        return {"status": "unavailable", "detail": "未安装 uv", "fix": [UV_FIX]}
    code, output, message = run_script("bilibili.py", "status")
    if code != 0:
        return {"status": "unavailable", "detail": (output or {}).get("detail") or message,
                "fix": ["核对网络；B 站默认不走代理"]}
    if output and output.get("logged_in"):
        return {"status": "ready", "detail": f"已登录 {output.get('username')}"}
    return {"status": "partial", "detail": "未登录：可以搜索、读简介和少量评论，字幕多数拿不到",
            "fix": [f'由用户在本机终端运行 uv run "{SCRIPTS / "bilibili.py"}" login，用手机 B 站扫码']}


def check_youtube():
    """YouTube：匿名读取一次探测视频验收；被人机验证拦截时需要用户导出 Cookie 文件。"""
    if not find_uv():
        return {"status": "unavailable", "detail": "未安装 uv", "fix": [UV_FIX]}
    code, output, message = run_script("youtube.py", "status")
    if code == 0 and output and output.get("verified"):
        return {"status": "ready", "detail": "探测视频读取通过" + ("（带本机 Cookie）" if output.get("cookies") else "（匿名）")}
    kind = (output or {}).get("error")
    fix = (["按 references/youtube.md 由用户导出 Cookie 文件"] if kind == "blocked" else [PROXY_FIX])
    return {"status": "unavailable", "detail": (output or {}).get("detail") or message, "fix": fix}


def check_telegram():
    """Telegram：需要 Node/npx（better-tg-cli）及本机登录态，强制 TG_READ_ONLY=1。"""
    code, output, message = run_script("telegram.py", "status")
    output = output or {}
    login_fix = '由用户本人运行：npx -y better-tg-cli auth --qr（推荐自备 my.telegram.org/apps 的 api_id/api_hash）'
    if code != 0:
        kind = output.get("error_type") or "unavailable"
        fix = ["安装 Node.js（含 npx）后重试"] if kind == "missing_cli" else [PROXY_FIX]
        return {"status": "unavailable", "error_type": kind,
                "detail": output.get("detail") or output.get("message") or message, "fix": fix}
    if output.get("logged_in"):
        who = output.get("username") or "已登录"
        return {"status": "ready", "detail": f"已登录 {who}（better-tg-cli {output.get('version') or ''}，只读模式）".strip()}
    return {"status": "unavailable", "error_type": "not_logged_in",
            "detail": output.get("detail") or "未登录 Telegram 会话（better-tg-cli 只读模式就绪）",
            "fix": [login_fix]}


def check_channel(site):
    """检查新增渠道的公开数据入口或独立会话状态。"""
    script = site + ".py"
    if site == "reddit":
        code, output, message = run_script(script, "feed", "r/sqlite")
        if not code and (output or {}).get("feeds", {}).get("r/sqlite"):
            return {"status": "ready", "detail": "Arctic Shift 归档可读，延迟约 36 小时"}
        return {"status": "unavailable", "detail": (output or {}).get("message") or message or "归档未返回帖子",
                "fix": ["稍后检查归档状态；近期线索可用宿主搜索 site:reddit.com"]}
    if site != "hackernews":
        if not find_uv():
            return {"status": "unavailable", "detail": "未安装 uv", "fix": [UV_FIX]}
        if not find_chrome():
            return {"status": "partial" if site == "weixin" else "unavailable",
                    "detail": "缺少 Chrome，公众号已知文章链接仍可直读" if site == "weixin" else "缺少 Chrome",
                    "fix": ["安装 Google Chrome"]}
    if site == "hackernews":
        code, output, message = run_script(script, "feed", "top", "--limit", "1")
        if not code and (output or {}).get("feeds", {}).get("top"):
            return {"status": "ready", "detail": "Algolia 首页列表读取成功"}
        return {"status": "unavailable", "detail": message or "首页列表为空", "fix": [PROXY_FIX]}
    if site == "weixin":
        code, output, message = run_script(script, "search", "Python")
        if not code and (output or {}).get("topics"):
            return {"status": "ready", "detail": "搜狗微信搜索返回文章"}
        return {"status": "partial", "detail": (output or {}).get("message") or message or "未取得搜索结果",
                "fix": ["已知文章链接可用 topic，搜索故障见 references/weixin.md"]}
    code, output, message = run_script(script, "status")
    output = output or {}
    login = f'uv run "{SCRIPTS / script}" login'
    if site == "tieba":
        if code or output.get("error_type"):
            return failure(site, output.get("error_type") or "unavailable",
                           output.get("message") or message or "贴吧状态检查失败", "unavailable")
        if not output.get("logged_in"):
            return {"status": "unavailable", "error_type": "not_logged_in",
                    "detail": "未登录（匿名无法读完整评论楼层）", "fix": [login]}
        if not output.get("search_ok"):
            return failure(site, "empty_results", "已登录但贴吧探测词未取得结果", "unavailable")
        return {"status": "ready", "detail": "已登录，站内搜索通过"}
    if code or "logged_in" not in output:
        return {"status": "unavailable", "detail": output.get("message") or output.get("error") or message
                or "未取得会话状态", "fix": [f"见 references/{site}.md"]}
    if output["logged_in"]:
        if site == "jike":
            return {"status": "ready", "detail": "已登录，站内搜索响应已验证"}
        return {"status": "ready", "detail": "status 已检测到登录会话"}
    if site == "douyin":
        return {"status": "partial", "detail": "可匿名读视频和少量评论，搜索需要登录", "fix": [login]}
    return {"status": "unavailable", "detail": "未登录", "fix": [login]}


FAST = {"linuxdo": check_linuxdo, "v2ex": check_v2ex, "xhs": check_xhs, "x": check_x,
        "bilibili": check_bilibili, "youtube": check_youtube, "telegram": check_telegram}
SITES = (*FAST, "hackernews", "reddit", "weixin", "zhihu", "douyin", "jike", "tieba")
AUTH_SITES = ("linuxdo", "xhs", "x", "bilibili", "zhihu", "douyin", "jike", "tieba", "telegram")
TAG_VOCAB = {
    "lang": ("中文", "英文"),
    "domain": ("AI", "开发", "数码", "消费", "生活", "产品", "职场", "游戏"),
    "value": ("亲历口碑", "讨论争鸣", "故障排查", "实测演示", "深度分析", "一手动态"),
}
TAG_DIM = {tag: dim for dim, words in TAG_VOCAB.items() for tag in words}
TAG_ALIASES = {
    "海外": "英文",
    "硬件": "数码", "硬件折腾": "数码",
    "消费选购": "消费", "消费口碑": "消费", "日用消费": "消费", "日常消费": "消费",
    "本地生活": "生活",
    "技术": "开发", "开源": "开发", "开发者": "开发", "开发工具": "开发", "开发与开源": "开发",
    "SaaS": "产品", "软件与SaaS": "产品", "创业": "产品",
    "避坑": "亲历口碑", "避坑口碑": "亲历口碑", "口碑": "亲历口碑", "真实口碑": "亲历口碑",
    "使用体验": "亲历口碑", "购买避坑": "亲历口碑",
    "评测": "实测演示", "教程": "实测演示", "体验评测": "实测演示", "对比实测": "实测演示",
    "实测教程": "实测演示", "使用演示": "实测演示",
    "长文": "深度分析", "深度长析": "深度分析", "选型分析": "深度分析", "行业分析": "深度分析",
    "行业动态": "一手动态", "科技圈动态": "一手动态", "产品动态": "一手动态",
    "故障折腾": "故障排查", "社区讨论": "讨论争鸣",
}
SITE_TAGS = {
    "linuxdo": ["中文", "AI", "开发", "数码", "讨论争鸣", "故障排查", "亲历口碑"],
    "v2ex": ["中文", "开发", "数码", "产品", "职场", "讨论争鸣", "故障排查", "亲历口碑"],
    "xhs": ["中文", "消费", "生活", "数码", "亲历口碑"],
    "bilibili": ["中文", "数码", "游戏", "AI", "实测演示", "亲历口碑"],
    "zhihu": ["中文", "AI", "数码", "消费", "职场", "深度分析", "亲历口碑"],
    "douyin": ["中文", "消费", "生活", "实测演示", "亲历口碑"],
    "weixin": ["中文", "AI", "产品", "开发", "深度分析", "一手动态"],
    "tieba": ["中文", "数码", "游戏", "消费", "亲历口碑", "故障排查", "讨论争鸣"],
    "jike": ["中文", "AI", "产品", "一手动态", "亲历口碑"],
    "x": ["中文", "英文", "AI", "开发", "产品", "一手动态", "亲历口碑"],
    "reddit": ["英文", "开发", "AI", "数码", "消费", "产品", "亲历口碑", "故障排查", "讨论争鸣"],
    "hackernews": ["英文", "开发", "AI", "产品", "讨论争鸣", "深度分析"],
    "youtube": ["英文", "数码", "消费", "AI", "游戏", "实测演示", "深度分析"],
    "telegram": ["中文", "英文", "AI", "开发", "产品", "一手动态", "讨论争鸣", "亲历口碑"],
    "tiktok": ["英文", "消费", "生活", "实测演示"],
    "instagram": ["英文", "消费", "生活", "一手动态"],
}
SITE_CAPS = {
    "weixin": {"comments": False},
    "zhihu": {"comments": False},
    "tiktok": {"via": "aggregate"},
    "instagram": {"via": "aggregate", "search": False},
}
# 渠道运行期备注：默认留空，仅在执行渠道遇到可复现的限流、掉登录或接口限制时按需补充。
SITE_NOTES: dict[str, str] = {
    "linuxdo": "Windows 每条命令后台启动最小化 Chrome，命令结束自动关闭。遇验证停止本站请求，先查公开索引；恢复时运行 login，从任务栏打开专用窗口由本人验证，等终端确认成功。",
    "telegram": "基于 better-tg-cli（强制 TG_READ_ONLY=1，仅只读）。需本人运行 npx -y better-tg-cli auth --qr 登录（推荐自备 my.telegram.org/apps 的 api_id/api_hash）；国内网络通常需开启代理 TUN 模式。",
}
for _site, _tags in SITE_TAGS.items():
    for _tag in _tags:
        if _tag not in TAG_DIM:
            raise AssertionError(f"SITE_TAGS[{_site!r}] 含未登记标签: {_tag!r}")
QUERIES = {"reddit": "Claude", "hackernews": "Ask HN", "weixin": "Python",
           "douyin": "咖啡", "zhihu": "咖啡", "tieba": "迷你主机"}


def cooldown(site):
    """读取客户端共用的绝对时间戳，返回剩余秒数。"""
    folder = "linux-do" if site == "linuxdo" else site
    path = STATE_ROOT / folder / "rate.json"
    if not path.exists():
        return 0
    rate = json.loads(path.read_text(encoding="utf-8"))
    until = max(rate.get("challenge_until", 0), rate.get("blocked_until", 0))
    return max(0, math.ceil(until - time.time()))


def failure(site, kind, message, status):
    """返回失败分类和与本站相符的处理方法。"""
    if kind in {"not_logged_in", "need_login", "no_account"}:
        fix = f"由用户在技能目录运行 uv run scripts/{site}.py login"
        if site == "xhs":
            import xhs
            fix = "在本机扫码登录：" + str(xhs.login_hint())
        if site == "youtube":
            fix = "按 references/youtube.md 导出本人 Cookie 后重新检查"
        if site == "telegram":
            fix = "由用户本人运行 npx -y better-tg-cli auth --qr（推荐自备 my.telegram.org/apps 的 api_id/api_hash）"
    elif kind in {"rate_limited", "challenge", "blocked", "cooldown", "busy"}:
        fix = f"等待本站冷却或任务结束，人工恢复见 references/{site}.md"
    elif site == "reddit" and kind == "unavailable":
        fix = "检查 Arctic Shift 状态，HTTP 530/1033 时等待源站恢复"
    elif kind == "invalid_output":
        fix = f"核对 scripts/{site}.py 的 JSON 字段及站点接口"
    elif kind == "empty_results":
        fix = "查看站点档案和查询范围，稍后更换关键词做单站核实"
    else:
        fix = f"按 references/{site}.md 核对依赖、代理及服务状态"
    return {"status": status, "error_type": kind, "detail": message, "fix": [fix]}


def probe(site, command, arguments):
    """执行一次正式站点命令，区分请求错误、空列表和结构错误。"""
    code, data, message = run_script(site + ".py", command, *arguments)
    data = data if isinstance(data, dict) else {}
    rows = data.get("topics")
    first = rows[0] if isinstance(rows, list) and rows and isinstance(rows[0], dict) else {}
    error = first if first.get("error") or first.get("error_type") else data
    if code or error.get("error") or error.get("error_type") or data.get("ok") is False:
        detail = error.get("message") or error.get("detail") or error.get("error") or message
        kind = error.get("error_type") or error.get("error") or ""
        if not isinstance(kind, str) or not kind.isascii() or " " in kind or not kind:
            kind = "timeout" if code == 124 else "unavailable"
        if kind == "unavailable":
            lower = str(detail).lower()
            for key in ("rate_limited", "challenge", "not_logged_in", "no_account", "blocked", "busy"):
                if key in lower:
                    kind = key
                    break
            if kind == "unavailable" and ("验证" in lower or "风控" in lower):
                kind = "challenge"
            elif kind == "unavailable" and "未登录" in lower:
                kind = "not_logged_in"
        return [], kind, str(detail or kind)
    if rows == []:
        return [], "empty_results", "探测词或帖子未返回数据"
    if not first.get("id") or not first.get("url") or not (first.get("title") or first.get("text")):
        return [], "invalid_output", "首条结果缺少 id、url 或标题/正文"
    if command == "topic":
        rows = first.get("posts")
        body = rows[0].get("text") if isinstance(rows, list) and rows and isinstance(rows[0], dict) else None
        if not isinstance(body, str) or not body.strip():
            return [], "invalid_output", "详情的首楼缺少可读正文"
    return rows, None, None


def inspect_site(site, deep):
    """串行检查一个渠道；搜索、详情各最多调用一次。"""
    started = time.monotonic()
    metrics = {"search_ok": None, "topic_ok": None, "search_count": 0, "post_count": 0}
    try:
        remaining = cooldown(site)
        if remaining:
            result = failure(site, "cooldown", f"剩余 {remaining} 秒", "unavailable")
            result["remaining_seconds"] = remaining
        elif deep:
            result = deep_check(site, metrics)
        else:
            result = FAST[site]() if site in FAST else check_channel(site)
    except (OSError, ValueError, TypeError) as error:
        result = failure(site, "unavailable", str(error), "unavailable")
    if deep:
        result.update(metrics, elapsed_seconds=round(time.monotonic() - started, 2))
    return result


def deep_check(site, metrics):
    """复用站点自身的依赖、登录与预算检查，避免 status 重复计费。"""
    if f"{site}.py" in UV_SCRIPTS and not find_uv():
        return {"status": "unavailable", "error_type": "missing_uv", "detail": "未安装 uv",
                "fix": [UV_FIX]}
    args = [QUERIES.get(site, "claude")]
    if site == "reddit":
        args.extend(["--sub", "ClaudeAI"])
    topics, kind, detail = probe(site, "search", args)
    metrics.update(search_ok=not kind, search_count=len(topics))
    if kind:
        status = "partial" if site == "douyin" and kind == "not_logged_in" else "unavailable"
        return failure(site, kind, detail, status)
    if site in {"x", "xhs"}:
        return {"status": "partial", "detail": "搜索已验证，按预算跳过读帖"}
    remaining = cooldown(site)
    if remaining:
        return failure(site, "cooldown", f"搜索后冷却，剩余 {remaining} 秒", "partial") | {
            "remaining_seconds": remaining}
    target = topics[0]["url" if site in {"weixin", "zhihu"} else "id"]
    posts, kind, detail = probe(site, "topic", [str(target)])
    metrics.update(topic_ok=not kind, post_count=len(posts))
    if kind:
        return failure(site, kind, detail, "partial")
    return {"status": "ready", "detail": "真实搜索和首条结果读帖通过"}


@contextmanager
def cache_lock():
    """只在合并和替换缓存时跨进程加锁，避免并发检查丢失其他站点记录。"""
    with (STATE_ROOT / "sites.lock").open("a+b") as handle:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def save_result(result, merge):
    """在锁内读取最新缓存，原子写入本次检查结果。"""
    STATE_ROOT.mkdir(parents=True, exist_ok=True)
    with cache_lock():
        saved = result.copy()
        if merge and SITES_FILE.exists():
            old = json.loads(SITES_FILE.read_text(encoding="utf-8"))
            saved["sites"] = old["sites"] | result["sites"]
        with tempfile.NamedTemporaryFile(dir=STATE_ROOT, delete=False, mode="w",
                                         encoding="utf-8") as temporary:
            json.dump(saved, temporary, ensure_ascii=False, indent=1)
        try:
            os.replace(temporary.name, SITES_FILE)
        finally:
            Path(temporary.name).unlink(missing_ok=True)


def redact_proxy(value):
    """脱敏代理 URL 中的认证凭据，仅输出协议、主机与端口。"""
    if not value:
        return None
    has_scheme = "://" in value
    try:
        parts = urlsplit(value if has_scheme else f"http://{value}")
        port = parts.port
    except ValueError:
        return "已配置"
    if not parts.hostname:
        return "已配置"
    host = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    netloc = f"{host}:{port}" if port else host
    return f"{parts.scheme}://{netloc}" if has_scheme else netloc


def normalize_tag(raw):
    """将用户输入或旧词归一化为受控标准词，未知词抛 ValueError。"""
    token = raw.strip()
    mapped = TAG_ALIASES.get(token, token)
    if mapped not in TAG_DIM:
        vocab_text = "；".join(f"{dim}: {', '.join(words)}" for dim, words in TAG_VOCAB.items())
        raise ValueError(f"未知标签 {token!r}。可用标准词：{vocab_text}")
    return mapped


def select_sites_by_tags(raw_tags, lang=None, limit=None):
    """三维度正交筛选：语言硬过滤不计分，领域与信息价值跨维度同时命中才入选，按总命中数降序。"""
    grouped = {"lang": [], "domain": [], "value": []}
    if lang:
        for item in lang.split(","):
            if item.strip():
                canon = normalize_tag(item)
                if TAG_DIM[canon] != "lang":
                    raise ValueError(f"--lang 只接受语言词：{', '.join(TAG_VOCAB['lang'])}")
                if canon not in grouped["lang"]:
                    grouped["lang"].append(canon)
    if raw_tags:
        for item in raw_tags.split(","):
            if item.strip():
                canon = normalize_tag(item)
                dim = TAG_DIM[canon]
                if canon not in grouped[dim]:
                    grouped[dim].append(canon)
    if not any(grouped.values()):
        return []
    site_order = list(SITE_TAGS)
    scored = []
    for site, tags in SITE_TAGS.items():
        tag_set = set(tags)
        if grouped["lang"] and not any(t in tag_set for t in grouped["lang"]):
            continue
        matched = []
        ok = True
        for dim in ("domain", "value"):
            if grouped[dim]:
                dim_hits = [t for t in grouped[dim] if t in tag_set]
                if not dim_hits:
                    ok = False
                    break
                matched.extend(dim_hits)
        if ok:
            scored.append((len(matched), site_order.index(site), site, matched))
    scored.sort(key=lambda item: (-item[0], item[1]))
    if limit is not None and limit > 0:
        scored = scored[:limit]
    return [{"site": site, "score": score, "matched": matched,
             "via": SITE_CAPS.get(site, {}).get("via", "local"),
             **{k: v for k, v in SITE_CAPS.get(site, {}).items() if k != "via"},
             **({"notes": SITE_NOTES[site]} if SITE_NOTES.get(site) else {})}
            for score, _, site, matched in scored]


def main():
    """运行全站或指定渠道的体检，合并结果到本机缓存。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--site", help="逗号分隔的站点：" + ", ".join(SITES))
    parser.add_argument("--tags", help="按三维度受控标签筛选（如：数码,消费,亲历口碑；支持常见同义词）")
    parser.add_argument("--lang", help="语言硬过滤（中文 / 英文，不参与计分）")
    parser.add_argument("--limit", type=int, help="限制 --tags 筛选返回的渠道数量（如 5）")
    parser.add_argument("--list-tags", action="store_true",
                        help="列出词表与各渠道标签（配合 --tags/--lang 可纯本地预览选站结果，不发请求）")
    parser.add_argument("--preflight", action="store_true",
                        help="派活前一键并发预检（未指定 --site/--tags 时检测全部登录态渠道）")
    parser.add_argument("--deep", action="store_true", help="验证真实搜索和首条结果")
    args = parser.parse_args()
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    tag_matches = None
    if args.tags is not None or args.lang is not None:
        try:
            tag_matches = select_sites_by_tags(args.tags, lang=args.lang, limit=args.limit)
        except ValueError as error:
            parser.error(str(error))
    if args.list_tags:
        payload = {
            "vocab": {dim: list(words) for dim, words in TAG_VOCAB.items()},
            "sites": {site: {"tags": tags, "requires_auth": site in AUTH_SITES,
                             "via": SITE_CAPS.get(site, {}).get("via", "local"),
                             **{k: v for k, v in SITE_CAPS.get(site, {}).items() if k != "via"},
                             **({"notes": SITE_NOTES[site]} if SITE_NOTES.get(site) else {})}
                      for site, tags in SITE_TAGS.items()},
        }
        if tag_matches is not None:
            payload["matched"] = tag_matches
        emit(payload, None)
        return 0
    aggregate_matches = []
    if args.site is not None:
        sites = list(dict.fromkeys(s.strip() for s in args.site.split(",") if s.strip()))
        if set(sites) - set(SITES):
            parser.error("未知站点，可选 " + ", ".join(SITES))
    elif tag_matches is not None:
        sites = [m["site"] for m in tag_matches if m["site"] in SITES]
        aggregate_matches = [m for m in tag_matches if m["site"] not in SITES]
        if not sites and not aggregate_matches:
            parser.error("没有匹配该标签组合的渠道，可用 --list-tags 查看完整词表")
    elif args.preflight:
        sites = list(AUTH_SITES)
    else:
        sites = list(SITES)
    config = load_config()
    now_str = local_time(datetime.now(timezone.utc).isoformat())
    records = {}
    if args.preflight and not args.deep and len(sites) > 1:
        with ThreadPoolExecutor(max_workers=min(4, len(sites))) as pool:
            futures = {site: pool.submit(inspect_site, site, False) for site in sites}
            for site in sites:
                records[site] = futures[site].result()
    else:
        for site in sites:
            records[site] = inspect_site(site, args.deep)
    for site in sites:
        records[site]["tags"] = SITE_TAGS.get(site, [])
        if SITE_NOTES.get(site):
            records[site]["notes"] = SITE_NOTES[site]
        if args.site is not None or tag_matches is not None or args.preflight or args.deep:
            records[site]["checked_at"] = now_str
    result = {"checked_at": now_str,
              "config": {"file": str(CONFIG_FILE), "proxy": redact_proxy(resolve_proxy("")),
                         "utc_offset": config.get("utc_offset") or "未设置，使用系统时区"},
              "sites": records}
    if tag_matches is not None:
        result["matched"] = tag_matches
    if aggregate_matches:
        result["aggregate_matches"] = aggregate_matches
    if args.preflight:
        result["preflight"] = {
            "ready": [s for s in sites if records[s].get("status") == "ready"],
            "partial": [s for s in sites if records[s].get("status") == "partial"],
            "blocked": [s for s in sites if records[s].get("status") == "unavailable"],
        }
    if sites:
        save_result(result, args.site is not None or tag_matches is not None or args.preflight)
    emit(result, None)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
