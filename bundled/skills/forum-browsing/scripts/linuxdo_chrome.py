"""Linux.do 的 Windows 单次命令 Chrome。调用方须持有站点会话锁。"""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import subprocess
import time
from types import SimpleNamespace
from urllib.parse import urlsplit

from patchright.sync_api import Error as BrowserError, sync_playwright

from browser_common import SessionError
from common import find_chrome

START_TIMEOUT = 15
EXIT_TIMEOUT = 10
POLL_SECONDS = 0.25
SW_SHOWMINNOACTIVE = 7
LOOPBACK = "127.0.0.1"


def _endpoint(profile):
    # Chrome 自选空闲端口；只接受此独立目录的浏览器端点和 IPv4 回环监听。
    try:
        port, path = (profile / "DevToolsActivePort").read_text(encoding="ascii").splitlines()
        port = int(port)
    except (OSError, ValueError):
        return None
    if not 0 < port < 65536 or not re.fullmatch(r"/devtools/browser/[\da-fA-F-]+", path):
        return None
    address = f"{LOOPBACK}:{port}"
    netstat = Path(os.environ["SystemRoot"]) / "System32/netstat.exe"
    output = subprocess.check_output([netstat, "-ano", "-p", "tcp"], timeout=5,
                                     creationflags=subprocess.CREATE_NO_WINDOW)
    for line in output.decode("ascii", "ignore").splitlines():
        fields = line.split()
        if len(fields) == 5 and fields[1] == address and fields[2] == "0.0.0.0:0":
            return int(fields[-1]), port, f"ws://{address}{path}"
    return None


def _launch(profile, proxy):
    args = [str(find_chrome()), f"--user-data-dir={profile}", "--remote-debugging-port=0",
            f"--remote-debugging-address={LOOPBACK}", "--no-first-run", "--no-default-browser-check",
            "--start-minimized", "--no-startup-window"]
    if proxy:
        if "@" in proxy or urlsplit(proxy).password:
            raise SessionError("专用 Chrome 不接受含凭据的代理地址。")
        args.insert(-1, f"--proxy-server={proxy}")
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = SW_SHOWMINNOACTIVE
    return subprocess.Popen(args, startupinfo=startup, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)


def _browser_url(profile, process, state):
    deadline = time.monotonic() + START_TIMEOUT
    while time.monotonic() < deadline and process.poll() is None:
        endpoint = _endpoint(profile)
        if endpoint and endpoint[0] == process.pid:
            pid, port, url = endpoint
            state.write_text(json.dumps({"pid": pid, "port": port}), encoding="utf-8")
            return url
        time.sleep(POLL_SECONDS)
    raise SessionError("未能启动专用 Chrome，请检查该会话窗口是否被其他进程占用。")


def _wait_for_exit(process):
    try:
        process.wait(timeout=EXIT_TIMEOUT)
    except subprocess.TimeoutExpired:
        # Popen 持有本次启动的进程句柄，不按状态文件里的 PID 结束进程。
        process.terminate()
        process.wait(timeout=EXIT_TIMEOUT)


@contextmanager
def command_session(profile, proxy):
    """命令内只使用一个最小化窗口，正常与异常退出均关闭专用 Chrome。"""
    state = profile.parent / f"{profile.name}.cdp.json"
    if _endpoint(profile):
        raise SessionError("该专用 Chrome 已被占用，请先关闭旧窗口。")
    state.unlink(missing_ok=True)
    process = _launch(profile, proxy)
    try:
        url = _browser_url(profile, process, state)
        with sync_playwright() as driver:
            browser = driver.chromium.connect_over_cdp(url, timeout=START_TIMEOUT * 1000)
            control = browser.new_browser_cdp_session()
            try:
                context = browser.contexts[0]
                with context.expect_page(timeout=START_TIMEOUT * 1000) as created:
                    control.send("Target.createTarget", {"url": "about:blank", "background": True,
                                                         "newWindow": True, "windowState": "minimized"})
                yield SimpleNamespace(context=context, command_page=created.value)
            finally:
                try:
                    control.send("Browser.close")
                except BrowserError:
                    # 用户可能已关闭窗口；下方仍核实进程退出。
                    pass
    finally:
        _wait_for_exit(process)
        state.unlink(missing_ok=True)
