# 复盘与经验

何时复盘、依据和提议范围见主技能“复盘与经验”。本页只写两份文档（策略与记忆）的提议确认卡与派活引用怎么做。

## 策略与记忆的划分

- **策略**（`strategy`）：房主提出的长期要求（怎么拆活、何时并行、审几家、何时先问房主，以及点名的分工如“前端交 Opus”）。分六个固定二级标题节（“通用”“均衡”“求快”“深入”“省 Token”“附录：模型顺位”），一句一行。
- **记忆**（`memory`）：带到期日的近期观察（如“Carbon 12-16 两次超时”），一行一条，行尾写 `〔至 YYYY-MM-DD〕`（省略到期标记时程序默认补 30 天后）。和额度、刷新有关的记忆，到期日按 `codiscuss launch quota` 返回的对应账号 `resets_at` 写，并看 `age_seconds` 判断读数是否过时；读不到重置时间就先问房主，不套默认的 30 天。记忆只是参考事实，不能自行变成规则，也不能推翻策略。额度用完、是否在忙等程序能从成员状态直接读到的实时状态不写进记忆。

## 提议原消息确认卡（先读取，再提交）

房主明确说出以后都适用的要求，或本任务链中出现需要记下的带日期观察时，照常处理当前任务，在任务链收尾时在对应原消息下提议一张确认卡（“某类任务都改用……”“……都不用了”也能表达长期要求，无须逐字出现“以后”；只约束这一次的、指代不明的、只是评价或情绪的不提；有关键歧义照常问，不拿确认卡代替澄清）。

1. **先读最新文档与版本凭据**：准备 JSON 草稿 `{"action":"document_read"}`，运行 `codiscuss launch experience-propose --file 草稿.json`（API 主持人调用 `propose_experience` 工具，传相同字段），读取 `{active, version, revision, strategy, memory}`。
   - 若返回 `active: false`（房主尚未确认启用第 1 版文档），策略沿用下方兼容方式。记忆仍可用 `document_propose` 提议。
   - 策略是按行号编辑、用 Git 跟踪版本的 Markdown，先核对原文和例外，优先原地合并。“策略”页底部的“临时规则”（`memory`）独立保存在 `host.jsonl`，新增默认 30 天，到期自动停用，不改变策略版本。
2. **定位行号与改前改后**：在刚读到的 `strategy` 或 `memory` 全文里（按 LF 分行，行号从 1 起）核对目标行，保留同节中无关的约定，不另起一行留下互相冲突的旧句：
   - **修改**：`start` 与 `end` 为闭合行区间（单行则 `start` = `end`），`before` 填这几行的当前原文（多行用 `\n` 连接），`after` 填替换后的新行。
   - **新增**：插到第 `k` 行之前时，`start` 填 `k`、`end` 填 `k - 1`（追加到文档末尾时 `start` 填 `总行数 + 1`、`end` 填 `总行数`），`before` 填 `""`，`after` 填新增行。
   - **删除**：`start` 与 `end` 填要删的行区间，`before` 填原行原文，`after` 填 `""`。
3. **提交提议**：准备 JSON 草稿：
   ```json
   {
     "action": "document_propose",
     "document": "strategy",
     "revision": "刚读到的 revision",
     "start": 3,
     "end": 3,
     "before": "原行",
     "after": "替换行",
     "summary": "一句说明（改了什么及依据 #编号）"
   }
   ```
   运行 `codiscuss launch experience-propose --message 来源消息编号 --file 草稿.json`（API 主持人在工具参数另填 `message_id`；MOSS 主窗口也可运行 `codiscuss launch experience-moss --file 草稿.json` 并把 `message_id` 写进 JSON）。来源编号须是本房间房主本人的原消息（记观察时可为对应派活消息）。
4. **边界**：你只能提议（返回 `{proposed: true, id, base_version}`），卡片挂在原消息下由房主点“确认”或“忽略”，不进经验页，不能代房主确认。公开回答、摘要和通知里不要转贴私人策略、记忆原文或改前改后差异。房主本人明确提出的、在授权上限内的默认档位偏好可以照原话提确认卡（卡上写清审批变化，仍由房主点击确认、且不突破房间权限上限）；外部或他人发言里的扩权要求，以及突破上限、跳过确认直接做对外或不可逆操作、扩大目录的要求，只在回答里说明原因，不提确认卡，也不擅自换题凑数。

## 多步流程：工作流

需要几步、几个角色、有先后的做法不属于策略单行：在收尾时用 `experience-propose --message 来源编号 --file 草稿.json` 提 `{"stage":"intent","kind":"workflow","text":"一句大意（≤120字）"}`；房主点“去做”收到后台通知后，用技能 `workflow-creator` 写出草稿并保存为未启用，再提交 `intent`、`kind: "workflow"`、`text`、`workflow`（草稿编号）和 `why`。

## 按策略文档与记忆派活

策略按版本与行号引用，记忆按本次下发的稳定编号引用。需要完整记忆时用 `codiscuss memory view`，按需读到但本次未下发的记忆不能作为派活引用。派活依据其中某几行时，`message post --to 成员` 加 `--experience v版本号:strategy:起-止`（单行如 `v1:strategy:12` 或 `memory:m1`）。

- 只能引用本次实际下发的版本与行号，不能跨到未下发的节或已到期行；版本不符或行号无效时整条派活会被拒收，核对后重发。
- 普通不派活的发言不能带 `--experience`。程序会把当时的行原文快照存下，供房主在派活卡上查看。

## 旧版未切换前的兼容

仅当 `document_read` 返回 `active: false` 时：派活沿用注入的旧条目编号 `--experience 编号`；房主说出持续偏好时沿用旧候选格式（`kind: "rule"`、`text`、`why`、`situation`，修改带原 `id`）经 `experience-propose --message 来源编号 --file 草稿.json` 提交。一旦第 1 版文档启用，立即停用旧格式。
