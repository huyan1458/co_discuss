# 追更记录（Lauren Tan / 土豆姐）

> 本文件仅用于 `$expert-distill` 追踪原作者更新与增量维护，不放 `SKILL.md`，不进入顾问日常技能索引。

## 1. 覆盖快照
- **官方主渠道**：[X 主账号](https://x.com/poteto) · [pstack 开源技能库（MIT）](https://github.com/cursor/plugins/tree/main/pstack)
- **最后更新日期**：2026-12-28
- **当前水位**：已收录截至 `2026-12-08` 的核心 X 回复/原帖、`2026-11-03` 对抗式评审归档原帖及回复核实，以及 `pstack` 的 6 份技能原文。
- **下次增量更新建议**：在 X 检索 `from:poteto since:2026-12-07` 并检查 `cursor/plugins/pstack` 新增/变更的 `SKILL.md`。

## 2. 已处理清单
| 日期 | 标题与链接 | 核实深度 | 产出去向 |
| --- | --- | --- | --- |
| 2026-12-08 | [software factory weasel word](https://x.com/poteto/status/2130046873268334977) | 回复串一手（原帖正文未直接返回） | 备查（含 TLA+/Lean/statecharts 与 deterministic checks 回复） |
| 2026-12-04 | [unstructured text is a liability](https://x.com/poteto/status/2128593148456898836) + [Audit all unstructured agent-facing text](https://x.com/poteto/status/2128595523787431957) | 一手（2026-12-28 补核回复串，含社区误删提醒） | `## 核心观点`、`views.md`、`agent-harness-audit` |
| 2026-11-29 | [your prompts should feel a little delusional](https://x.com/poteto/status/2126754224843473374) | 一手 | `## 核心观点`、`views.md`、`prompt-sharpening` |
| 2026-11-19 | [Automate Anything with Grok Bot 引流帖](https://x.com/poteto/status/2123159537016533493) | 标题/开头 | 备查（Article 全文未核） |
| 2026-11-15 | [my AIE talk is up!](https://x.com/poteto/status/2121673563489140863) | 标题/开头 | 备查 |
| 2026-11-03 | [对抗式评审浪费 token](https://x.com/poteto/status/2117437607940681849)（[poteto.fyi 归档](https://poteto.fyi/prompts/adversarial-reviews-mostly-waste-tokens-next-to-empirical-and-formal-ver/)） | 归档原文 + 回复串一手（2026-12-28 Monid 复核） | `## 核心观点`、`views.md`、`agent-harness-audit` |
| 2026-10-11 | [codebases have always contained slop](https://x.com/poteto/status/2109110547824378140) | 回复串一手（`tldr all code is slop`） | 备查 |
| 2026-10-17 | [how do you trust your agents' work more?](https://x.com/poteto/status/2111133080526495985) | 一手 | 备查 |
| 2026-10-13 | [i love writing. i never let agents write for me...](https://x.com/poteto/status/2109885001584292091) | 一手（开头摘录） | `## 核心观点`、`views.md` |
| 2026-09-29 | [restate in your own words...](https://x.com/poteto/status/2104744961904394699) + [just yap for 10 minutes over voice...](https://x.com/poteto/status/2104745542828122358) | 一手（开头摘录） | `## 核心观点`、`views.md`、`prompt-sharpening` |
| 2026-09-21 | [here's how i shipped 2,500 PRs last month to production](https://x.com/poteto/status/2102050467505430555) | 一手（未看画面） | 备查 |
| 2026-09-01 | [The Complete Guide to pstack Pt. 1](https://x.com/poteto/status/2094457600259842065)（追评含 [Pt. 2](https://x.com/poteto/status/2097732320606507506)） | 标题/开头 | 备查 |
| — | `pstack` 原版技能：`sharpen`、`reframe`、`in-your-own-words` | 归档原文 | `skills/prompt-sharpening/references/pstack-sharpen-reframe.md` |
| — | `pstack` 原版技能：`correct`、`no-prose`、`interrogate` | 归档原文 | `skills/agent-harness-audit/references/pstack-correct-no-prose.md` |

## 3. 待补与盲区
- X Article [Automate Anything with Grok Bot](https://x.com/i/article/2122921713864171520) 与 [The Complete Guide to pstack Pt. 1](https://x.com/i/article/2094151284949688320) 仅读标题与预览，未验证全文。
- `2026-11-03` 对抗式评审帖来自 `poteto.fyi` 归档，未直接抓取 X 实时页面及后续回复串。
- 2,500 PR 演讲视频（`2102050467505430555`）未看画面。
- `pstack` 仓库中其余技能（如 `architect`、`arena`、`blast-radius`、`recall`、`statechart` 等）尚未纳入，后续按需增量补齐。

## 4. 变更日志
- `2026-12-29`：按“落在实际使用场景、不堆概念名词”重整 `prompt-sharpening/SKILL.md`（第一屏直接给可复制提示词，最多 1 行歧义提醒，依据放末尾；移除邻近学科类比与术语标题），保留 `agent-harness-audit` 不新增额外 Skill。
- `2026-12-28`（补）：基于 56 分钟访谈（[huxlab #2132497692970598434](https://x.com/huxlab/status/2132497692970598434) / `en.vtt` 与抽帧 `08_benny_cloud.jpg`、`14_five_layers.jpg` 核对），在 `agent-harness-audit` 步骤 1 补入一行「功能地图」（用户视角入口、快捷键、`data-*`、异步态等待条件）。
- `2026-12-28`：经聚合接口（Monid）复核 `@poteto` X 回复串（`2117437607940681849`、`2128593148456898836`、`2128595523787431957`、`2130046873268334977`、`2109110547824378140`），据此降权 `agent-harness-audit` 第 4 步 `interrogate`，补入先修循环再自动化、今日 Top 1 收口与 `no-prose` 先出报告防误删提示；同步 `bundled/experts/poteto_advisor/skills/`。
- `2026-12-24`：按统一 `skills/sources/` 三件套标准重构本文件；新增 `views.md` 与主卡 `## 核心观点`（5 条，与 `soul` 分工去重），补入 `2026-11-03`「对抗式评审浪费 token」原帖归档。
- `2026-12-07`：首次完成 X 原帖与 `pstack` 6 份技能原文采集入库。
