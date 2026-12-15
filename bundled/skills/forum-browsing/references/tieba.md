# 百度贴吧

在本技能目录运行。普通查询用无头 Chrome，默认直连。交互登录才打开可见窗口。Windows 也可把下列 `uv run` 换成 `& "$HOME\.forum-browsing\venv\Scripts\python.exe"`。

```powershell
uv run scripts/tieba.py feed 图拉丁 迷你主机
uv run scripts/tieba.py search "迷你主机" --page 1
uv run scripts/tieba.py topic 1234567890 https://tieba.baidu.com/p/1234567891 --all
uv run scripts/tieba.py status
uv run scripts/tieba.py login
python scripts/check.py --site tieba --deep
```

- `feed` 切换到各吧的「最新」标签，返回当前渲染的普通帖，排除独立置顶区，顺序以页面为准。可尝试图拉丁、迷你主机、显卡、笔记本、装机、手机、耳机等吧。传吧名原文，不额外加「吧」。
- `search` 切换到「贴」标签，页码从 1 开始。网页采用滚动加载，每次从首屏翻至目标页，核对返回页码。能否继续见 `has_more`。摘要、作者、时间和回复数以页面提供的字段为准。搜索时间转换为本地时区，列表和楼层保留网页时间原文。缺少计数时 `posts_count` 为 null。
- `topic` 示例 ID 仅演示格式，换成搜索或列表里的实际 ID。默认读首屏，`--all` 最多滚动 30 次读取主楼层，按楼号去重。楼中楼不展开。已读量看 `read_count`，总数按回复数加主帖估算。遇登录遮罩、楼号不连续、未加载到底或计数不符时，`complete` 为 false。
- 全局参数 `--output 文件`、`--proxy 地址` 写在子命令前。仅输出精简 JSON，不导出网页原文或会话凭据。

## 登录与验证

2026-12-15 首次匿名访问图拉丁吧收到 HTTP 403 百度安全验证。冷却后匿名实测可读最新列表、站内搜索前两页及主帖和部分楼层。帖子 11135324772 显示 41 条回复，匿名只读到主帖、第 3 楼和第 4 楼，页面提示登录后查看全部评论。登录后能否读全尚未实测。为避免误派任务，贴吧纳入登录态预检。`status` 实际搜索「迷你主机」，以 `search_ok` 报告结果，`logged_in` 分别用 true、false、null 表示已登录、匿名、身份未知。普通预检通过只代表搜索可用，深查再验证首帖。

独立会话保存在 `~/.forum-browsing/tieba/chrome-profile`。所有命令共用站点锁，最多排队 180 秒，两次主动请求至少间隔 10 秒。不要复制日常浏览器 Cookie。

| 结果 | 处理 |
|---|---|
| `challenge` / `not_logged_in` | 停止本轮。本人运行上面的 `login`，在弹出的贴吧窗口完成验证，必要时点登录、扫码，等脚本确认登录后自动关窗，最长 10 分钟。再运行深查和原命令。 |
| `rate_limited` / `cooldown` | 验证或限流至少冷却 5 分钟，429 同时遵守 Retry-After。手动登录只能处理验证，不能跳过限流。 |
| `not_found` / `bad_input` | 核对链接或帖 ID，删除和访问权限不足可能无法区分。 |
| `session_error` | 检查 Chrome、网络与页面结构。未识别页面不能当作搜索零命中。 |
| `state_not_writable` | 在有权写入原状态目录的宿主执行，不切换目录规避冷却。 |
