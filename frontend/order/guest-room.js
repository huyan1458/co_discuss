/**
 * The visitor's rooms as rooms of the site (B2 §0.6): web/app.js reads them the way a share page reads its carried room
 * (`share_answer`), and this module answers those reads from what the session read of each room through the visitor
 * actions. The computer sends only the visitor projection (members' display names and roles, public messages, execution
 * states, never settings, paths, logs or private chats), so the room view here is that projection in the site's shapes,
 * with every other field neutral; nothing is made up.
 */
import { t } from "../i18n.js";

const OWNER = "用户";
const SYSTEM = "系统";
const LIVE = new Set(["dispatched", "started"]);
const seconds = (ms) => Math.floor((Number(ms) || Date.now()) / 1000);
const iso = (ms) => new Date(Number(ms) || Date.now()).toISOString();

/** Who wrote a message, as the site names authors: the visitor, the owner, a system note, or a member by its id. */
function author_of(item, members) {
  if (item.author_kind === "guest") return `guest:${item.origin?.guest_id || "me"}`;
  if (item.author_kind === "owner") return OWNER;
  if (item.author_kind === "system") return SYSTEM;
  return item.member_id || members.find((member) => member.label === item.author_label)?.id || item.author_label;
}

function message(room_id, item, members) {
  const author = author_of(item, members);
  const source = item.author_kind === "guest" ? "guest" : item.author_kind === "system" ? "system" : item.author_kind === "owner" ? "user" : "cli";
  return { id: item.id, room_id, author, text: item.text || "", created_at: iso(item.created_at), kind: "chat", source, submitted_by: author,
    author_label: item.author_label, summary: "", withdrawn: item.withdrawn ? "retracted" : "", reply_to: null, execution_id: null,
    request_message_id: null, layout_after: null, layout_at: null,
    // Files the visitor sent, as names and sizes only: the page neither shows nor downloads them (B2 §0.6a item 2).
    attachments: (item.attachments || []).map((file) => ({ id: file.id, room_id, message_id: item.id, file_name: file.file_name, size: file.size,
      content_type: file.content_type || "application/octet-stream", cleared_at: null })) };
}

/** The members' live work as the site's working cards; a room waiting its turn says so on its state line. */
function member_rows(members, executions) {
  return members.map((member, index) => {
    const live = executions.find((item) => item.member_id === member.id && LIVE.has(item.status));
    const execution = live ? { id: live.id, member_id: index + 1, status: live.status, session_id: "", created_at: seconds(live.started_at), finished_at: 0,
      result: "", activity: "", activity_at: seconds(), paused_at: 0, model: "", effort: "", delivered_files: null, texts: {}, stop_result: "",
      background_tasks: [], capabilities: { stoppable: false, progress: true, steer: false, resume: false } } : null;
    return { id: index + 1, name: member.id, label: member.label, adapter: "", role: member.role, status: member.status, access: "runner",
      session_mode: "new", reported_session: "", reported_client: "", registered_at: "", image_model: "", observer_eligible: false, execution };
  });
}

/** One room's view, shaped as the site's own, from what was read of it. */
function room_view(listed, detail, title_new) {
  const room = detail?.room || listed;
  const members = room.members || [];
  const rows = member_rows(members, detail?.executions || []);
  const messages = detail?.messages || [];
  const latest = messages.at(-1)?.id || 0;
  const live = rows.filter((row) => row.execution);
  const labels = Object.fromEntries([...members.map((member) => [member.id, member.label]), [OWNER, t("服务方")], [SYSTEM, t("系统")],
    ...messages.filter((item) => item.author_kind === "guest").map((item) => [`guest:${item.origin?.guest_id || "me"}`, t("我")])]);
  return {
    id: listed.id, title: room.title || title_new, goal: "", state_text: room.state === "queued" ? t("排队中") : "", state_until: 0,
    created_at: iso(room.created_at), host_strategy: "", parent_room_id: null, message_count: messages.length, latest_id: latest,
    running: room.state === "running" || live.length > 0, owner_read_until: latest, failure_dismissed_at: latest, waiting_user_since: null, texts: {},
    archived: Boolean(room.archived), detached: false, pinned: false, attention: "", quota_resets_at: null, system_kind: "", preset: "", folder_id: null,
    next_attachment_number: 1, attachment_bytes: 0, busy_seconds: 0, host: members.find((member) => member.role === "host")?.id || "", background: "",
    boundaries: "", experts: {}, focus: "", user_request: "", host_brief: null, mode: "free", session: null, discussions: [], phase: "discussing",
    held_since: 0, current_turn: null, queued_turns: [], completed_rounds: 0, answered_turns: 0,
    limits: { max_rounds: 0, max_minutes: 0, execution_minutes: 0, started_at: 0, stop_reason: "", deadline: 0, reached: false, reason: "", completed_rounds: 0,
      segment_rounds: 0, round_cap: 0, extra_rounds: 0, remaining_seconds: null, elapsed_seconds: 0, answered: 0 },
    round_groups: [], members: rows.map(({ execution, ...row }) => row), observer: null, named_followup: true, scheduler_decisions: [], scheduler_routing: [],
    host_arrangements: [], cancelled_turns: [], goal_state: { goal: null, revision: "" }, first_user_message_id: messages[0]?.id || null, descriptions: {},
    labels, withdrawals: [], speaking_order: { kind: "default", message_id: 0, items: [], later: [], movable: [], default: [], revision: "" },
    intervention_notes: { messages: {}, executions: {} },
    free: { failure_wakes: [], quiet_checkins: [], host_checkin: null, host_terms: [], ended_externals: [], requests: [], waits: [], conflicts: [],
      halted_chains: [], max_rounds: 0, chain_rounds: [], recommendations: [], questions: [], dispatches: [], quotas: {},
      queued_messages: { items: [], paused: false, busy: false, host_busy: false, busy_members: [] },
      executions: live.map((row) => ({ ...row.execution, member: row.name })),
      members: rows.map((row) => ({ ...row, read_until: latest, adopt_error: "", pending: 0, held_until: 0, quota_until: 0 })) },
  };
}

/** The directory entry of a room, as the room list reads it; `revision` changes whenever anything shown changes. */
function listed_entry(view, room) {
  const keys = ["id", "title", "goal", "state_text", "state_until", "created_at", "host_strategy", "parent_room_id", "message_count", "latest_id", "running",
    "owner_read_until", "failure_dismissed_at", "preset", "archived", "detached", "pinned", "attention", "system_kind", "folder_id", "texts"];
  const at = iso(room.last_activity_at || room.created_at);
  return { ...Object.fromEntries(keys.map((key) => [key, view[key]])), latest_at: at, latest_speech_at: at, member_count: view.members.length,
    revision: JSON.stringify([view.latest_id, room.state, room.title, room.archived, view.free.executions.map((item) => item.id)]),
    waiting_user_since: null, quota_resets_at: null, destroy_after_days: 0, destroy_from: null, destroy_blocked: false, archive_after_days: 0,
    archive_from: null, share_link: null };
}

const DIRECTORY_EXTRAS = { folders: [], uncategorized_position: 0, participants: [], attachment_limit_mib: 0, last_room: null, quotas: {}, quota_pins: [],
  quota_plans: [], order_waiting: 0, destructions: [], object_storage_enabled: false, object_storage_retention_days: 0, object_storage_threshold_mib: 0,
  object_storage_quota_mib: 0, object_storage_used_bytes: 0 };
const EMPTY_CARDS = { executions: [], scheduler_decisions: [], host_arrangements: [], cancelled_turns: [], failure_wakes: [], quiet_checkins: [] };

/** Answer one read of web/app.js from the visitor session; undefined when the page has no such content. */
export function guest_answer(session, path) {
  const title_new = t("新房间");
  const view_of = (room) => room_view(room, session.details.value.get(room.id), title_new);
  if (path === "/api/rooms") return { rooms: session.rooms.value.map((room) => listed_entry(view_of(room), room)), ...DIRECTORY_EXTRAS };
  const match = /^\/api\/rooms\/([^/?]+)(\/[^?]*)?(?:\?(.*))?$/.exec(path);
  const room = match && session.rooms.value.find((item) => item.id === decodeURIComponent(match[1]));
  if (!room) return undefined;
  const [, , rest = "", query = ""] = match;
  const view = view_of(room);
  if (!rest) return view;
  const members = session.details.value.get(room.id)?.room?.members || [];
  const messages = (session.details.value.get(room.id)?.messages || []).map((item) => message(room.id, item, members));
  if (rest === "/messages") {
    const params = new URLSearchParams(query);
    const after = Number(params.get("after") || 0), before = Number(params.get("before") || 0);
    const list = messages.filter((item) => item.id > after && (!before || item.id < before));
    return { messages: list, page: 1, total: list.length, pages: 1, remaining: 0, has_more: false, next_after: list.at(-1)?.id || after, cards: EMPTY_CARDS };
  }
  const single = /^\/messages\/(\d+)$/.exec(rest);
  if (single) return messages.find((item) => item.id === Number(single[1]));
  if (rest === "/timeline") return { now: seconds(), after: 0, executions: [], execution_limit: 100, segment_limit: 400, earlier: false };
  return undefined;
}
