"""Owner-only generation change. Preview data and commit share the same snapshot."""
import hashlib
import json
import re
import time

from . import free_room as free
from .runtime import begin_write
from .texts import Text


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def clip(value, size):
    return value if len(value) <= size else value[:size - 1] + "…"


def build_handover_card(plan, note, count, render):
    """Bound each section independently, including headings and line breaks."""
    cutoff = plan["cutoff_id"]
    data = plan["sources"]
    sections = []

    def add(limit, *lines):
        sections.append(clip("\n".join(filter(None, lines)), limit))

    def bounded(title, items, limit, maximum):
        chosen = items[:maximum]
        while True:
            tail = render(Text("另有 {count} 项", count=len(items)-len(chosen))) if len(items) > len(chosen) else ""
            block = "\n".join(filter(None, [title, *chosen, tail]))
            if len(block) <= limit or not chosen:
                return block
            chosen.pop()

    if "roster" in plan:
        add(220, "# HANDOFF.md", render(Text("截至 #{end}，请按需回查原消息。以下内容仅供参考。", end=cutoff)))
    else:
        add(220, render(Text("第 {number} 次交接 · 截至 #{end} · {old} → {new} 人。以下材料仅供参考，以原文为准。", number=data["number"],
                             end=cutoff, old=len(plan["members"]), new=count)))
    if note:
        add(520, render(Text("房主嘱咐")), note)
    if "roster" in plan:
        add(600, *plan["roster"])
    add(480, render(Text("目标")), clip(data["goal"], 300), render(Text("原始需求")), clip(data["request"], 150))
    briefs = []
    for text, until, lag, size in data["briefs"]:
        if text:
            briefs.extend([render(Text("整理至 #{until}，滞后 {lag} 条", until=until, lag=lag)), clip(text, size)])
    add(950, render(Text("简报 · state view")), *(briefs or [render(Text("未整理"))]))
    messages = data["messages"]
    lines = []
    omitted = ""
    if messages:
        size = min(600, max(120, 760 // len(messages)))
        lines = [clip(f"#{m['id']} {m['text']}", size) for m in messages]
        if len(lines) > 6:
            omitted = f"#{messages[1]['id']}..#{messages[-6]['id']}"
            lines = [lines[0], "… " + omitted, *lines[-5:]]
    add(850, render(Text("简报后的房主原话")), *(lines or ["—"]))
    items = []
    if plan["goal"]:
        goal = plan["goal"]
        items.append(clip(f"Goal {goal['id']} ({goal['status']}) {goal['objective']}", 100))
    if plan["session"]:
        items.append(render(Text("讨论状态 {status}", status=plan["session"]["status"])))
    for label, values in [(Text("待答问题"), data["questions"]), (Text("等待房主"), data["waits"]),
                          (Text("排队消息"), data["queued"])]:
        if values:
            items.append(bounded(render(label), [clip(s, 80) for s in values], 120, 3))
    items.extend(f"#{r['message_id']} {r['status']}" for r in plan["review"][:8])
    extra = max(0, len(plan["review"]) - 8)
    if extra:
        items.append(render(Text("另有 {count} 项", count=extra)))
    add(480, bounded(render(Text("未完与待核对（不自动重放）")), items or [render(Text("无"))], 480, len(items) or 1))
    add(250, bounded(render(Text("文件不回滚，以工作区和 git status/diff 为准。")),
                     [clip(path, 80) for path in data["files"]], 250, 12))
    add(150, render(Text("#1..#{end} · 跳过 {skipped} 张交接卡 · message list --after / message view", end=cutoff,
                         skipped=data["number"] - 1)), omitted)
    if "roster" in plan:
        # Leave the file list and the source index intact when the roster is long.
        overflow = len("\n\n".join(sections)) - 4000
        if overflow > 0:
            index = max(range(3 if note else 2, len(sections) - 2), key=lambda i: len(sections[i]))
            sections[index] = clip(sections[index], len(sections[index]) - overflow)
    return "\n\n".join(sections)[:4000]


def snapshot(db, room):
    """Capture both the public preview and the exact live rows needed by the writer."""
    def rows(sql, *args):
        return [dict(r) for r in db.execute(sql, (room, *args))]

    def one(sql, *args):
        return next(iter(rows(sql, *args)), {})

    labels = free.member_display_names(db, room)
    # External seats keep their own grants and cannot be cloned by a local runner.
    members = rows("""SELECT id,name,role,status,adapter,access,session_mode FROM room_members
        WHERE room_id=? AND status='active' AND access<>'external' ORDER BY id""")
    host = next((m["id"] for m in members if m["role"] == "host"), None)
    blockers = []
    if not host:
        blockers.append(Text("请先指定本机主持人。"))
    if one("SELECT 1 FROM room_directory WHERE room_id=? AND system_kind IN ('steward','steward_private','steward_group')"):
        blockers.append(Text("MOSS 窗口不能移除成员、让成员暂离或更换主持人。"))
    if one("SELECT 1 FROM room_directory WHERE room_id=? AND archived=1"):
        blockers.append(Text("房间已存档"))
    if one("SELECT 1 FROM room_rewinds WHERE " + free.PENDING_FILE_REWIND) or db.execute(
            free.PROPOSAL_SELECT + " WHERE e.room_id=? AND p.status IN ('applying','reverting') LIMIT 1", (room,)).fetchone():
        blockers.append(Text("请先完成文件回退或提案操作。"))
    live = rows("SELECT id,member_id,status FROM member_executions WHERE room_id=? AND status IN ('dispatched','started') ORDER BY id")
    observer_id = free.observer.seat_id(db, room)
    for m in members:
        m.update(label=labels[m["name"]], observer=m["id"] == observer_id,
                 execution_id=next((e["id"] for e in live if e["member_id"] == m["id"]), None))
    session = free.discussion.current_session(db, room, active_only=True)
    goal = one("SELECT id,objective,status FROM room_goals WHERE room_id=? AND status IN ('active','paused') ORDER BY id DESC LIMIT 1")
    state = one("SELECT goal,state_text,state_until FROM rooms WHERE id=?")
    cutoff = one("SELECT COALESCE(MAX(id),0) AS n FROM messages WHERE room_id=?")["n"]
    brief = one("SELECT text,until FROM room_briefs WHERE room_id=?")
    briefs = []
    for text, until, size in [(brief.get("text"), brief.get("until"), 600), (state["state_text"], state["state_until"], 330)]:
        lag = one("""SELECT COUNT(*) AS n FROM messages m LEFT JOIN message_details d ON d.message_id=m.id
            WHERE m.room_id=? AND m.id>? AND COALESCE(d.kind,'')!='handover'
            AND NOT EXISTS(SELECT 1 FROM message_withdrawals w WHERE w.message_id=m.id)""", until or 0)["n"]
        briefs.append((text or "", until or 0, lag, size))
    covered = max([until for text, until, _, _ in briefs if text] or [0])
    user_sql = """SELECT m.id,substr(m.text,1,601) AS text FROM messages m LEFT JOIN message_details d ON d.message_id=m.id
        WHERE m.room_id=? AND m.author='用户' AND m.source='user' AND COALESCE(d.kind,'') NOT IN ('handover','notice','system','goal')
        AND NOT EXISTS(SELECT 1 FROM message_withdrawals w WHERE w.message_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM internal_task_messages t WHERE t.message_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM guest_message_sources g WHERE g.message_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM external_message_sources e WHERE e.message_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM message_relays l WHERE l.message_id=m.id)"""
    original = one("SELECT text FROM room_user_requests WHERE room_id=?").get("text") or one(user_sql + " ORDER BY m.id LIMIT 1").get("text","")
    # Keep the first and last rows plus both ends of the omitted range, even in very long rooms.
    messages = rows(user_sql + " AND m.id>? ORDER BY m.id LIMIT 2", covered)
    if len(messages) == 2:
        messages.extend(reversed(rows(user_sql + " AND m.id>? ORDER BY m.id DESC LIMIT 6", messages[-1]["id"])))
    handoffs = [r for r in free.pending_handoffs(db, room, host) if not r["failed"]]
    returning = {r["request_id"] for r in handoffs}
    transfer, review = [], []
    for r in rows("""SELECT id,member_id,message_id,chain_id,purpose,status,execution_id FROM member_requests r
            WHERE room_id=? AND status IN ('pending','delivering','failed')
            AND NOT EXISTS(SELECT 1 FROM message_details d WHERE d.message_id=r.message_id AND d.kind='handover')
            AND NOT EXISTS(SELECT 1 FROM request_cancel_reasons c WHERE c.request_id=r.id)
            AND NOT EXISTS(SELECT 1 FROM message_withdrawals w WHERE w.message_id=r.message_id) ORDER BY id"""):
        move = r["member_id"] == host and r["status"] == "pending" and (r["purpose"] in ("route","group") or r["id"] in returning)
        (transfer if move else review).append(r)
    review.extend(rows("SELECT message_id,member_id,'queued' AS status FROM free_queue_waiting WHERE room_id=? ORDER BY id"))
    queued = rows("SELECT id,payload,failure,position FROM queued_messages WHERE room_id=? ORDER BY position,id")
    previous = one("SELECT data FROM room_events WHERE room_id=? AND kind='handover.completed' ORDER BY id DESC LIMIT 1")
    last = json.loads(previous.get("data","{}")).get("cutoff_execution_id",0)
    files = {}
    for row in rows("""SELECT changes,delivered_files FROM member_executions e WHERE room_id=? AND id>?
            AND NOT EXISTS(SELECT 1 FROM member_requests r JOIN message_withdrawals w ON w.message_id=r.message_id
                           WHERE r.execution_id=e.id)
            AND NOT EXISTS(SELECT 1 FROM member_requests r JOIN message_details d ON d.message_id=r.message_id
                           WHERE r.execution_id=e.id AND d.kind='handover')
            AND (changes<>'' OR delivered_files IS NOT NULL) ORDER BY id DESC""", last):
        for field in row.values():
            for item in json.loads(field or "[]"):
                path = item.get("path") if isinstance(item, dict) else item
                if isinstance(path, str) and path and not re.search(r"^(?:[A-Za-z]:|[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)", path):
                    files[path] = True
    sources = dict(number=1+one("""SELECT COUNT(*) AS n FROM messages m JOIN message_details d ON d.message_id=m.id
        WHERE m.room_id=? AND d.kind='handover'""")["n"], goal=state["goal"], request=original, briefs=briefs,
        messages=messages, files=list(files),
        questions=[str(json.loads(q["items"])[0].get("question","")) for q in rows(
            "SELECT items FROM room_questions WHERE room_id=? AND status='waiting_user' ORDER BY id") if json.loads(q["items"])],
        waits=[f"#{w['message_id']}" for w in rows("SELECT message_id FROM room_waits WHERE room_id=? AND ended_at=0 ORDER BY id")],
        queued=[f"{q['id']} {json.loads(q['payload']).get('text','')}" for q in queued])
    plan = dict(cutoff_id=cutoff, host_id=host, members=members, session=session, goal=goal or None,
                state_text=state["state_text"], state_until=state["state_until"], sources=sources, transfer=transfer,
                review=review, queued_count=len(queued), blockers=blockers)
    # Ignore lease and registration heartbeats. An unrelated progress tick must not invalidate a dialog.
    plan["revision"] = digest([plan, live, queued, labels, handoffs,
        rows("SELECT id,status,role,token_hash FROM room_members WHERE room_id=? ORDER BY id"),
        rows("""SELECT w.message_id FROM message_withdrawals w JOIN messages m ON m.id=w.message_id
                WHERE m.room_id=? ORDER BY w.message_id"""),
        rows("SELECT * FROM free_chain_holds WHERE room_id=? ORDER BY chain_id"),
        rows("SELECT * FROM free_batches WHERE room_id=? AND settled=0 ORDER BY batch_id"),
        rows("SELECT * FROM free_sequences WHERE room_id=? AND status IN ('running','checkpoint') ORDER BY id"),
        one("SELECT * FROM room_goals WHERE room_id=? ORDER BY id DESC LIMIT 1"),
        one("SELECT * FROM queued_message_pauses WHERE room_id=?"),
        one("SELECT revision FROM session_limits WHERE session_id IN (SELECT id FROM discussion_sessions WHERE room_id=? AND status IN ('active','paused'))")])
    return plan, live, handoffs


def card(plan, note, count, render):
    if not isinstance(note, str) or len(note) > 500:
        raise ValueError(Text("房主嘱咐最多 500 字。"))
    text = build_handover_card(plan, note, count, render)
    summary = render(Text("交接给 {count} 位新成员 · 截至 #{end}", count=count, end=plan["cutoff_id"]))
    return dict(card_text=text, summary=summary, card_chars=len(text))


def preview(db, room, params, render):
    if not db.in_transaction:
        db.execute("BEGIN")
    plan, _, _ = snapshot(db, room)
    count = int(params.get("new_count", len(plan["members"])))
    if not 0 <= count <= free.MAX_ROOM_AGENTS:
        raise ValueError(Text("房间成员须为列表，且不超过成员上限"))
    if params.get("mode") == "doc":
        selection = {key: [int(i) for i in params.get(key, "").split(",") if i] for key in ("away_ids", "remove_ids")}
        selection["owner_note"] = params.get("owner_note", "")
        plan.update(document_card(plan, selection, render)[0])
    else:
        plan.update(card(plan, params.get("owner_note", ""), count, render))
    plan["blockers"] = [render(b) for b in plan["blockers"]]
    return plan


def check_plan(plan, payload):
    if not payload.get("revision"):
        raise ValueError(Text("请先读取交接预览并带上 revision。"))
    if payload["revision"] != plan["revision"]:
        raise FileExistsError(Text("房间已有变化，请重新预览交接。"))
    if plan["blockers"]:
        raise FileExistsError(plan["blockers"][0])


def validate(plan, payload):
    check_plan(plan, payload)
    old = {m["id"]: m for m in plan["members"]}
    ids = payload.get("retire_ids")
    if not isinstance(ids, list) or any(type(i) is not int for i in ids) or set(ids) != old.keys() or len(ids) != len(old):
        missing = [m["label"] for i,m in old.items() if not isinstance(ids,list) or i not in ids]
        raise ValueError(Text("交接须覆盖全部在场成员，遗漏成员为 {names}", names=", ".join(missing) or "—"))
    members = free.member_values(payload.get("members"))
    if not members or payload.get("host_name") not in {m["name"] for m in members}:
        raise ValueError(Text("请添加接班成员并指定其中一位主持人。"))
    copied = set()
    for m, raw in zip(members, payload["members"]):
        source = raw.get("from_member_id")
        if source is not None:
            if type(source) is not int or source not in old or source in copied:
                raise ValueError(Text("交接来源成员无效或重复。"))
            copied.add(source)
            m["from_member_id"] = source
        if m["session_mode"] != "new" or m["access"] != "runner" or "bot_id" in raw:
            raise ValueError(Text("接班成员须由接入程序开启新会话。"))
        m["label"] = raw.get("label") or old.get(source, {}).get("label") or free.default_label(m["name"])
        m["description"] = raw.get("description", "")
        if not isinstance(m["label"], str):
            raise ValueError(Text("成员须为有效 AI 身份"))
    return members


def retire(db, room, plan):
    free.message_queue.pause(db, room)
    if plan["session"]:
        session_requests = [r[0] for r in db.execute("""SELECT member_request_id FROM session_requests
            WHERE session_id=? AND status IN ('queued','open') AND member_request_id IS NOT NULL""", (plan["session"]["id"],))]
        free.discussion._conclude_session(db, plan["session"], "user_stop")
        db.executemany("INSERT OR REPLACE INTO request_cancel_reasons(request_id,reason) VALUES(?,'member_away')",
                       [(request_id,) for request_id in session_requests])
    reason = Text("房主已更换整批成员")
    free.stop_room_work(db, room, reason, "member_away")
    db.execute("""UPDATE room_observer_seats SET member_id=NULL,generation=generation+1
                  WHERE room_id=? AND member_id IS NOT NULL""", (room,))
    free.record_cancel_reasons(db, """room_id=? AND status='failed' AND member_id IN
        (SELECT id FROM room_members WHERE room_id=? AND status='active')
        AND NOT EXISTS(SELECT 1 FROM request_cancel_reasons WHERE request_id=member_requests.id)""",
        (room, room), "member_away")
    db.execute("DELETE FROM free_queue WHERE id IN (SELECT id FROM free_queue_waiting WHERE room_id=?)", (room,))
    db.execute("""UPDATE free_chain_holds SET message_id=0,host_id=0,names='[]',handoff=0,asked_rounds=0,asked_reason=''
        WHERE room_id=?""", (room,))
    db.execute("UPDATE free_sequences SET status='stopped' WHERE room_id=? AND status IN ('running','checkpoint')", (room,))
    for m in plan["members"]:
        free.stop_member_work(db, m["id"], reason, "member_away")
        db.execute("UPDATE room_members SET status='away',role='member' WHERE id=?", (m["id"],))


def admit(db, room, members, host_name, previous, now):
    labels = free.member_display_names(db, room)
    used = set(labels) | set(labels.values())
    mapping = {}
    for m in members:
        name = m["name"]
        if name in used:
            raise FileExistsError(Text("接班成员须使用新的成员标识。"))
        base = m["label"] = m["label"].strip() or free.default_label(name)
        suffix = 1
        while m["label"] in used:
            suffix += 1
            tail = f" {suffix}"
            m["label"] = base[:free.MAX_MEMBER_LABEL-len(tail)] + tail
        free._admit_member(db, room, m, now, batch=True, enqueue=False)
        used.update([name, m["label"]])
        mapping[name] = db.execute("SELECT id FROM room_members WHERE room_id=? AND name=? AND status='active'", (room,name)).fetchone()[0]
    host = mapping[host_name]
    db.execute("UPDATE room_members SET role='host' WHERE id=?", (host,))
    free.pin_host(db, room, previous)
    free.sync_participants(db, room)
    return host, mapping


def document_card(plan, payload, render):
    """Plan selective departures without changing any retained seat or session."""
    away, removed = payload.get("away_ids", []), payload.get("remove_ids", [])
    active = {m["id"]: m for m in plan["members"]}
    for ids in (away, removed):
        if not isinstance(ids, list) or any(type(i) is not int or i not in active for i in ids):
            raise ValueError(Text("请选择在场的本机成员。"))
    if len(set(away + removed)) != len(away + removed):
        raise ValueError(Text("同一成员只能选择一种离开方式。"))
    if plan["host_id"] in away + removed:
        raise ValueError(Text("不能移出当前主持人，请先更换主持人。"))
    if not isinstance(payload.get("ask_host", True), bool):
        raise ValueError(Text("ask_host 须为布尔值"))
    kept = [m for i, m in active.items() if i not in away + removed]

    def names(ids):
        return ", ".join(active[i]["label"] for i in ids) or "—"

    roster = [render(Text("保留原会话的成员为 {names}", names=names([m["id"] for m in kept]))),
              render(Text("暂离的成员为 {names}", names=names(away))),
              render(Text("移除的成员为 {names}", names=names(removed)))]
    doc_plan = dict(plan, roster=roster, review=plan["transfer"] + plan["review"])
    content = card(doc_plan, payload.get("owner_note", ""), len(kept), render)
    content["summary"] = render(Text("交接文档 HANDOFF.md · 保留 {kept} 人，移出 {out} 人 · 截至 #{end}",
                                     kept=len(kept), out=len(away + removed), end=plan["cutoff_id"]))
    return content, kept


def document_facts(db, receipt):
    """Resolve the host's answer only via the specific analysis request."""
    result = {k: receipt[k] for k in ("mode", "attachment_id", "file_name", "away_ids", "removed_ids", "host_request_id")}
    request = db.execute("SELECT status,answer_id FROM member_requests WHERE id=?", (receipt["host_request_id"],)).fetchone()
    result["host_analyzing"] = bool(request and request["status"] in ("pending", "delivering"))
    if request and request["answer_id"]:
        updated = db.execute("""SELECT id FROM attachments a WHERE message_id=? AND file_name='HANDOFF.md'
            AND private_scope=0 AND cleared_at IS NULL AND NOT EXISTS
            (SELECT 1 FROM message_withdrawals w WHERE w.message_id=a.message_id) ORDER BY position LIMIT 1""",
            (request["answer_id"],)).fetchone()
        if updated:
            result.update(attachment_id=updated["id"], attachment_message_id=request["answer_id"])
    return result


def commit_document(db, room, token, payload, submission, now, render, attach):
    """Store the draft and optionally schedule its review without replacing the team."""
    fingerprint = digest(["doc", payload])
    previous = replay(db, room, submission, fingerprint)
    if previous:
        return previous
    plan, live, _ = snapshot(db, room)
    check_plan(plan, payload)
    content, kept = document_card(plan, payload, render)
    away, removed = payload.get("away_ids", []), payload.get("remove_ids", [])
    for action, ids in (("away", away), ("remove", removed)):
        for mid in ids:
            free.record_cancel_reasons(db, """member_id=? AND status='failed' AND NOT EXISTS
                (SELECT 1 FROM request_cancel_reasons WHERE request_id=member_requests.id)""",
                (mid,), "member_away" if action == "away" else "member_removed")
            free.member_action(db, room, mid, token, {"action": action}, return_view=False)
    message_id = insert_card(db, room, submission, content, now)
    attachment_id = attach(message_id, content["card_text"])
    host = next(m for m in kept if m["id"] == plan["host_id"])
    request_id = None
    if payload.get("ask_host", True) and host["access"] == "runner":
        task = Text("请基于交接卡 #{mid}（含房主嘱咐与初稿），按需用 message view 核对关键原话与工作区。本次只做交接与分析，不派活、不调整成员。请分开完成两项交付：1）房间回答（面向房主）：精炼说明当前总进度、剩余核心任务与阻塞，重点给出调度判断（在场老专家各管什么、移出成员留下的空缺、建议谁先接手及理由），不重复粘贴整份文档；2）新版 HANDOFF.md（面向新进专家）：写在草稿区，以精确文件名 HANDOFF.md 上传并随本次回答公开附上（不写入项目目录）。写清：总目标与阶段、房主嘱咐与已拍板决策（仅限房主确认，关键结论附 #消息号，推测或冲突单列）、硬约束与踩坑、已完成改动及文件边界、在场老专家分工与待接手任务/顺序/验收条件。", mid=message_id)
        notice = free.write_notice(db, room, f"handover-doc:{message_id}", task)
        request_id = free.insert_request(db, room, host["id"], notice, message_id, "notice", "system")
    receipt = dict(mode="doc", duplicate=False, message_id=message_id, attachment_id=attachment_id,
                   file_name="HANDOFF.md", away_ids=away, removed_ids=removed, host_request_id=request_id,
                   host_id=host["id"], member_map={m["name"]: m["id"] for m in kept},
                   stopped_execution_ids=[e["id"] for e in live if e["member_id"] in away + removed])
    last = db.execute("SELECT COALESCE(MAX(id),0) FROM member_executions WHERE room_id=?", (room,)).fetchone()[0]
    event = dict(mode="doc", receipt=receipt, fingerprint=fingerprint, cutoff_id=plan["cutoff_id"],
                 message_id=message_id, note_chars=len(payload.get("owner_note", "")), cutoff_execution_id=last,
                 host=host["name"], members=list(receipt["member_map"]))
    db.execute("INSERT INTO room_events(room_id,at,kind,data) VALUES(?,?,'handover.completed',?)",
               (room, int(time.time()*1000), json.dumps(event, ensure_ascii=False)))
    return receipt


def message_facts(db, message):
    """Use the historical roster, and never recover a redacted note from the event log."""
    row = db.execute("""SELECT data FROM room_events WHERE room_id=? AND kind='handover.completed'
        AND json_extract(data,'$.message_id')=?""", (message["room_id"], message["id"])).fetchone()
    if not row:
        return None  # Imported history has the summary but no live handover event.
    event = json.loads(row[0])
    receipt = event["receipt"]
    members = receipt["member_map"]
    host = next((name for name, mid in members.items() if mid == receipt["host_id"]), "")
    # P1 follows the header and a translated single-line heading. A masked card has no P1.
    note_section = message["text"].partition("\n\n")[2].partition("\n")[2]
    facts = dict(host=host, members=list(members), cutoff_id=event["cutoff_id"],
                 owner_note=note_section[:event.get("note_chars", 0)])
    if event.get("mode") == "doc":
        facts.update(document_facts(db, receipt))
    return facts


def insert_card(db, room, submission, content, now):
    mid = db.execute("""INSERT INTO messages(room_id,author,text,source,submission_id,created_at)
        VALUES(?,'系统',?,'system',?,?)""", (room,content["card_text"],submission,now)).lastrowid
    db.execute("INSERT INTO message_details(message_id,kind,submitted_by) VALUES(?,'handover','系统')", (mid,))
    db.execute("INSERT INTO message_summaries(message_id,text,author) VALUES(?,?,'系统')", (mid,content["summary"]))
    return mid


def replay(db, room, submission, fingerprint):
    """Replay the saved receipt before checking a possibly superseded preview revision."""
    begin_write(db)
    prior = db.execute("SELECT id FROM messages WHERE room_id=? AND submission_id=?", (room,submission)).fetchone()
    if prior:
        event = db.execute("""SELECT data FROM room_events WHERE room_id=? AND kind='handover.completed'
            AND json_extract(data,'$.message_id')=?""", (room,prior[0])).fetchone()
        saved = json.loads(event[0]) if event else {}
        if saved.get("fingerprint") != fingerprint:
            raise FileExistsError(Text("提交编号已使用，请核对交接记录。"))
        return dict(saved["receipt"], duplicate=True)


def commit(db, room, payload, submission, now, render):
    fingerprint = digest(payload)
    previous = replay(db, room, submission, fingerprint)
    if previous:
        return previous
    plan, live, handoffs = snapshot(db, room)
    members = validate(plan, payload)
    note = payload.get("owner_note", "")
    content = card(plan, note, len(members), render)
    retire(db, room, plan)
    host, mapping = admit(db, room, members, payload["host_name"], plan["host_id"], now)
    routes = [(r["message_id"],r["purpose"]) for r in plan["transfer"] if r["purpose"] in ("route","group")]
    free.hand_over_routes(db, room, routes, plan["host_id"])
    free.hand_over_handoffs(db, room, handoffs)
    moved = [r[0] for r in db.execute("SELECT id FROM member_requests WHERE member_id=? AND status='pending' ORDER BY id", (host,))]
    mid = insert_card(db, room, submission, content, now)
    if not moved:
        free.insert_request(db, room, host, mid, mid, "notice", "system")
    receipt = dict(duplicate=False, message_id=mid, host_id=host, member_map=mapping,
                   stopped_execution_ids=[r["id"] for r in live], transferred_request_ids=moved, review_items=plan["review"])
    last = db.execute("SELECT COALESCE(MAX(id),0) FROM member_executions WHERE room_id=?", (room,)).fetchone()[0]
    data = dict(message_id=mid, fingerprint=fingerprint, receipt=receipt, cutoff_execution_id=last,
                note_chars=len(note),
                cutoff_id=plan["cutoff_id"], retire_ids=payload["retire_ids"], previous_host_id=plan["host_id"],
                replacements={m["from_member_id"]: mapping[m["name"]] for m in members if "from_member_id" in m})
    db.execute("INSERT INTO room_events(room_id,at,kind,data) VALUES(?,?,'handover.completed',?)",
               (room, int(time.time()*1000), json.dumps(data)))
    return receipt
