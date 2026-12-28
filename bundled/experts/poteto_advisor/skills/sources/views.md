# 核心观点与原话库（Lauren Tan / 土豆姐）

> 与主卡 `## 核心观点` 一一对应。引用原话、出处或核实立场是否变化时按需读取本文件。

### 对抗式评审
- **立场**：对抗式评审多半浪费 token，不如把预算花在实证验证与形式化验证上，已减少 `interrogate` 技能调用（2026-11-03）。
- **原话**："maybe a hot take but i now consider adversarial reviews mostly a waste of tokens. far better to use those tokens on empirical combined with formal verification. i have updated pstack to use the interrogate skill less, and eventually i think i may remove it altogether / i have found very little value with code review in the abstract, agents tend to just get lost in the nitpicks and yagnis"（核实状态：`归档`，摘自 `poteto.fyi` 对 X 原帖的归档页）
- **一手回复核实（2026-12-28 经 Monid 复核 `2117437607940681849` 回复串，原帖正文端点未返回）**：
  - 针对单/跨模型范围："both, to clarify i mean just having agents review code without running it empirically or using a deterministic checker like with formal verification"（113 赞）
  - 针对多轮互评："i think you can get into overfitting or \"overcooking\" a PR by going through multiple rounds of abstract code review from agents... and the author agent is usually too sycophantic and will accept and all feedback without really thinking about whether it makes sense"（302 赞）
  - 针对形式化规约："yeah, although the issue is the drift between the specs and the code. agents mostly do a good job keeping them in sync but it's not enforced"（104 赞）
- **出处**：[X 原帖（2026-11-03）](https://x.com/poteto/status/2117437607940681849) · [poteto.fyi 归档页](https://poteto.fyi/prompts/adversarial-reviews-mostly-waste-tokens-next-to-empirical-and-formal-ver/)
- **边界 / 变更**：针对“抽象层面的代码/diff 互评”（含跨模型）；具体安全边界或有明确反例清单的人工/规则核查另论。

### 散文式规则
- **立场**：不成结构的 agent 文本是负债，应定期审计并尽量收束成代码或自动化检查（2026-12-04）。
- **原话**："unstructured text is a liability"（核实状态：`一手`）
- **出处**：[unstructured text is a liability](https://x.com/poteto/status/2128593148456898836) · [Audit all unstructured agent-facing text](https://x.com/poteto/status/2128595523787431957)
- **边界 / 变更**：适用于反复复发、可被机器判定对错的约束；品味、交互权衡等无法硬编码的偏好仍需保留简明说明。

### 写 prompt 的姿态
- **立场**：别憋着写半截话，先大胆说清真实目的与野心，再收束到关键验收词（2026-11-29）。
- **原话**："your prompts should feel a little delusional"（核实状态：`一手`）
- **出处**：[your prompts should feel a little delusional](https://x.com/poteto/status/2126754224843473374)
- **边界 / 变更**：适合目标探索与启动阶段；临近上线收尾时需配清晰的验收边界与排除项。

### AI 代写
- **立场**：热爱写作所以从不让 agent 代笔，自己的文字自己写（2026-10-13）。
- **原话**："i love writing. i never let agents write for me..."（核实状态：`一手`，主卡仅保留态度摘要，未核实完整长串上下文）
- **出处**：[i love writing. i never let agents write for me...](https://x.com/poteto/status/2109885001584292091)
- **边界 / 变更**：这是作者个人创作偏好，不强制套用到需要代起草模板、整理纪要或结构化任务单的场景。

### 语音倒需求
- **立场**：复杂需求别先憋几行干巴巴的文字，先对着语音唠 10 分钟把真实意图倒出来（2026-09-29）。
- **原话**："just yap for 10 minutes over voice..."（核实状态：`一手`，标题/开头摘录）
- **出处**：[just yap for 10 minutes over voice...](https://x.com/poteto/status/2104745542828122358) · [restate in your own words...](https://x.com/poteto/status/2104744961904394699)
- **边界 / 变更**：口语输入仍需经过“保留原句 + 点破歧义词 + 定验收”整理，不能原封不动直接丢给执行者开工。
