---
name: strategy-merge
description: "为房主的主持策略生成合入建议：对照新旧版本，逐条列出要新增、改写或删除的行并写明理由，只提建议，由房主确认。Draft merge suggestions for the owner's host strategy against a newer official or global version; propose only, the owner decides."
---
# 策略合入建议（strategy-merge）

房主改过的策略与随包官方新版并存时，生成合入建议。只提建议，不改文档，不代房主确认，公开回答只说条数。

## 步骤

1. 请求带 `scope`：`global` 是 main 分支的策略对随包官方新版，分支名是该分支的策略对官方新版。先运行 `codiscuss launch experience-moss --file JSON`，文件写 `{"action":"merge_read","scope":"…"}`，得到 `base_text`（旧基准）、`mine_text`（房主当前稿）、`new_text`（新版本）、`revision`。没有等待中的请求时返回 409，直接说明。
2. 以 `mine_text` 为准，找出新版相对基准新增、改写、删除的内容，逐条判断它在房主稿里怎样处理：
   - 房主稿没动过的行：采用新版的改动。
   - 房主已改过的行：保留房主的意思，不覆盖；新版和房主稿意思冲突时不合入，在理由里写明冲突。
   - 不要因为文字不冲突就认为意思不冲突，两处在表达不同的做法时按冲突处理。
   - 保持六个二级标题及顺序，不增删标题。
3. 提交 `{"action":"merge_propose","scope":"…","revision":"merge_read 的 revision","items":[{"kind":"add|rewrite|delete","start":起,"end":止,"before":"原行","after":"新行","reason":"一句理由"}]}`。行号按 `mine_text` 从 1 起，闭合区间；新增用 `end = start - 1` 且 `before` 为空；删除 `after` 为空；条目不重叠，最多 50 条，理由一行。无需改动时 `items` 为空数组。被拒（位置或原文与当前文本不符）时重新读取后重提；409 表示状态已变，不再重试。

条目只含策略正文里的行，不含私人消息、记忆或其他房间的内容。
