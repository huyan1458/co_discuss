# 提交房间总结

用 `room dispatches --view messages|chains` 核对派活和 `intervention_reasons`，用 `message view` 核对用户原话。准备 UTF-8 JSON：

- `summary_message_id` 是发起总结的房主消息编号，不自动算作依据。
- `suggestions` 最多五项。每项带 `message_id`（主要依据）、`text`（拟生效正文，最多 300 字）与必填 `why`（修改原因和依据 #编号，1–200 字），可选 `situation`（适用场景，最多 30 字，不写结论）。其他依据用 `extra_sources: [{message_id}]`，限本房间。同一条消息不重复计数；只有一处依据时，必须引用用户本人原话。
- 调度经验用 `kind: "rule"`。房主原话由程序按编号取回，派活事实和推断在 `why` 中分开写，不把推断写成房主指令。修改带原经验 `id`，核对该编号的完整原文，把改后的整条规则写进 `text`，保留未涉及的分工、条件、例外和限制。目标不明时先澄清。删除另带 `remove: true`，正文 `text` 留空，原因放在 `why`。短期带 `expires_at`，用含时区的 ISO 8601 时间；改成长期传 `null`。
- 工作流用 `kind: "workflow"`、`workflow`（工作流编号，新增时用拟定编号）、`workflow_action: "add"|"edit"|"remove"`，`text` 写具体改动，理由写在 `why`。确认后再在工作流页处理。
- 房间策略用 `kind: "room_strategy"`，`room_id` 填本房间，`text` 是拟追加的文字。

提交用 `codiscuss launch experience-propose --file JSON`，API 主持人用 `propose_experience` 提交同样字段。没有建议也交 `suggestions: []`，让每日复盘知道这个房间已看过。旧入口需要链接时沿用返回的 `url`。建议提交成功只表示已送交房主，不能据此报告已生效。
