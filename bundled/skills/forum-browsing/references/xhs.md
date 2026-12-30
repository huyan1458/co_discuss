# 小红书

小红书单篇 `topic`（未加 `--all` 时）会先尝试免登录 H5 快读（解析公开分享页 `window.__INITIAL_STATE__`，约 1 秒返回，无需启动本机服务），失败、视频笔记或加 `--all` 时自动回退本机的 `xiaohongshu-mcp` 服务（安装见 `setup.md`）。服务只监听 127.0.0.1:18060，没运行时脚本会自动启动。

## 和论坛的不同

命令和输出结构与 `linuxdo.py` 相同，但有三点不同，用法也跟着变：

- **只有一页**：每次搜索约 20 条，没有翻页，`has_more` 固定为 `null`。想覆盖更多，就换关键词或换排序方式。
- **评论默认只取一部分，带详细覆盖率**：默认取页面首屏可见的一级评论和已展开的回复。输出另带 `coverage`（`read`、`total`、`threads`、`rootTotal`、`replies`、`partialThreads`、`partial`）与 `source`（`h5_public` 或 `mcp`）；只有 `total` 已知、`read == total` 且 `partial` 为假时，`complete` 才为真。博主本人回复按账号 ID（不按昵称）标 `is_author: true`。`--all` 走 `xiaohongshu-mcp` 最多加载 100 条一级评论并展开回复，一篇上千条评论的笔记大约要 1–2 分钟，而且仍然读不全，以 `complete` 为准。
- **内容主要在图片里，默认下载且必须看图**：很多笔记的正文很短，要点写在图片上。`topic` **默认**会在含图的楼层返回 `images`（张数）和 `image_urls`（HTTPS 图片直链，按 `originUrl` / `infoList[H5_DTL]` / `url` / `urlDefault` / `urlPre` 依次提取；链接带时间签名，过期后重新 `topic`），并自动把笔记正文图片下载到 `~/.forum-browsing/xhs/images/<笔记ID>/`（可用 `--save-images <目录>` 改存他处），在 1 楼返回 `image_files`（单张失败记在 `image_errors`）。**阅读笔记后必须逐张打开查看 `image_files` 里的图片再下结论**，不能只读文字就交付；只有当前环境确实不支持看图，或某张图片出现在 `image_errors` 中时，才如实说明无法查看的张数与原因。评论里的附图目前返回 `image_urls`，不影响判断时可不下载，涉及结论时须下载查看。只有明确不需要看图（如只核对元数据）时才加 `--no-images`。
- **视频笔记直接给字幕和视频**：`type` 为视频时，结果另带 `duration`、`video_url`（带音轨的 MP4）、`transcript`（约 20 秒一段、以 `[mm:ss]` 开头）和 `transcript_source`（取的是哪一份平台字幕，或「无字幕」「下载失败」）。讲了什么先看字幕；用户要深读视频、或结论依赖画面（演示效果、界面、图表）时，下载 `video_url` 按字幕时间点截帧查看，引用画面时写明时间点。地址带签名，过一段时间失效，失效后重新 `topic` 取新地址。没截帧就注明「画面未看」。

## 调用

```sh
# xhs.py 仅用 Python 标准库，未装 uv 时也可直接用 python / python3 运行
python scripts/xhs.py <命令>   # 路径相对于本 Skill 目录
```

| 命令 | 说明 |
|---|---|
| `search '<词>' [--sort 综合\|最新\|最多点赞\|最多评论\|最多收藏] [--time 不限\|一天内\|一周内\|半年内] [--type 不限\|视频\|图文]` | 关键词搜索，每条结果带 `url`、`author_ref`、点赞数（`reactions`）、收藏数（`collects`）、评论数 |
| `topic <url>... [--all] [--save-images <目录>] [--no-images]` | 读一篇或多篇笔记的正文、图片和评论，视频笔记另带字幕和视频地址。`url` 用 search 或 feed 输出的链接，也可以用用户分享的链接；默认把正文图片下载到 `~/.forum-browsing/xhs/images/<笔记ID>/` 并返回 `image_files`（可用 `--save-images <目录>` 改存他处，限 `xhscdn.com` / `xiaohongshu.com`，单张上限 20 MiB；仅明确无需看图时加 `--no-images`）；回复的 `reply_to` 指向它回复的那条评论 |
| `status` | 核实服务端的登录状态 |
| `feed home` | 首页推荐 |
| `feed user:<用户ID>:<令牌>` | 作者主页：简介、粉丝数和获赞数、笔记列表。参数直接复制结果里的 `author_ref` |

笔记 ID 必须和 `xsec_token` 一起才能访问，所以不能只给 ID，要用输出里的 `url`。

## 入口怎么选

- **查**：用 `search`，默认按综合排序。问「最近」时加 `--sort 最新 --time 一周内`；想看大家最关心的，用 `--sort 最多评论`。先看标题和数据判断，再读 1–2 篇笔记。
- **逛**：搜索后读评论多的笔记（默认读取，或 `--all`）。线索主要来自三处：
  - 评论里提到的新名词，拿去再搜一次；
  - 作者主页的其他笔记（`feed <author_ref>`）；
  - 换一种排序方式再搜一次。
- 小红书偏经验分享和情绪表达。数据和做法要找多篇笔记相互印证，单篇只算个例。

## 失败分类

| 现象 | 结论 | 下一步 |
|---|---|---|
| 「要求安全验证，已暂停 30 分钟」 | 触发风控，脚本已记下冷却时间，所有任务都会遵守 | 停止使用；请用户在小红书官方页面完成验证 |
| 「风控冷却中」 | 之前触发过风控，还在冷却期 | 不要绕过冷却；需要时请用户先完成验证 |
| 「未登录或登录失效」 | 扫码登录的 Cookie 失效 | 请用户运行登录工具扫码，命令见提示；同一账号的网页端只能登录一处 |
| 「连接小红书服务失败」或「服务启动超时」 | 本机服务没就绪 | 查看 `~/.xiaohongshu-mcp/server.log` |
| 搜索约 60 秒后报 `context deadline exceeded` | 服务版本过旧：v2.5.5 遇到这种情况会一直等到超时 | 升级服务到 v2.7.3 及以上 |

## 使用约束

- 本机实测的 `xiaohongshu-mcp v2.8.1` 中，`get_feed_detail` 不支持 `include_images` 参数，但会直接在 `note.imageList` 中返回 `width`、`height`、`urlDefault`、`urlPre`（2026-12-30）。
- 只用读取类工具，不点赞、不收藏、不评论、不发布。
- 每两次请求至少间隔 20 秒，由脚本自动等待。一个任务内的搜索次数要比论坛少，因为每多搜一次，风控的风险就高一分。
