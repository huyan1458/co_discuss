"""Usage statistics over executions in existing non-system rooms."""
from bisect import bisect_right
from collections import defaultdict
from datetime import date, timedelta

from .pricing import load_price_catalog

TOKENS_PER_MILLION = 1_000_000.0
CHARS_PER_ESTIMATED_TOKEN = 2.5

USAGE_QUERY = """
SELECT e.id, e.room_id, e.created_at, coalesce(e.model, '') AS model,
       m.name AS member_name, m.adapter,
       r.title, f.name AS folder,
       u.execution_id AS has_usage,
       coalesce(u.input, 0) AS input,
       coalesce(u.cache_read, 0) AS cache_read,
       coalesce(u.cache_write, 0) AS cache_write,
       coalesce(u.output, 0) AS output,
       coalesce(u.protocol_prompt_chars, 0) AS protocol_prompt_chars,
       coalesce(u.protocol_skill_chars, 0) AS protocol_skill_chars,
       coalesce(u.llm_steps, 0) AS llm_steps
FROM member_executions e
JOIN room_members m ON m.id = e.member_id
JOIN rooms r ON r.id = e.room_id
JOIN room_directory d ON d.room_id = e.room_id AND d.system_kind = ''
LEFT JOIN room_folder_assignments a ON a.room_id = r.id
LEFT JOIN topic_folders f ON f.id = a.folder_id
LEFT JOIN execution_usage u ON u.execution_id = e.id
WHERE e.created_at >= ? AND e.created_at < ?
"""


def _cache_hit_rate(inp, cache_read, cache_write):
    denom = inp + cache_read + cache_write
    return cache_read / denom if denom > 0 else None


def _share(part, whole):
    return part / whole if whole > 0 else None


def _new_bucket(**extra):
    return {
        **extra,
        "requests": 0,
        "covered_requests": 0,
        "unpriced_requests": 0,
        "input": 0,
        "cache_read": 0,
        "cache_write": 0,
        "output": 0,
        "total_tokens": 0,
        "cost_usd": 0.0,
    }


def _add_to_bucket(bucket, covered, unpriced, inp, cr, cw, out, tokens, cost):
    bucket["requests"] += 1
    if covered:
        bucket["covered_requests"] += 1
        bucket["input"] += inp
        bucket["cache_read"] += cr
        bucket["cache_write"] += cw
        bucket["output"] += out
        bucket["total_tokens"] += tokens
        bucket["cost_usd"] += cost
        if unpriced:
            bucket["unpriced_requests"] += 1


def _finalize_buckets(buckets, total_cost, total_tokens, sort_keys):
    items = []
    for item in buckets.values():
        item["cost_usd"] = round(item["cost_usd"], 6)
        item["cache_hit_rate"] = _cache_hit_rate(item["input"], item["cache_read"], item["cache_write"])
        item["cost_share"] = _share(item["cost_usd"], total_cost)
        item["token_share"] = _share(item["total_tokens"], total_tokens)
        items.append(item)
    items.sort(key=lambda row: (-row["cost_usd"], -row["total_tokens"], *(row[k] or "" for k in sort_keys)))
    return items


def _day_labels(dates, start, end, zone, local_date_fn):
    """Build contiguous YYYY-MM-DD labels covering the report window in the requested timezone."""
    if "start_at" in dates:
        first = local_date_fn(start, zone, dates["tz"])
        last = local_date_fn(max(start, end - 1), zone, dates["tz"]) + timedelta(days=1)
    else:
        first = date.fromisoformat(dates["from"])
        last = date.fromisoformat(dates["to"])
    count = max(0, (last - first).days)
    return [str(first + timedelta(days=offset)) for offset in range(count)]


def _host_timeline(connection):
    """Build a creation-second host lookup matching analytics_rooms._host_usage."""
    current = dict(connection.execute("SELECT room_id,name FROM room_members WHERE role='host'"))
    times, names = defaultdict(list), defaultdict(list)
    changes = connection.execute("""SELECT e.room_id,e.at,m.name,json_extract(e.data,'$.role')='host' AS took
        FROM room_events e JOIN room_members m ON m.id=json_extract(e.data,'$.member_id')
        WHERE e.kind IN ('member.joined','member.changed') AND json_valid(e.data)
          AND (json_extract(e.data,'$.role')='host') <> (json_extract(e.data,'$.from_role') IS 'host')
        ORDER BY e.room_id,e.at,e.id""")
    for room, stamp, name, took in changes:
        if not names[room]:
            names[room].append(name if not took else None)
        if not took and names[room][-1] != name:
            continue
        times[room].append(stamp)
        names[room].append(name if took else None)

    def is_host(room_id, member_name, created_at):
        host = current.get(room_id)
        if room_id in names:
            index = bisect_right(times[room_id], created_at * 1000 + 999)
            host = names[room_id][index]
        return host == member_name

    return is_host


def _estimate_protocol_run(prompt_chars, skill_chars, llm_steps, inp, cr, cw, price):
    """Estimate injected tokens, multi-step replay tokens, and equivalent USD cost for one measured execution."""
    total_chars = prompt_chars + skill_chars
    injected = round(total_chars / CHARS_PER_ESTIMATED_TOKEN)
    steps = max(1, llm_steps)
    denom = inp + cr + cw
    replay = min(injected * steps, denom) if denom > 0 else injected * steps
    if price is None or replay <= 0:
        return injected, replay, 0.0
    if denom > 0:
        r_in = inp / denom
        r_cr = cr / denom
        r_cw = cw / denom
    elif steps > 1:
        r_in = 1.0 / steps
        r_cr = (steps - 1.0) / steps
        r_cw = 0.0
    else:
        r_in, r_cr, r_cw = 1.0, 0.0, 0.0
    eff_rate = r_in * price["input"] + r_cr * price["cache_read"] + r_cw * price["cache_write"]
    return injected, replay, (replay * eff_rate) / TOKENS_PER_MILLION


def usage_statistics(connection, dates, bounds, local_date_fn, report_zone_fn, service_home=None, day_bounds_fn=None):
    """Aggregate token usage, API-list-price cost, and CoDiscuss mechanism overhead across existing rooms."""
    start, end = bounds
    tz_name = dates["tz"]
    zone = report_zone_fn(tz_name)
    catalog = load_price_catalog(service_home)
    is_host = _host_timeline(connection)

    day_list = _day_labels(dates, start, end, zone, local_date_fn)
    day_bounds = (
        day_bounds_fn(
            [date.fromisoformat(day) for day in day_list] + [date.fromisoformat(day_list[-1]) + timedelta(days=1)],
            zone,
            tz_name,
        )
        if day_bounds_fn is not None and day_list
        else None
    )
    series_map = {day: {"day": day, "cost_usd": 0.0, "total_tokens": 0, "by_adapter": {}} for day in day_list}

    summary = _new_bucket()
    host_bucket = _new_bucket()
    protocol = {
        "measured_requests": 0,
        "covered_requests": 0,
        "prompt_chars": 0,
        "skill_chars": 0,
        "estimated_injected_tokens": 0,
        "estimated_replay_tokens": 0,
        "estimated_cost_usd": 0.0,
    }
    adapters = {}
    models = {}
    rooms = {}
    resolved_cache = {}

    for row in connection.execute(USAGE_QUERY, (start, end)):
        adapter = row["adapter"]
        model = row["model"]
        room_id = row["room_id"]
        covered = row["has_usage"] is not None

        if model not in resolved_cache:
            resolved_cache[model] = catalog.resolve(model)
        price, price_source = resolved_cache[model]

        inp = int(row["input"]) if covered else 0
        cr = int(row["cache_read"]) if covered else 0
        cw = int(row["cache_write"]) if covered else 0
        out = int(row["output"]) if covered else 0
        tokens = inp + cr + cw + out
        unpriced = covered and price is None
        cost = (
            (inp * price["input"] + cr * price["cache_read"] + cw * price["cache_write"] + out * price["output"])
            / TOKENS_PER_MILLION
            if covered and price is not None
            else 0.0
        )

        _add_to_bucket(summary, covered, unpriced, inp, cr, cw, out, tokens, cost)

        if is_host(room_id, row["member_name"], row["created_at"]):
            _add_to_bucket(host_bucket, covered, unpriced, inp, cr, cw, out, tokens, cost)

        if adapter not in adapters:
            adapters[adapter] = _new_bucket(adapter=adapter)
        _add_to_bucket(adapters[adapter], covered, unpriced, inp, cr, cw, out, tokens, cost)

        model_key = (adapter, model)
        if model_key not in models:
            models[model_key] = _new_bucket(model=model, adapter=adapter, price_source=price_source)
        _add_to_bucket(models[model_key], covered, unpriced, inp, cr, cw, out, tokens, cost)

        if room_id not in rooms:
            rooms[room_id] = _new_bucket(room_id=room_id, title=row["title"], folder=row["folder"])
        _add_to_bucket(rooms[room_id], covered, unpriced, inp, cr, cw, out, tokens, cost)

        if covered:
            protocol["covered_requests"] += 1
            prompt_chars = int(row["protocol_prompt_chars"] or 0)
            skill_chars = int(row["protocol_skill_chars"] or 0)
            llm_steps = int(row["llm_steps"] or 0)
            if prompt_chars > 0 or skill_chars > 0:
                protocol["measured_requests"] += 1
                protocol["prompt_chars"] += prompt_chars
                protocol["skill_chars"] += skill_chars
                inj_tok, rep_tok, est_cost = _estimate_protocol_run(
                    prompt_chars, skill_chars, llm_steps, inp, cr, cw, price
                )
                protocol["estimated_injected_tokens"] += inj_tok
                protocol["estimated_replay_tokens"] += rep_tok
                protocol["estimated_cost_usd"] += est_cost

            if day_bounds is not None:
                idx = bisect_right(day_bounds, row["created_at"]) - 1
                day = day_list[idx] if 0 <= idx < len(day_list) else str(local_date_fn(row["created_at"], zone, tz_name))
            else:
                day = str(local_date_fn(row["created_at"], zone, tz_name))
            bucket = series_map.get(day)
            if bucket is None:
                bucket = {"day": day, "cost_usd": 0.0, "total_tokens": 0, "by_adapter": {}}
                series_map[day] = bucket
            bucket["cost_usd"] += cost
            bucket["total_tokens"] += tokens
            ad_entry = bucket["by_adapter"].get(adapter)
            if ad_entry is None:
                ad_entry = {"cost_usd": 0.0, "total_tokens": 0}
                bucket["by_adapter"][adapter] = ad_entry
            ad_entry["cost_usd"] += cost
            ad_entry["total_tokens"] += tokens

    total_cost = round(summary["cost_usd"], 6)
    total_tokens = summary["total_tokens"]
    summary["cost_usd"] = total_cost
    summary["cache_hit_rate"] = _cache_hit_rate(summary["input"], summary["cache_read"], summary["cache_write"])
    summary["pricing_source"] = catalog.source_info

    host_cost = round(host_bucket["cost_usd"], 6)
    host_overhead = {
        **host_bucket,
        "cost_usd": host_cost,
        "cost_share": _share(host_cost, total_cost),
        "token_share": _share(host_bucket["total_tokens"], total_tokens),
    }

    est_cost_total = round(protocol["estimated_cost_usd"], 6)
    protocol_overhead = {
        **protocol,
        "estimated_cost_usd": est_cost_total,
        "cost_share": _share(est_cost_total, total_cost),
        "token_share": _share(protocol["estimated_replay_tokens"], total_tokens),
    }

    series = []
    for day in sorted(series_map):
        bucket = series_map[day]
        series.append({
            "day": bucket["day"],
            "cost_usd": round(bucket["cost_usd"], 6),
            "total_tokens": bucket["total_tokens"],
            "by_adapter": {
                ad: {"cost_usd": round(vals["cost_usd"], 6), "total_tokens": vals["total_tokens"]}
                for ad, vals in sorted(bucket["by_adapter"].items())
            },
        })

    return {
        "summary": summary,
        "overhead": {
            "host": host_overhead,
            "protocol_estimated": protocol_overhead,
        },
        "series": series,
        "by_adapter": _finalize_buckets(adapters, total_cost, total_tokens, ("adapter",)),
        "by_model": _finalize_buckets(models, total_cost, total_tokens, ("model", "adapter")),
        "by_room": _finalize_buckets(rooms, total_cost, total_tokens, ("room_id",)),
    }
