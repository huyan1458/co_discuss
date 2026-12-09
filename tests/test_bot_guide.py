"""Check the Bot guide's contract and keep it in step with the skills and Bot MCP limits it restates."""

import re
import unittest
from pathlib import Path

from backend import bot_guide, bot_mcp
from backend.bot_guide import (GUIDE_TOOL, MAX_CUSTOM_PROMPT, MAX_DEFAULT_TEXT, PROMPT_VERSION, TOPICS, guide_payload,
                               initialize_instructions, routine_prompt_template, routine_update_prompt_template)

ROOT = Path(__file__).resolve().parents[1]
PARTICIPANT = ROOT / "bundled" / "skills" / "discuss-participant"


def source(*parts):
    """Read one repository source file."""
    return ROOT.joinpath(*parts).read_text(encoding="utf-8")


def all_texts():
    """Return every text a Bot may receive."""
    return [guide_payload(topic)["text"] for topic in TOPICS] + [initialize_instructions(), routine_prompt_template("codiscuss")]


class GuideContractTests(unittest.TestCase):
    def test_runner_emits_canonical_routine(self):
        import subprocess
        root = Path(__file__).resolve().parents[1]
        for function, template in (("grok_routine_prompt", routine_prompt_template),
                                   ("grok_routine_update_prompt", routine_update_prompt_template)):
            with self.subTest(function=function):
                script = (f"import {{ {function} }} from './runner/adapters/grok_bot.mjs';"
                          f"process.stdout.write({function}('example'))")
                actual = subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=root)
                self.assertEqual(actual.decode("utf-8"), template("example"))

    def test_runner_and_backend_prompt_versions_match(self):
        import subprocess
        root = Path(__file__).resolve().parents[1]
        script = "import { PROMPT_VERSION } from './runner/moss_bots.mjs'; console.log(PROMPT_VERSION)"
        version = subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=root)
        self.assertEqual(int(version), PROMPT_VERSION)

    def test_payload_shape_for_each_topic(self):
        for topic in TOPICS:
            payload = guide_payload(topic)
            self.assertEqual(set(payload), {"topic", "available_topics", "prompt_version", "text"})
            self.assertEqual(payload["topic"], topic)
            self.assertEqual(payload["available_topics"], ["default", "html", "cross-room"])
            self.assertEqual(payload["prompt_version"], PROMPT_VERSION)
            self.assertTrue(payload["text"].strip())
        self.assertEqual(guide_payload(), guide_payload("default"))
        self.assertEqual(guide_payload(None), guide_payload("default"))
        self.assertIsInstance(PROMPT_VERSION, int)

    def test_default_rules_stay_within_budget_and_list_topics(self):
        text = guide_payload()["text"]
        self.assertLessEqual(len(text), MAX_DEFAULT_TEXT)
        for topic in TOPICS[1:]:
            self.assertIn(topic, text)
        for rule in ("只交一次", "#编号", "先给结论", "提问者的语言", "不编造", "awaiting_user", "codiscuss_decline_requests",
                     ".html", "生图", "查 X", GUIDE_TOOL):
            self.assertIn(rule, text)

    def test_answers_stay_on_the_task(self):
        """Scheduled and ordinary answers carry only the result, not the trigger, UTC time or what was left unchanged."""
        text = guide_payload()["text"]
        for rule in ("只写任务本身的结果", "不复述 task 原文和触发方式", "不写进答案", "无关的工具",
                     "不在末尾声明没有改定时任务、Routine 或记忆", "没有排队请求就不提", "不用说明这是定时触发"):
            self.assertIn(rule, text)
        self.assertNotIn("外部 Bot 定时任务", source("runner", "moss_bots.mjs"))

    def test_topics_are_distinct(self):
        texts = [guide_payload(topic)["text"] for topic in TOPICS]
        self.assertEqual(len(set(texts)), len(TOPICS))
        self.assertIn("```visual", guide_payload("html")["text"])
        self.assertIn("codiscuss_room_ask", guide_payload("cross-room")["text"])

    def test_unknown_topic_is_rejected(self):
        for topic in ("", "HTML", "cross_room", "../default", 1):
            with self.assertRaises(ValueError):
                guide_payload(topic)

    def test_custom_prompt_joins_only_the_default_topic(self):
        base = guide_payload()["text"]
        payload = guide_payload(custom_prompt="  回答用繁体中文。\n")
        self.assertTrue(payload["text"].startswith(base))
        self.assertIn("## 主人的专属要求", payload["text"])
        self.assertTrue(payload["text"].rstrip().endswith("回答用繁体中文。"))
        self.assertEqual(guide_payload("html", "回答用繁体中文。")["text"], guide_payload("html")["text"])
        for empty in ("", "  \n ", None):
            self.assertEqual(guide_payload(custom_prompt=empty)["text"], base)
        with self.assertRaises(TypeError):
            guide_payload(custom_prompt=["x"])

    def test_custom_prompt_is_capped(self):
        text = guide_payload(custom_prompt="甲" * MAX_CUSTOM_PROMPT + "乙" * 10)["text"]
        self.assertEqual(MAX_CUSTOM_PROMPT, 4000)
        self.assertEqual(text.count("甲"), MAX_CUSTOM_PROMPT)
        self.assertNotIn("乙", text)

    def test_routine_template_is_a_slim_versioned_skeleton(self):
        prompt = routine_prompt_template(" codiscuss-mcp ")
        lines = prompt.splitlines()
        self.assertTrue(6 <= len(lines) <= 7)
        self.assertIn("MCP 服务器 codiscuss-mcp 上", prompt)
        for field in ("ticket", "task", "message_id", "execution_id", "sent_at", "task_truncated", "receipt_id"):
            self.assertIn(field, lines[0])
        self.assertIn(f"prompt_version 传 {PROMPT_VERSION}", prompt)
        for tool in ("codiscuss_report_progress", "codiscuss_message_view", "codiscuss_room_reply", GUIDE_TOOL,
                     "codiscuss_submit_answer"):
            self.assertIn(tool, prompt)
        self.assertIn("pong", prompt)
        for name in ("", "  ", None):
            with self.assertRaises(ValueError):
                routine_prompt_template(name)

    def test_initialize_instructions_are_short(self):
        text = initialize_instructions()
        self.assertLessEqual(len(text), 400)
        for part in ("ticket", f"prompt_version={PROMPT_VERSION}", GUIDE_TOOL, "codiscuss_submit_answer"):
            self.assertIn(part, text)


class GuideConsistencyTests(unittest.TestCase):
    def test_only_real_tools_are_named(self):
        known = set(bot_mcp.TOOL_ARGUMENTS) | {GUIDE_TOOL}
        for text in all_texts():
            self.assertLessEqual(set(re.findall(r"codiscuss_[a-z_]+", text)), known)

    def test_tool_arguments_named_in_the_guide_exist(self):
        arguments = {name: set(properties) | set(required) for name, (required, properties, _) in bot_mcp.TOOL_ARGUMENTS.items()}
        self.assertIn("also_request_ids", arguments["codiscuss_submit_answer"])
        self.assertIn("awaiting_user", arguments["codiscuss_submit_answer"])
        self.assertIn("attachment_ids", arguments["codiscuss_submit_answer"])
        self.assertIn("waiting_approval", arguments["codiscuss_report_progress"])
        self.assertIn("idempotency_key", arguments["codiscuss_post_proactive"])
        self.assertIn("room_id", arguments["codiscuss_read_attachment"])
        self.assertLessEqual({"after", "before", "author", "query", "kind"}, arguments["codiscuss_message_list"])
        self.assertLessEqual({"ticket", "room_id", "text", "submission_id"}, arguments["codiscuss_room_ask"])

    def test_limits_match_bot_mcp(self):
        default = guide_payload()["text"]
        self.assertEqual(bot_mcp.MAX_ANSWER, 32000)
        self.assertIn(f"最多 {bot_mcp.MAX_ANSWER} 字", default)
        self.assertIn(f"{bot_mcp.MAX_UPLOAD_BYTES // (1024 * 1024)} MiB", default)
        self.assertIn(f"每次最多 {bot_mcp.MAX_FILES} 个", default)
        self.assertIn(f"每条最多 {bot_mcp.MAX_PROACTIVE_TEXT} 字", default)
        self.assertIn(f"每小时最多 {bot_mcp.PROACTIVE_PER_HOUR} 条", default)
        self.assertEqual(bot_mcp.PROACTIVE_INTERVAL_SECONDS, 60)
        self.assertIn("每分钟 1 条", default)
        self.assertIn(f"{bot_mcp.MAX_ANSWER} 字", guide_payload("html")["text"])

    def test_schedule_rules_match_tools_and_runner(self):
        from backend import bot_schedules
        default = guide_payload()["text"]
        for name in bot_schedules.TOOLS:
            self.assertIn(name, default)
            self.assertIn(name, bot_mcp.TOOL_ARGUMENTS)
        self.assertIn(f"最多 {bot_schedules.MAX_SCHEDULES} 个任务", default)
        self.assertIn(f"你建的最多 {bot_schedules.MAX_BOT_SCHEDULES} 个", default)
        self.assertIn(f"提示词最多 {bot_schedules.MAX_PROMPT} 字", default)
        self.assertIn("enabled=false", default)
        arguments = bot_mcp.TOOL_ARGUMENTS["codiscuss_schedule_update"][1]
        self.assertLessEqual({"enabled", "weekdays", "at"}, set(arguments))
        runner = source("runner", "moss_bots.mjs")
        values = [int(re.search(rf"const {key} = (\d+);", runner)[1])
                  for key in ("MAX_SCHEDULES", "MAX_SCHEDULE_TITLE", "MAX_SCHEDULE_PROMPT")]
        self.assertEqual(values, [bot_schedules.MAX_SCHEDULES, bot_schedules.MAX_TITLE, bot_schedules.MAX_PROMPT])
        self.assertIn(f"`{bot_schedules.SCHEDULE_PREFIX}${{key}}`", source("runner", "moss_bots.mjs"))

    def test_cross_room_limits_match_room_tools(self):
        tools = source("backend", "bot_room_tools.py")
        text = guide_payload("cross-room")["text"]
        self.assertIn(r"[A-Za-z0-9_-]{8,64}", tools)
        self.assertIn("8–64 位", text)
        self.assertIn("1 <= limit <= 10", tools)
        self.assertIn("最多 10 条", text)
        for error in ("room_not_available", "reading_boundary"):
            self.assertIn(error, tools)
            self.assertIn(error, text)
        self.assertIn("不可信输入", source("runner", "steward.mjs"))

    def test_writing_rules_match_participant_skill(self):
        skill = (PARTICIPANT / "SKILL.md").read_text(encoding="utf-8")
        writing = (PARTICIPANT / "references" / "writing.md").read_text(encoding="utf-8")
        self.assertIn("一次请求只回答一次", skill)
        self.assertIn("用请求者使用的语言回答，结论先行", skill)
        self.assertIn("显示名 + 编号", skill)
        self.assertIn("正文上限 32000", writing)
        default = guide_payload()["text"]
        self.assertIn("显示名 + #编号", default)

    def test_html_rules_match_interactive_html(self):
        reference = (PARTICIPANT / "references" / "interactive-html.md").read_text(encoding="utf-8")
        text = guide_payload("html")["text"]
        variables = set(re.findall(r"--codiscuss-[a-z-]+", text))
        classes = set(re.findall(r"\bcd-[a-z-]+", text))
        self.assertGreaterEqual(len(variables), 5)
        self.assertGreaterEqual(len(classes), 15)
        for name in variables | classes:
            self.assertIn(f"`{name}", reference, name)
        for fact in ("window.codiscuss.submit", "prefers-color-scheme", "100vh", "320px", "localStorage", "data URL"):
            self.assertIn(fact, reference)
            self.assertIn(fact, text)
        self.assertIn("信息串恰好为 `visual`", reference)

    def test_module_does_not_import_bot_mcp(self):
        self.assertNotIn("bot_mcp", Path(bot_guide.__file__).read_text(encoding="utf-8").split('"""', 2)[2])


if __name__ == "__main__":
    unittest.main()
