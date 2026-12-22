# /// script
# requires-python = ">=3.10"
# dependencies = []
# ///
"""用 better-tg-cli 以只读方式读取 Telegram 群聊、频道与搜索结果。

硬约束：每次调用子进程都强制设置 TG_READ_ONLY=1，且仅封装只读命令（check / chats / inbox / read / search）。
不封装发送、编辑、删除、进退群、原始 api 或第三方 login-key 登录；登录须由用户本人交互完成。
"""

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

from common import emit, excerpt, local_time

CLI_TIMEOUT = 60
LOGIN_HINT = (
    "由用户本人运行：npx -y better-tg-cli auth --qr "
    "（推荐自备 https://my.telegram.org/apps 的 api_id/api_hash；"
    "也可用 npx -y better-tg-cli onboard 打开本机扫码页，勿将验证码或 2FA 发进聊天）"
)
TG_EXIT_APPROVAL = 3
TG_EXIT_WRITE_OFF = 4
TG_EXIT_NOT_LOGGED_IN = 5


def find_cli():
    """查找可用的 better-tg-cli 命令前缀；优先使用已安装的 npx（Windows 用 npx.cmd）。"""
    npx = shutil.which("npx.cmd" if os.name == "nt" else "npx") or shutil.which("npx")
    if npx:
        return [npx, "-y", "better-tg-cli"]
    # 避免误调用无关的同名 telegram 二进制：只有显式确认安装路径时才回退
    tg = shutil.which("telegram.cmd" if os.name == "nt" else "telegram") or shutil.which("telegram")
    if tg:
        return [tg]
    return None


def _run(args, timeout=CLI_TIMEOUT):
    """在强制 TG_READ_ONLY=1 下执行 better-tg-cli 子命令并解析 JSON 输出。"""
    prefix = find_cli()
    if not prefix:
        return 127, None, "未找到 npx 或 telegram（better-tg-cli）；请先安装 Node.js"
    env = os.environ.copy()
    env["TG_READ_ONLY"] = "1"
    command = [*prefix, *args]
    kwargs = {}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            timeout=timeout,
            encoding="utf-8",
            errors="replace",
            env=env,
            **kwargs,
        )
    except OSError as error:
        return 127, None, str(error)
    except subprocess.TimeoutExpired:
        return 124, None, f"调用 better-tg-cli 超过 {timeout} 秒未完成"

    raw = (completed.stdout or "").strip()
    data = None
    if raw:
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            # 某些情况下 stdout 可能夹杂前置提示行，尝试解析最后一个 JSON 对象/数组行
            for line in reversed(raw.splitlines()):
                line = line.strip()
                if line.startswith("{") or line.startswith("["):
                    try:
                        data = json.loads(line)
                        break
                    except json.JSONDecodeError:
                        continue
    err_lines = [line.strip() for line in (completed.stderr or "").splitlines() if line.strip()]
    err_msg = err_lines[-1] if err_lines else ""
    if isinstance(data, dict) and isinstance(data.get("error"), dict):
        err_msg = data["error"].get("message") or data["error"].get("code") or err_msg
    return completed.returncode, data, err_msg


def _error_type_from(code, data, message):
    if code == 127:
        return "missing_cli"
    if code == 124:
        return "timeout"
    if code == TG_EXIT_NOT_LOGGED_IN:
        return "not_logged_in"
    if code in (TG_EXIT_APPROVAL, TG_EXIT_WRITE_OFF):
        return "blocked"
    err_code = ""
    if isinstance(data, dict) and isinstance(data.get("error"), dict):
        err_code = str(data["error"].get("code") or "").lower()
    text = f"{err_code} {message}".lower()
    if any(k in text for k in ("not_configured", "not_logged_in", "auth", "session", "login")):
        return "not_logged_in"
    if any(k in text for k in ("flood", "rate", "too many")):
        return "rate_limited"
    if any(k in text for k in ("timeout", "etimedout", "econnreset", "enotfound", "network", "socket")):
        return "timeout"
    return "unavailable"


def _fail(code, data, message):
    kind = _error_type_from(code, data, message)
    return {
        "ok": False,
        "error_type": kind,
        "message": message or f"better-tg-cli 返回错误（exit {code}）",
        "source": "better-tg-cli (MTProto)",
        "fix": [LOGIN_HINT] if kind == "not_logged_in" else [],
    }


def _items(data):
    """兼容 better-tg-cli 返回数组或包裹对象（chats/messages/results/items）。"""
    if isinstance(data, list):
        return [item for item in data if isinstance(item, dict)]
    if isinstance(data, dict):
        for key in ("messages", "results", "chats", "items", "dialogs"):
            val = data.get(key)
            if isinstance(val, list):
                return [item for item in val if isinstance(item, dict)]
    return []


def _format_time(value):
    if not value:
        return None
    if isinstance(value, str):
        return local_time(value) or value
    return str(value)


def _msg_url(chat_ref, msg_id):
    if not chat_ref or not msg_id:
        return None
    ref = str(chat_ref).strip()
    if ref.startswith("@"):
        return f"https://t.me/{ref[1:]}/{msg_id}"
    return None


def _chat_url(item):
    username = item.get("username") or ""
    if username:
        return f"https://t.me/{str(username).lstrip('@')}"
    cid = item.get("id") or item.get("chatId") or ""
    return f"tg://openmessage?chat_id={cid}" if cid else None


def cmd_status(_args):
    code, data, err = _run(["check", "--json"])
    if code == 127:
        return 1, {"ok": False, "error_type": "missing_cli", "logged_in": False, "detail": err}
    if code == 124:
        return 1, {"ok": False, "error_type": "timeout", "logged_in": False, "detail": err}
    if isinstance(data, dict):
        authenticated = bool(data.get("authenticated"))
        configured = bool(data.get("configured"))
        payload = {
            "ok": True,
            "configured": configured,
            "logged_in": authenticated,
            "write_mode": data.get("writeMode") or "read-only",
            "writes": data.get("writes") or "off",
            "secret_store": data.get("secretStore") or "",
            "version": data.get("version") or "",
            "cli": "better-tg-cli",
        }
        if data.get("account"):
            acc = data["account"]
            if isinstance(acc, dict):
                payload["username"] = acc.get("username") or acc.get("firstName") or acc.get("name") or "已登录"
            else:
                payload["username"] = str(acc)
        if not authenticated:
            payload["detail"] = err or "未登录 Telegram 会话"
            payload["login_hint"] = LOGIN_HINT
        return 0, payload
    return 1, _fail(code, data, err)


def cmd_login(_args):
    return 0, {
        "ok": True,
        "action": "manual_login_required",
        "message": LOGIN_HINT,
        "commands": [
            "npx -y better-tg-cli auth --qr",
            "npx -y better-tg-cli onboard",
        ],
        "note": "为安全起见，本脚本强制只读且不代执行交互登录；请使用自己申请的 api_id/api_hash，勿使用第三方 login-key。",
    }


def cmd_search(args):
    cli_args = ["search", args.query, "-n", str(args.limit), "--json"]
    if args.chat:
        cli_args.extend(["--chat", args.chat])
    if args.since:
        cli_args.extend(["--since", args.since])
    if args.until:
        cli_args.extend(["--until", args.until])
    if args.kind:
        cli_args.extend(["--type", args.kind])
    code, data, err = _run(cli_args)
    if code != 0:
        return 1, _fail(code, data, err)
    rows = _items(data)
    topics = []
    for row in rows:
        mid = row.get("id") or row.get("messageId")
        chat = row.get("chat") or row.get("chatTitle") or args.chat or ""
        if isinstance(chat, dict):
            chat_title = chat.get("title") or chat.get("username") or str(chat.get("id") or "")
            chat_user = chat.get("username") or ""
        else:
            chat_title = str(chat)
            chat_user = row.get("chatUsername") or (args.chat if (args.chat or "").startswith("@") else "")
        sender = row.get("sender") or row.get("from") or row.get("author") or ""
        if isinstance(sender, dict):
            sender = sender.get("username") or sender.get("name") or sender.get("firstName") or str(sender.get("id") or "")
        text = row.get("text") or row.get("message") or ""
        url = row.get("link") or _msg_url(f"@{chat_user.lstrip('@')}" if chat_user else "", mid) or f"tg://msg?id={mid}"
        topics.append({
            "id": str(mid) if mid is not None else "",
            "title": f"[{chat_title}] {excerpt(text, 60)}" if chat_title else excerpt(text, 60),
            "chat": chat_title,
            "url": url,
            "author": str(sender),
            "created": _format_time(row.get("date") or row.get("time") or row.get("created")),
            "excerpt": excerpt(text),
            "text": text,
        })
    return 0, {
        "query": args.query,
        "chat": args.chat,
        "source": "better-tg-cli (MTProto, TG_READ_ONLY=1)",
        "count": len(topics),
        "has_more": len(topics) >= args.limit,
        "topics": topics,
    }


def cmd_topic(args):
    limit = max(args.limit, 200) if args.all else args.limit
    topics = []
    any_error = False
    for target in args.targets:
        cli_args = ["read", target, "-n", str(limit), "--json"]
        if args.since:
            cli_args.extend(["--since", args.since])
        if args.until:
            cli_args.extend(["--until", args.until])
        if args.topic_id:
            cli_args.extend(["--topic", str(args.topic_id)])
        if args.thread_id:
            cli_args.extend(["--thread", str(args.thread_id)])
        if args.unread:
            cli_args.append("--unread")
        if args.asc:
            cli_args.append("--asc")
        code, data, err = _run(cli_args)
        if code != 0:
            any_error = True
            topics.append(_fail(code, data, err) | {"id": target})
            continue
        rows = _items(data)
        posts = []
        for idx, row in enumerate(rows, 1):
            sender = row.get("sender") or row.get("from") or row.get("author") or ""
            if isinstance(sender, dict):
                sender = sender.get("username") or sender.get("name") or sender.get("firstName") or str(sender.get("id") or "")
            text = row.get("text") or row.get("message") or ""
            posts.append({
                "n": idx,
                "id": row.get("id") or row.get("messageId"),
                "author": str(sender),
                "time": _format_time(row.get("date") or row.get("time") or row.get("created")),
                "reply_to": row.get("replyTo") or row.get("reply_to"),
                "text": text,
                "images": 1 if row.get("media") in ("photo", "image") else 0,
            })
        url = f"https://t.me/{target.lstrip('@')}" if target.startswith("@") else f"tg://chat?id={target}"
        topics.append({
            "id": target,
            "title": target,
            "url": url,
            "source": "better-tg-cli (MTProto, TG_READ_ONLY=1)",
            "posts_count": len(posts),
            "read_count": len(posts),
            "complete": len(posts) < limit,
            "posts": posts,
        })
    return (1 if any_error and len(topics) == 1 else 0), {"topics": topics}


def cmd_feed(args):
    feeds = {}
    targets = args.lists or ["chats"]
    any_error = False
    for name in targets:
        if name == "unread":
            cli_args = ["inbox", "-n", str(args.limit), "--json"]
        elif name in ("group", "groups", "supergroup", "channel", "channels", "user", "bot"):
            t = {"groups": "group", "channels": "channel"}.get(name, name)
            cli_args = ["chats", "--type", t, "-n", str(args.limit), "--json"]
        elif name == "chats":
            cli_args = ["chats", "-n", str(args.limit), "--json"]
        else:
            cli_args = ["chats", "-q", name, "-n", str(args.limit), "--json"]
        code, data, err = _run(cli_args)
        if code != 0:
            any_error = True
            feeds[name] = [_fail(code, data, err)]
            continue
        rows = _items(data)
        feeds[name] = [
            {
                "id": str(row.get("id") or row.get("chatId") or ""),
                "title": row.get("title") or row.get("name") or row.get("username") or "",
                "type": row.get("type") or "",
                "username": row.get("username") or "",
                "unread": row.get("unread") or row.get("unreadCount") or 0,
                "url": _chat_url(row),
                "excerpt": excerpt(row.get("lastMessage") if isinstance(row.get("lastMessage"), str) else ""),
            }
            for row in rows
        ]
    return (1 if any_error and len(targets) == 1 else 0), {
        "source": "better-tg-cli (MTProto, TG_READ_ONLY=1)",
        "feeds": feeds,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", help="把 JSON 输出写入文件（UTF-8）")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status", help="检查 better-tg-cli 与本机 Telegram 登录态（只读）")
    sub.add_parser("login", help="打印本机安全登录命令（不代执行）")

    p_search = sub.add_parser("search", help="按关键词搜索全部会话或指定群聊")
    p_search.add_argument("query")
    p_search.add_argument("--chat", help="限定群名、@username 或数字 ID")
    p_search.add_argument("--since", help='起始时间（如 "1h"、"7d"、"2026-12-01"）')
    p_search.add_argument("--until", help="结束时间")
    p_search.add_argument("--type", dest="kind", help="消息类型（photo/video/url/document/pinned 等）")
    p_search.add_argument("--limit", type=int, default=30)

    p_topic = sub.add_parser("topic", help="读取指定群/频道/会话的消息（群名、@username 或数字 ID）")
    p_topic.add_argument("targets", nargs="+")
    p_topic.add_argument("--limit", type=int, default=50)
    p_topic.add_argument("--since", help='起始时间（如 "1h"、"7d"、"2026-12-01"）')
    p_topic.add_argument("--until", help="结束时间")
    p_topic.add_argument("--topic", dest="topic_id", type=int, help="论坛群 Topic ID")
    p_topic.add_argument("--thread", dest="thread_id", type=int, help="回复串消息 ID")
    p_topic.add_argument("--unread", action="store_true", help="仅读未读消息")
    p_topic.add_argument("--asc", action="store_true", help="按时间正序输出")
    p_topic.add_argument("--all", action="store_true", help="放宽读取上限至 200 条")

    p_feed = sub.add_parser("feed", help="列出群聊/频道/未读列表（chats/unread/groups/channels/关键词）")
    p_feed.add_argument("lists", nargs="*")
    p_feed.add_argument("--limit", type=int, default=50)

    args = parser.parse_args()
    handlers = {
        "status": cmd_status,
        "login": cmd_login,
        "search": cmd_search,
        "topic": cmd_topic,
        "feed": cmd_feed,
    }
    code, payload = handlers[args.command](args)
    if args.output:
        Path(args.output).write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
        print(json.dumps({"ok": code == 0, "output": args.output}, ensure_ascii=False))
    else:
        emit(payload, None)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
