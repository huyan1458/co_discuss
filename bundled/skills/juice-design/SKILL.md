---
name: juice-design
description: 房间里的高级设计师为新网站、新页面、新文档或幻灯片定视觉风格时使用：调用 Juice 生成设计稿 HTML 与配图并保存到项目。已定风格后的后续页面不调用。
---

# Juice 设计稿（juice-design）

## 前提

- 密钥只从执行进程的环境变量 `JUICE_API_KEY` 读取，不读取、不打印、不写进文件或房间。任务注明本机未配置 Juice，或变量为空时，不调用，按自己的判断完成并在回答里说明未使用 Juice。
- 每次生成约 1.5–4 分钟，按 Juice 账号计费（约 $0.18–1.07 一版）。

## 调用

把请求写成 UTF-8 JSON 放进任务草稿目录，再用本次任务里的 CLI 在同一回合等它跑完：

```
codiscuss launch design --file 请求.json
```

```json
{"prompt":"描述要设计的内容","out":"designs/首稿"}
```

- `out` 必须在当前可写项目里。每版写到 `目录/<gen_id>/index.html`，配图保存在同级 `assets/`，HTML 改用本地引用。结果 JSON 的 `designs` 返回设计编号、状态、HTML 路径和配图路径。
- **默认 1 版**，用户要多个方向时才填 `count`（2–4）。改稿填 `reference_ids`（最多 5 个上一版的 `gen_` 编号）。
- **防重复计费**：相同请求、相同 `out` 重跑会接回原任务。需要全新变体就换一个 `out`，超时或中断则原样重跑。
- `images` 最多 4 张，可用任务可读的本地文件或 HTTPS 地址。使用本地文件时支持 PNG/JPEG/WebP/GIF/AVIF，每张不超过 20 MB。

## 失败

如实报告脚本输出的错误码，不换路子偷偷重试：

- `INSUFFICIENT_FUNDS`（402）：余额不足，本次一个也没生成；写明 `details` 里的余额和单版估价，请用户充值。
- `UNAUTHORIZED`（401）：密钥无效，请用户在“网页设计”的“设置 Juice”里更换。
- `TOO_MANY_REQUESTS`（429）：账号同时进行的任务已满，稍后重跑同一命令。
- 生成失败（`GENERATION_FAILED`、`CONTENT_FILTERED` 等）：说明原因，调整描述后用新的 `--out` 再试一次。

## 交付前

设计稿里的版本号、更新日志、统计数字、链接和社交入口都是占位，交付前换成真实内容或删掉。用 `site stage --dir` 登记可预览的成品。
