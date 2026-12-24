import json
import os
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from backend.local_queries import LocalQueries, reusable_read

ROOT = Path(__file__).resolve().parents[1]


class LocalQueryTests(unittest.TestCase):
    def setUp(self):
        directory = ROOT / ".test-tmp"
        directory.mkdir(exist_ok=True)
        folder = tempfile.TemporaryDirectory(dir=directory)
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        env = patch.dict(os.environ, DISCUSS_SERVICE_HOME=str(self.home), CODISCUSS_LANG="zh-CN")
        env.start()
        self.addCleanup(env.stop)
        self.helper = LocalQueries(ROOT / "runner" / "local_queries.mjs")
        self.addCleanup(self.helper.close)

    def test_only_repeatable_reads(self):
        for command, payload in (("settings", None), ("storage", None), ("agent-software", {}),
                                 ("workflows", {"action": "list"}), ("room-daemons", {"action": "list"})):
            self.assertTrue(reusable_read(command, payload))
        for command, payload in (("settings", {}), ("agent-software", {"refresh": True}),
                                 ("workflows", {"action": "move"}), ("room-daemons", {"action": "stop"}),
                                 ("storage-clean", {}), ("start", {})):
            self.assertFalse(reusable_read(command, payload))

    def test_real_worker_reuse_errors_restart_and_close(self):
        def read(command):
            return self.helper.run([command], None if command == "settings" else '{"action":"list"}', 30)
        self.assertIn("participants", json.loads(read("settings").stdout))
        child = self.helper.process
        commands = ["settings", "workflows", "storage"] * 3
        with ThreadPoolExecutor(max_workers=6) as pool:
            for command, result in zip(commands, pool.map(read, commands)):
                self.assertEqual(result.returncode, 0)
                self.assertIn({"settings": "participants", "workflows": "workflows", "storage": "total_bytes"}[command],
                              json.loads(result.stdout).keys())
        self.assertIs(self.helper.process, child)
        failed = self.helper.run(["workflows"], '{"action":"list","scope":"invalid"}', 30)
        self.assertTrue(failed.returncode)
        self.assertIn("作用域", failed.stderr)
        child.kill()
        child.wait(timeout=5)
        self.assertEqual(read("settings").returncode, 0)
        replacement = self.helper.process
        self.assertIsNot(child, replacement)
        with patch.dict(os.environ, DISCUSS_ACCESS_FILE=str(self.home / "member.json")):
            denied = read("settings")
            self.assertEqual(json.loads(denied.stderr)["http_status"], 403)
        self.assertIsNotNone(replacement.poll())
        replacement = self.helper.process
        self.helper.close()
        self.assertIsNotNone(replacement.poll())

    def test_timeout_discards_stalled_generation(self):
        script = self.home / "stall.mjs"
        script.write_text("process.stdin.resume();", encoding="utf8")
        helper = LocalQueries(script)
        self.addCleanup(helper.close)
        with self.assertRaises(subprocess.TimeoutExpired):
            helper.run(["settings"], None, 0.3)
        self.assertIsNone(helper.process)
        script.write_text("process.stdin.on('data', line => console.log(JSON.stringify({id: JSON.parse(line).id, stdout: '{}'})));", encoding="utf8")
        self.assertEqual(helper.run(["settings"], None, 10).stdout, "{}")
