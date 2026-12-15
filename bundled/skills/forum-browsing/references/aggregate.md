# 聚合搜索接口

`scripts/aggregate.py` 使用 Python 3.10+ 标准库。首个接口是 Monid，使用前按 [配置说明](setup.md#聚合搜索接口) 提供密钥。

```sh
python scripts/aggregate.py status
python scripts/aggregate.py search reddit 'deno' --within week
python scripts/aggregate.py topic reddit 1xvtz0z --all
python scripts/aggregate.py topic youtube jNQXAC9IVRw --transcript
python scripts/aggregate.py feed reddit r/programming
python scripts/aggregate.py --provider monid --output result.json feed instagram natgeo
```

- `--provider` 省略时按登记顺序选择第一个已配置、且支持该平台和命令的接口。`status` 默认列出所有接口，可用 `--provider` 只看一个。
- `--proxy` 覆盖公共代理配置。`--output` 将 UTF-8 JSON 写到文件。`search` 和 `topic` 返回 `topics`，其中详情用 `posts` 列出楼层。`feed` 以输入目标为键返回 `feeds`。
- `--all` 将评论量提高到端点允许的上限，仅取首页。`complete` 为真才表示可确认读齐楼层。X 和 Instagram 的详情仅包含评论，楼层从第一条可见评论开始。
- 错误以 `ok: false`、`error_type` 和 `message` 返回，普通命令退出码为 2。`status` 的接口错误列在相应接口条目中，单个接口失败后仍会汇报其他接口。

## Monid 平台限制

| 平台 | search | topic | feed |
| --- | --- | --- | --- |
| Reddit | 全站。默认过去一个月，支持 `day/week/month/year/all`。最多 10 条 | 正文和首批评论，默认 20 条，`--all` 最多 25 条。按 `parentId` 和 `depth` 恢复父楼，父楼缺失时留空。正文和单条评论可能在 1000 字符处截断 | 版块名、`r/版块` 或版块 URL，按 `new` 排序，最多 25 条 |
| YouTube | 最多 10 条，时间窗只接受省略或 `all` | 简介和最多 20 条顶层评论。`--transcript` 另查字幕，按约 20 秒合并并加 `[mm:ss]` 时间戳 | 频道句柄、URL 或 ID，最多 10 条 |
| TikTok | 最多 20 条，支持 `day/week/month/all` | 视频文案和最多 20 条顶层评论 | 用户名或主页 URL，最多 10 条 |
| X | Google 的公开索引，最多 10 条。`--within` 以 UTC 日期生成 `after:YYYY-MM-DD`，`all` 不加条件。索引可漏掉近期帖子，`since:` 和 `from:` 无过滤作用 | 默认 20 条直接回复，`--all` 最多 50 条 | — |
| Instagram | — | 传帖子或 Reel URL 或 shortcode，默认 20 条顶层评论，`--all` 最多 50 条 | 用户名或主页 URL，取最新 12 条，可能异步 |

Reddit 要搜索最新内容或全站时用聚合接口，要读超过 25 条评论时用 [Arctic Shift 归档](reddit.md)。X 和 YouTube 的站点脚本失败时可切到聚合接口。TikTok 和 Instagram 使用聚合接口。LinkedIn 未接入。

适配器仅向 Monid 的 `/v1/run` 提交登记的 Sft `/free/` 端点。Reddit、X、YouTube、TikTok、Instagram、LinkedIn 共享每小时 50 次、每天 200 次额度，Sft 的所有端点合计每天 300 次，按 UTC 0 点重置。一次 `topic` 可能调用详情、评论和字幕三个端点。返回 `output: null` 且 `providerResponse.httpStatus: 404` 时按空结果处理，服务端不计入免费额度。额度耗尽返回 `quota`。状态显示钱包余额和 Monid 账户的 UTC 当日用量。 [Monid 运行 API](https://docs.monid.ai/api/run.html)

## 接入其他接口

在 `scripts/` 添加模块，并在 `aggregate.py` 的 `PROVIDERS` 中加一条「接口名 → 模块名」登记。模块导出以下约定。

- `PLATFORMS` 将小写平台名映射为支持的命令序列。`configured()` 返回凭据是否已配置，选择接口时只检查本地。
- `search(proxy, args)` 读取 `args.platform/query/within`，返回查询、分页状态和 `topics`。`topic(proxy, args)` 读取 `args.platform/targets/all/transcript`，返回带 `posts` 的 `topics`。`feed(proxy, args)` 读取 `args.platform/feeds`，返回 `feeds`。
- `status(proxy)` 返回 `balance` 和 `usage_today`。入口统一提供 `configured` 和 `platforms`。
- `ProviderError(error_type, message)` 的类别为 `bad_input`、`auth`、`quota` 或 `unavailable`。模块负责把服务端结果映射到论坛结构，入口统一用 `common.emit` 输出。

## 实测（2026-12-10）

Windows，单条命令耗时从进程启动到输出。详情条数包含读取到的正文楼层。

| 命令 | 结果 | 秒 |
| --- | --- | ---: |
| `status` | 配置正常，余额 USD 1.00，当日费用 USD 0 | 6.38 |
| `search reddit deno --within month` | 5 条 | 12.83 |
| `topic reddit 1xvtz0z --all` | 4 楼，核对嵌套回复指向第 2 楼 | 14.01 |
| `feed reddit r/programming` | 24 条 | 11.96 |
| `search youtube "space telescope"` | 10 条 | 12.93 |
| `topic youtube jNQXAC9IVRw --transcript` | 21 楼，1 段英语字幕，起始 `[00:01]` | 44.46 |
| `feed youtube @mkbhd` | 10 条 | 16.55 |
| `search x artemis --within year` | 10 条 | 20.38 |
| `topic x 2128914658643869793 --all` | 8 条直接回复 | 6.60 |
| `search tiktok telescope --within month` | 20 条 | 9.05 |
| `topic tiktok 7665075736742530317` | 20 楼 | 14.43 |
| `feed tiktok nasa` | 10 条 | 8.59 |
| `topic instagram https://www.instagram.com/reel/DgvvCxtgjhs/ --all` | 50 条评论 | 27.06 |
| `feed instagram natgeo` | 12 条 | 25.21 |
| `topic reddit zzzzzzzzzz` | HTTP 404 携带下游空结果，输出 0 条，退出码 0 | 5.00 |
| 无密钥运行 `search reddit deno` | `auth`，退出码 2 | 0.09 |
| `topic youtube invalid` | `bad_input`，退出码 2 | 0.08 |

本轮向 `/v1/run` 发出 25 次免费请求，含响应探查与复测。结束时复查余额仍为 USD 1.00，当日费用为 USD 0。异步轮询及额度错误用本地模拟验证。未实测真实 HTTP 202 或账户额度耗尽。

