"""Three-tier model price catalog: local overrides > models.dev cache > bundled snapshot."""
from functools import lru_cache
import json
import math
from pathlib import Path
import re

SNAPSHOT_PATH = Path(__file__).with_name("pricing_snapshot.json")
MAX_PRICE_PER_MILLION = 5000.0
EFFORT_SUFFIX = re.compile(r"-(?:minimal|low|medium|high|xhigh|max|ultra)$", re.IGNORECASE)
DATE_SUFFIX = re.compile(r"-(?:\d{8}|\d{4}-\d{2}-\d{2}|20\d{2}\d{4})$")
ORCHESTRATOR_WRAPPER = re.compile(r"^orchestrator-\(([^)]+)\)$", re.IGNORECASE)
# Private, local or internal names: stripping their prefix would price them as a public model, so they stay unpriced
# unless pricing.json names them exactly. `orchestrator-(carbon)` is Antigravity's name for a real model and still resolves.
PRIVATE_PREFIX = re.compile(r"^(?:ollama|vllm|lmstudio|custom|group|private|local)/", re.IGNORECASE)
PRIVATE_NAME = re.compile(r"^(?:orchestrator|synthetic|<synthetic>|unknown)$|[:-]free$", re.IGNORECASE)


def is_private_model(model):
    """Whether a model name is private, local or internal, so no public price may be guessed for it."""
    text = (model or "").strip()
    return bool(PRIVATE_PREFIX.match(text) or PRIVATE_NAME.search(text))


def _valid_rate(value):
    """Return a non-negative finite USD-per-million rate within the safety cap, or None."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    rate = float(value)
    if not math.isfinite(rate) or rate < 0 or rate > MAX_PRICE_PER_MILLION:
        return None
    return rate


def parse_price_entry(raw, strict=False):
    """Parse one model price record with input/output/cache_read/cache_write rates."""
    if not isinstance(raw, dict):
        if strict:
            raise ValueError("单价条目必须是 JSON 对象")
        return None
    allowed = {"input", "output", "cache_read", "cache_write", "cacheRead", "cacheWrite"}
    if strict:
        unknown = set(raw) - allowed
        if unknown:
            raise ValueError(f"包含未知字段: {', '.join(sorted(unknown))}")
    inp = _valid_rate(raw.get("input"))
    out = _valid_rate(raw.get("output"))
    if inp is None or out is None:
        if strict:
            raise ValueError("input 与 output 须为 0–5000 的非负有限数字")
        return None
    cr_raw = raw.get("cache_read", raw.get("cacheRead"))
    cw_raw = raw.get("cache_write", raw.get("cacheWrite"))
    cr = 0.0 if cr_raw is None else _valid_rate(cr_raw)
    cw = 0.0 if cw_raw is None else _valid_rate(cw_raw)
    if cr is None or cw is None:
        if strict:
            raise ValueError("cache_read 与 cache_write 须为 0–5000 的非负有限数字")
        return None
    return {"input": inp, "output": out, "cache_read": cr, "cache_write": cw}


def _index_models(mapping):
    """Build exact and lower-case lookup dictionaries from validated entries."""
    exact = {}
    lower = {}
    for key, entry in mapping.items():
        if not isinstance(key, str) or not key.strip():
            continue
        name = key.strip()
        exact[name] = entry
        low = name.lower()
        if low not in lower:
            lower[low] = entry
    return exact, lower


@lru_cache(maxsize=1)
def load_snapshot():
    """Read the bundled fallback pricing snapshot once per process, degrading to an empty table if missing or corrupt."""
    try:
        data = json.loads(SNAPSHOT_PATH.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return "", ({}, {})
    if not isinstance(data, dict):
        return "", ({}, {})
    raw_models = data.get("models")
    parsed = {}
    if isinstance(raw_models, dict):
        for name, item in raw_models.items():
            price = parse_price_entry(item)
            if price is not None:
                parsed[name] = price
    return str(data.get("snapshot_date") or ""), _index_models(parsed)


def _read_override_file(path):
    """Load ~/.codiscuss/pricing.json; return (indexed_models, has_overrides, error_text)."""
    if not path or not path.is_file():
        return ({}, {}), False, None
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        return ({}, {}), False, f"pricing.json 解析失败: {exc}"
    if not isinstance(raw, dict):
        return ({}, {}), False, "pricing.json 顶层必须是 JSON 对象"
    table = raw.get("models") if "models" in raw else raw
    if not isinstance(table, dict):
        return ({}, {}), False, "pricing.json 的 models 字段必须是 JSON 对象"
    parsed = {}
    for name, item in table.items():
        if not isinstance(name, str) or not name.strip():
            return ({}, {}), False, "pricing.json 含有空白模型名"
        try:
            parsed[name.strip()] = parse_price_entry(item, strict=True)
        except ValueError as exc:
            return ({}, {}), False, f"pricing.json 模型 '{name}' 无效: {exc}"
    return _index_models(parsed), bool(parsed), None


def _read_cache_file(path):
    """Load ~/.codiscuss/pricing/models-dev.json; ignore corrupted cache silently."""
    if not path or not path.is_file():
        return ({}, {}), None
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return ({}, {}), None
    if not isinstance(raw, dict) or not isinstance(raw.get("models"), dict):
        return ({}, {}), None
    fetched = raw.get("fetched_at")
    cached_at = int(fetched) if isinstance(fetched, (int, float)) and not isinstance(fetched, bool) and fetched > 0 else None
    parsed = {}
    for name, item in raw["models"].items():
        price = parse_price_entry(item)
        if price is not None:
            parsed[name] = price
    if not parsed:
        return ({}, {}), None
    return _index_models(parsed), cached_at


def _read_auto_refresh(service_home):
    """Read pricing_auto_refresh from local-settings.json (defaults to True)."""
    if not service_home:
        return True
    settings_path = Path(service_home) / "local-settings.json"
    if not settings_path.is_file():
        return True
    try:
        data = json.loads(settings_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return True
    if isinstance(data, dict) and isinstance(data.get("pricing_auto_refresh"), bool):
        return data["pricing_auto_refresh"]
    return True


def pricing_stamp(service_home):
    """Return a lightweight tuple of file mtimes/sizes so analytics caching notices edits immediately."""
    if not service_home:
        return (None, None, None)
    root = Path(service_home)
    marks = []
    for rel in ("pricing.json", "pricing/models-dev.json", "local-settings.json"):
        target = root / rel
        try:
            stat = target.stat()
            marks.append((stat.st_mtime_ns, stat.st_size))
        except OSError:
            marks.append(None)
    return tuple(marks)


def model_candidates(model):
    """Yield candidate lookup keys from exact model string to normalized base names."""
    text = (model or "").strip()
    if not text:
        return []
    seen = []

    def add(item):
        if item and item not in seen:
            seen.append(item)

    add(text)
    wrapped = ORCHESTRATOR_WRAPPER.match(text)
    if wrapped:
        inner = wrapped.group(1).strip()
        add(inner)
        add(f"gemini-4-{inner}")

    for base in list(seen):
        no_effort = EFFORT_SUFFIX.sub("", base)
        add(no_effort)
        no_date = DATE_SUFFIX.sub("", base)
        add(no_date)
        add(DATE_SUFFIX.sub("", no_effort))
        add(EFFORT_SUFFIX.sub("", no_date))

    for base in list(seen):
        if "/" in base:
            add(base.split("/", 1)[1])

    for base in list(seen):
        add(re.sub(r"(\d)\.(\d)", r"\1-\2", base))
        if not DATE_SUFFIX.search(base):
            add(re.sub(r"(?<!\d)(\d{1,2})-(\d{1,2})(?!\d)", r"\1.\2", base))

    return seen


class PriceCatalog:
    """Lookup model prices across override, online cache, and bundled snapshot tiers."""

    def __init__(self, overrides, cache, snapshot, source_info):
        self._tiers = (
            ("override", overrides),
            ("cache", cache),
            ("snapshot", snapshot),
        )
        self.source_info = source_info

    def resolve(self, model):
        """Return (price_dict, source_name) or (None, 'unpriced')."""
        candidates = model_candidates(model)
        if not candidates:
            return None, "unpriced"
        if is_private_model(model):
            # Only the user's own price for exactly this name counts.
            exact, lower = self._tiers[0][1]
            name = model.strip()
            hit = exact.get(name) or lower.get(name.lower())
            return (hit, "override") if hit is not None else (None, "unpriced")
        for source, (exact, lower) in self._tiers:
            if not exact:
                continue
            for candidate in candidates:
                if candidate in exact:
                    return exact[candidate], source
                hit = lower.get(candidate.lower())
                if hit is not None:
                    return hit, source
        return None, "unpriced"


def load_price_catalog(service_home=None):
    """Build a PriceCatalog for the given service directory."""
    snapshot_date, snapshot_models = load_snapshot()
    root = Path(service_home) if service_home else None
    overrides, has_overrides, override_error = _read_override_file(root / "pricing.json" if root else None)
    cache_models, cached_at = _read_cache_file(root / "pricing" / "models-dev.json" if root else None)
    source_info = {
        "snapshot_date": snapshot_date,
        "cached_at": cached_at,
        "has_overrides": has_overrides,
        "override_error": override_error,
        "auto_refresh": _read_auto_refresh(root),
    }
    return PriceCatalog(overrides, cache_models, snapshot_models, source_info)
