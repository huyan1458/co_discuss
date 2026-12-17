"""Model price lookup: private names are never guessed, the latest models resolve from the bundled snapshot."""
import json
import tempfile
import unittest
from pathlib import Path

from backend.pricing import load_price_catalog

LATEST_MODELS = ("claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.3-astra", "gemini-4-carbon", "gemini-4-neon",
                 "gemini-4-hydrogen", "deepseek-v4-pro")


class PricingTests(unittest.TestCase):
    def test_private_local_and_internal_names_stay_unpriced(self):
        catalog = load_price_catalog(None)
        # Each would match a public model once its prefix or suffix were stripped.
        for model in ("ollama/llama-4", "vllm/deepseek-v4-pro", "lmstudio/qwen-flash", "custom/gpt-6-sol", "group/claude-opus-5-5",
                      "private/gemini-4-neon", "local/deepseek-v4-flash", "orchestrator", "<synthetic>", "synthetic", "unknown",
                      "deepseek-v4-flash:free", "gpt-6-luna-free"):
            with self.subTest(model=model):
                self.assertEqual(catalog.resolve(model), (None, "unpriced"))

    def test_user_override_still_prices_a_private_name_exactly(self):
        with tempfile.TemporaryDirectory() as home:
            Path(home, "pricing.json").write_text(json.dumps({"models": {"ollama/llama-4": {"input": 0, "output": 0}}}), encoding="utf-8")
            catalog = load_price_catalog(home)
            self.assertEqual(catalog.resolve("ollama/llama-4")[1], "override")
            self.assertEqual(catalog.resolve("ollama/other"), (None, "unpriced"))

    def test_latest_models_resolve_from_snapshot_with_aliases(self):
        catalog = load_price_catalog(None)
        for model in (*LATEST_MODELS, "anthropic/claude-opus-5-5-high", "orchestrator-(carbon)", "claude-sonnet-5.5"):
            with self.subTest(model=model):
                price, source = catalog.resolve(model)
                self.assertEqual(source, "snapshot")
                self.assertGreater(price["input"], 0)
                self.assertLess(price["cache_read"], price["input"])


if __name__ == "__main__":
    unittest.main()
