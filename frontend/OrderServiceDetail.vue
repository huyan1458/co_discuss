<script setup>
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { adapter_profile } from "../runner/adapters/profiles.mjs";
import ServiceRooms from "./ServiceRooms.vue";
import { renderSVG } from "uqr";
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";
import { check_problem_text, code_state, hire_expert_name, hire_jev_mode, keep_link, load_order_detail, order_command, order_links_state, set_hire_jev } from "./order-links.js";
import { time_ms } from "./external-members.js";
import ConfirmDialog from "./ConfirmDialog.vue";
import LimitPicker, { format_duration } from "./LimitPicker.vue";
import RoomTemplateBar from "./RoomTemplateBar.vue";

const props = defineProps({ linkId: String, loading: Boolean });
const emit = defineEmits(["back", "refresh", "watch-room"]);
const { view, bridge } = inject("discussion");

const CODES_MAX = 50;
const TIMEOUT_DEFAULT = 30;
const TIMEOUT_MAX = 1440;
const CHECK_DELAY_MS = 400;
const FRESH_MS = 4000;
const HOST_CANDIDATES_MAX = 10;
const DEFAULT_MODEL = "__default__";
const PHONE_QUERY = "(max-width: 640px)";
// How long a time code lasts from its first order (§0 "按时间的填写位置"): presets, or custom wheels; the last choice is kept here.
const SPAN_PRESETS = [{ value: 60, label: t("1 小时") }, { value: 180, label: t("3 小时") }, { value: 1440, label: t("1 天") },
  { value: 10080, label: t("7 天") }, { value: 43200, label: t("30 天") }];
// A code's amount (§0.3): presets by the service's billing, or custom; the last choice per billing is kept here. By count
// it is the messages the other side may send, greetings included.
const AMOUNT_PRESETS = { time: SPAN_PRESETS, count: [10, 20, 50, 100].map((value) => ({ value, label: t("{count} 条", { count: value }) })) };
const AMOUNT_DEFAULT = { time: 1440, count: 20 };
const AMOUNT_STORE = "codiscuss-order-code-amount";
const CODE_STATES = { active: ["success", t("可用")], spent: ["neutral", t("已用完")], expired: ["neutral", t("已过期")], invalid: ["neutral", t("已失效")], revoked: ["neutral", t("已作废")] };
const phone_media = window.matchMedia(PHONE_QUERY);
const phone = ref(phone_media.matches);
const track_phone = (event) => { phone.value = event.matches; };
phone_media.addEventListener("change", track_phone);
onBeforeUnmount(() => phone_media.removeEventListener("change", track_phone));

const busy = ref(new Set());
const tab = ref("config");
const links = computed(() => order_links_state.links || []);
const link_of = (link_id) => links.value.find((link) => link.link_id === link_id) || null;
const link = computed(() => link_of(props.linkId));
const expert = computed(() => hire_expert_name(link.value));
// "进房" lends one expert into the borrower's own room: under its codes it lists the leases, with no way into that room.
const hiring = computed(() => link.value?.channel === "hire");
const jev_modes = { record: t("只记录"), block: t("拦截"), off: t("关闭监测") };
// Settings first; the codes share one tab with what they opened (#36814): the rooms, or for a lent expert its leases.
const tabs = computed(() => ({ config: t("服务配置"), codes: hiring.value ? t("使用码与借出") : t("使用码与房间") }));
const PURPOSES = [{ value: "personal", label: t("个人码") }, { value: "distribution", label: t("分发码（不限）") }];
const LEASE_STATES = { reserved: ["warning", t("留位中")], active: ["success", t("借出中")], ended: ["neutral", t("已结束")] };
// Why a lease ended, as the computer records it (runner/order_links.mjs); an unknown reason shows as written.
const LEASE_REASONS = { expired: t("到期或未签到"), released: t("已释放"), activation_failed: t("签到失败"), removed: t("被房主移除"),
  left: t("专家退出"), limit: t("上限触顶"), daily_limit: t("今日额度已用完"), heartbeat: t("连接中断") };
const leases = computed(() => link.value?.leases || []);
const lent = computed(() => leases.value.filter((lease) => lease.state === "reserved" || lease.state === "active").length);

function stored_amounts() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(AMOUNT_STORE) || "null"); } catch { /* Nothing kept in this browser. */ }
  const read = (mode) => {
    const item = saved?.[mode], value = Number(item?.value);
    const preset = AMOUNT_PRESETS[mode].some((entry) => entry.value === value);
    return value >= 1 ? { choice: item.choice !== "custom" && preset ? value : "custom", value } : { choice: AMOUNT_DEFAULT[mode], value: AMOUNT_DEFAULT[mode] };
  };
  return { time: read("time"), count: read("count") };
}
const amounts = ref(stored_amounts());
const key_form = ref({ count: 1, days: 30, note: "", purpose: "personal" });
const key_open = ref(false);
const key_more = ref(false);
// The codes just made: on top, lit for a moment, and copyable together when there are several.
const fresh = ref([]);
const fresh_lit = ref(false);
let fresh_timer = null;
const qr_open = ref(false);
const revoking_link = ref(null);
const revoking_code = ref(null);
const unusable_open = ref(false);

function keep_amounts() {
  try { localStorage.setItem(AMOUNT_STORE, JSON.stringify(amounts.value)); } catch { /* Private mode. */ }
}
const codes_of = (link_id) => (order_links_state.codes || []).filter((code) => code.link_id === link_id);
const code_of = (code_id) => (order_links_state.codes || []).find((code) => code.code_id === code_id) || null;
// The service's codes, newest first as listed (a code just made is on top): usable ones, then the rest folded.
const code_groups = computed(() => {
  const codes = codes_of(props.linkId).sort((a, b) => Number(fresh.value.includes(b.code_id)) - Number(fresh.value.includes(a.code_id)));
  return [{ key: "usable", codes: codes.filter((code) => code_state(code) === "active") },
    { key: "unusable", codes: codes.filter((code) => code_state(code) !== "active"), folding: true }];
});

const rooms = computed(() => (order_links_state.rooms || []).filter(room => room.link_id === props.linkId));
const code_rooms = (code_id) => rooms.value.filter(room => room.code_id === code_id);
// The overview tiles above the tabs: usable codes, rooms (with those working now), billing and the workflow in use.
const usable_codes = computed(() => order_links_state.codes ? codes_of(props.linkId).filter((code) => code_state(code) === "active").length : link.value?.codes ?? 0);
const working_rooms = computed(() => rooms.value.filter((room) => room.state === "working" || room.state === "queued").length);
// Rooms and leases hang under the code that opened them (#36896); any whose code is not listed are shown apart, not dropped.
const code_leases = (code_id) => leases.value.filter((lease) => lease.code_id === code_id);
const listed_code = (code_id) => codes_of(props.linkId).some((code) => code.code_id === code_id);
const stray_rooms = computed(() => order_links_state.codes ? rooms.value.filter((room) => !listed_code(room.code_id)) : []);
const stray_leases = computed(() => order_links_state.codes ? leases.value.filter((lease) => !listed_code(lease.code_id)) : []);
const group_rooms = (group) => group.codes.reduce((total, code) => total + code_rooms(code.code_id).length, 0);

// ---- Changing a listed service in place (#35146, #35557): no read/edit modes; each field saves on its own ----
// Text fields save when they lose focus, the timeout when its popover closes, a new template once its check passes.
const TEXT_FIELDS = ["title", "intro", "contact", "brief"];
const draft = ref(null);
let saved = null;
const template_check = ref(null);
const template_checking = ref(false);
let template_timer = null, template_serial = 0;
function clean_host_candidates(list) {
  return (Array.isArray(list) ? list : []).filter((item) => item?.platform && item?.adapter).map((item) => ({
    platform: item.platform,
    adapter: item.adapter,
    ...(item.model ? { model: item.model } : {}),
    ...(item.effort ? { effort: item.effort } : {}),
    ...(item.service_tier ? { service_tier: item.service_tier } : {}),
  }));
}
function health_platform_label(item) {
  const raw = item.member || item.adapter || "";
  const platform = bridge.platform_of?.(raw) || raw;
  return bridge.default_name?.(platform) || platform;
}
function health_reason_label(item) {
  return {
    software_disabled: t("已停用"),
    unconfigured: t("未配置"),
    model_unavailable: item.model ? t("模型 {model} 不可用", { model: item.model }) : t("模型不可用"),
    quota_exhausted: t("额度已用完"),
  }[item.reason] || item.reason || t("不可用");
}
const health_summary = computed(() => {
  const current = link.value;
  const health = current?.health;
  const reasons = health?.reasons || [];
  if (!reasons.length) return "";
  if (current.channel === "hire") {
    const first = reasons[0];
    return t("专家（{platform}）{reason}，暂不可借用。", { platform: health_platform_label(first), reason: health_reason_label(first) });
  }
  const host_item = reasons.find((item) => item.role === "host");
  const cand_items = reasons.filter((item) => item.role === "host_candidate");
  const other_items = reasons.filter((item) => item.role !== "host" && item.role !== "host_candidate");
  const by_reason = new Map();
  for (const item of other_items) {
    const platform = health_platform_label(item);
    const reason = health_reason_label(item);
    const bucket = by_reason.get(reason) || new Map();
    bucket.set(platform, (bucket.get(platform) || 0) + 1);
    by_reason.set(reason, bucket);
  }
  const other_parts = [...by_reason.entries()].map(([reason, platforms]) => {
    const names = [...platforms.entries()].map(([platform, count]) => count > 1
      ? t("{platform}×{count}", { platform, count })
      : platform).join(t("、"));
    return t("{items} {reason}", { items: names, reason });
  });
  const clauses = [];
  if (host_item) {
    const host_params = { platform: health_platform_label(host_item), reason: health_reason_label(host_item) };
    clauses.push(health.status === "unavailable"
      ? t("主持人 {platform} {reason}，无备选", host_params)
      : t("主主持 {platform} {reason}，已切备选", host_params));
  }
  if (other_parts.length) {
    const items = other_parts.join(t("、"));
    clauses.push(clauses.length ? t("另有 {items}", { items }) : t("成员 {items}", { items }));
  }
  if (cand_items.length && health.status !== "unavailable") {
    clauses.push(t("另有 {count} 个备选不可用", { count: cand_items.length }));
  }
  const main = clauses.join(t("；"));
  const tip = (host_item || health.status === "unavailable")
    ? t("可在下方添加备选。")
    : "";
  return tip ? t("{summary}。{tip}", { summary: main, tip }) : main;
});
const candidate_platforms = computed(() => {
  const profiles = view.value.launch.profiles || {};
  return Object.keys(bridge.launch_clients).filter((platform) => {
    if (!bridge.platform_configured(platform)) return false;
    const adapter = profiles[platform]?.adapter;
    const facts = adapter_profile(adapter);
    return Boolean(facts && ["cli", "api"].includes(facts.kind));
  }).map((platform) => ({ label: bridge.default_name(platform), value: platform, adapter: profiles[platform]?.adapter || "" }));
});
function candidate_platform_items(current_platform) {
  const list = [...candidate_platforms.value];
  if (current_platform && !list.some((item) => item.value === current_platform)) {
    list.push({ label: `${bridge.default_name(current_platform)}${bridge.platform_disabled?.(current_platform) ? t("（已停用）") : t("（本机未配置）")}`, value: current_platform, disabled: true });
  }
  return list;
}
function candidate_models(item) {
  const profile = { ...view.value.launch.profiles?.[item.platform], adapter: item.adapter, model: item.model || "", effort: item.effort || "", service_tier: item.service_tier || "" };
  return bridge.launch_model_state(item.platform, view.value.launch, profile, true);
}
function candidate_typed_model(item) { return !adapter_profile(item.adapter)?.models; }
function add_host_candidate() {
  if (!draft.value || draft.value.host_candidates.length >= HOST_CANDIDATES_MAX || !candidate_platforms.value.length) return;
  const used = new Set(draft.value.host_candidates.map((item) => item.platform));
  const pick = candidate_platforms.value.find((item) => !used.has(item.value)) || candidate_platforms.value[0];
  draft.value.host_candidates = [...draft.value.host_candidates, { platform: pick.value, adapter: pick.adapter, model: "", effort: "", service_tier: "" }];
  bridge.load_launch_models?.(pick.value);
}
function update_host_candidate_platform(index, platform) {
  if (!draft.value) return;
  const adapter = view.value.launch.profiles?.[platform]?.adapter || "";
  draft.value.host_candidates = draft.value.host_candidates.map((item, i) => i === index ? { platform, adapter, model: "", effort: "", service_tier: "" } : item);
  bridge.load_launch_models?.(platform);
}
function update_host_candidate_model(index, value) {
  if (!draft.value) return;
  const model = value === DEFAULT_MODEL ? "" : String(value || "").trim();
  draft.value.host_candidates = draft.value.host_candidates.map((item, i) => i === index ? { ...item, model } : item);
}
function move_host_candidate(index, step) {
  if (!draft.value) return;
  const target = index + step;
  if (target < 0 || target >= draft.value.host_candidates.length) return;
  const list = [...draft.value.host_candidates];
  list.splice(target, 0, ...list.splice(index, 1));
  draft.value.host_candidates = list;
}
function remove_host_candidate(index) {
  if (!draft.value) return;
  draft.value.host_candidates = draft.value.host_candidates.filter((_, i) => i !== index);
}
function saved_values(current) {
  if (!current) return null;
  const { title, intro, contact, brief, template_id, delivery, host_candidates } = current;
  return { title: title || "", intro: intro || "", contact: contact || "", brief: brief || "", template_id: template_id || "",
    timeout_minutes: delivery?.timeout_minutes || TIMEOUT_DEFAULT,
    host_candidates: clean_host_candidates(host_candidates) };
}
// A refresh or a save updates only the fields the owner is not in the middle of changing.
watch(link, (current) => {
  const next = saved_values(current);
  if (!next) return;
  if (!draft.value || draft.value.link_id !== current.link_id) draft.value = { link_id: current.link_id, ...next, host_candidates: next.host_candidates.map((item) => ({ ...item })) };
  else for (const key of Object.keys(next)) {
    if (key === "host_candidates") {
      if (JSON.stringify(clean_host_candidates(draft.value.host_candidates)) === JSON.stringify(saved.host_candidates)) {
        draft.value.host_candidates = next.host_candidates.map((item) => ({ ...item }));
      }
    } else if (String(draft.value[key]) === String(saved[key])) draft.value[key] = next[key];
  }
  saved = next;
}, { immediate: true });
const template_changed = computed(() => Boolean(draft.value?.template_id) && draft.value.template_id !== link.value?.template_id);
const candidates_changed = computed(() => !hiring.value && Boolean(draft.value) && JSON.stringify(clean_host_candidates(draft.value.host_candidates)) !== JSON.stringify(saved?.host_candidates || []));
const setup_changed = computed(() => template_changed.value || candidates_changed.value);
// While a new template is picked, the workflow row shows what that template brings; otherwise the service's own.
const shown_workflow = computed(() => {
  if (!template_changed.value) return link.value?.workflow || t("不用");
  const template = (view.value.launch.room_templates || []).find((item) => item.id === draft.value.template_id);
  return template?.workflow ? template.workflow.label || template.workflow.id : t("不用");
});
const LOCKED_REASON = t("改了会让已发出的使用码对不上，请下架后重新上架");
onBeforeUnmount(() => { template_serial++; clearTimeout(template_timer); });
async function check_template() {
  const serial = ++template_serial;
  template_checking.value = true;
  try {
    const payload = {
      link_id: props.linkId,
      ...(template_changed.value ? { template_id: draft.value.template_id } : {}),
      ...(candidates_changed.value ? { host_candidates: clean_host_candidates(draft.value.host_candidates) } : {}),
    };
    const result = await order_command(bridge, "order-link-update-check", "", payload);
    if (serial !== template_serial) return;
    template_check.value = result;
    if (result.ready) save_field("template_id");
  } catch (failure) { if (serial === template_serial) { template_check.value = null; bridge.notify("error", failure.message); } }
  finally { if (serial === template_serial) template_checking.value = false; }
}
watch(() => [draft.value?.template_id, JSON.stringify(clean_host_candidates(draft.value?.host_candidates))], () => {
  template_serial++;
  clearTimeout(template_timer);
  template_check.value = null;
  template_checking.value = false;
  if (!setup_changed.value) return;
  template_checking.value = true;
  template_timer = setTimeout(check_template, CHECK_DELAY_MS);
});
const template_problems = computed(() => (template_check.value?.checks || []).filter((item) => !item.ok).flatMap((item) => item.problems || []).map(check_problem_text));
/** Save one field if it differs from the service; on failure only that field goes back. */
function save_field(key) {
  const current = link.value, next = draft.value;
  if (!current || !next) return;
  let changes;
  if (TEXT_FIELDS.includes(key)) {
    const value = key === "title" ? next.title.trim() : next[key];
    if (key === "title" && !value) { bridge.notify("warning", t("请填写服务名称")); next.title = saved.title; return; }
    if (value === saved[key]) return;
    changes = { [key]: value };
  } else if (key === "timeout_minutes") {
    const minutes = Math.min(TIMEOUT_MAX, Math.max(1, Math.round(Number(next.timeout_minutes) || TIMEOUT_DEFAULT)));
    next.timeout_minutes = minutes;
    if (minutes === saved.timeout_minutes) return;
    changes = { timeout_minutes: minutes };
  } else {
    if (!setup_changed.value || !template_check.value?.ready) return;
    changes = {
      ...(template_changed.value ? { template_id: next.template_id } : {}),
      ...(candidates_changed.value ? { host_candidates: clean_host_candidates(next.host_candidates) } : {}),
      revision: template_check.value.revision,
    };
  }
  return run(`edit:${key}`, async () => {
    try {
      const result = await order_command(bridge, "order-link-update", "", { link_id: current.link_id, ...changes });
      keep_link(result.link);
      bridge.notify("info", t("服务配置已更新，链接和使用码不变"));
    } catch (failure) {
      if (draft.value?.link_id === current.link_id && key !== "template_id") draft.value[key] = saved[key];
      throw failure;
    }
  });
}

/** Run one owner action under its own busy key. */
async function run(key, work) {
  if (busy.value.has(key)) return;
  busy.value.add(key);
  try { return await work(); }
  catch (failure) {
    bridge.notify("error", failure.message);
    if (["setup_changed", "not_ready", "turn_changed"].includes(failure.code)) {
      emit("refresh");
      if (key === "edit:template_id" && setup_changed.value) check_template();
    }
  } finally { busy.value.delete(key); }
}
function set_link_state(target, action) {
  return run(`link:${target.link_id}`, async () => {
    const result = await order_command(bridge, `order-link-${action}`, "", { link_id: target.link_id });
    keep_link(result.link);
    bridge.notify("info", { pause: t("服务已暂停：不能新开房间，已开的房间对方只能看不能发"), resume: t("服务已恢复"), revoke: t("服务已下架") }[action]);
  });
}

// "单任务最长" opens the shared wheels in a small popover under its value. The wheels only update the draft while they
// turn; closing the popover (outside, the value, Esc or its close button) settles them and saves once.
const timeout_open = ref(false);
let timeout_picker = null;
function set_timeout_open(open) {
  if (!open && timeout_open.value) {
    timeout_picker?.settle();
    save_field("timeout_minutes");
  }
  timeout_open.value = open;
}
watch([tab, () => props.linkId], () => set_timeout_open(false), { flush: "sync" });

function change_jev(target, mode) {
  if (mode === hire_jev_mode(target)) return;
  return run(`jev:${target.link_id}`, () => set_hire_jev(bridge, target.link_id, mode));
}

// ---- Access codes, handed out by what the service bills: a number of messages, or a time of use from the first message ----
const span_text = (minutes) => format_duration(minutes, { days: true });
let span_picker = null;
const settle_span = () => span_picker?.settle();
const key_by_time = computed(() => link.value?.delivery?.mode === "time");
const amount = computed(() => amounts.value[key_by_time.value ? "time" : "count"]);
const amount_text = computed(() => key_by_time.value ? span_text(amount.value.value) : t("{count} 条", { count: amount.value.value }));
const key_result = computed(() => hiring.value
  ? key_form.value.purpose === "distribution"
    ? t("{count} 个分发码，只用于分发，不能直接借用，{days} 天内有效", { count: key_form.value.count || 0, days: key_form.value.days || 0 })
    : t("{count} 个个人码，每个借用一次，{days} 天内有效", { count: key_form.value.count || 0, days: key_form.value.days || 0 })
  : key_by_time.value
  ? t("{count} 个码，对方 {days} 天内开始用，可用 {span}", { count: key_form.value.count || 0, days: key_form.value.days || 0, span: amount_text.value })
  : t("{count} 个码，每个 {amount}，{days} 天内有效", { count: key_form.value.count || 0, days: key_form.value.days || 0, amount: amount_text.value }));
function pick_amount(choice) {
  settle_span();
  amount.value.choice = choice;
  if (choice !== "custom") amount.value.value = choice;
  keep_amounts();
  if (choice === "custom") reveal(".order-span-wheel, .order-key-custom");
}
// Bring a part of the form just opened (the custom amount, the "更多" fields) into its scrolling area.
function reveal(selector) {
  nextTick(() => page.value?.querySelector(selector)?.scrollIntoView({ block: "nearest" }));
}
function toggle_key_more() {
  key_more.value = !key_more.value;
  if (key_more.value) reveal(".order-key-extra");
}
function set_amount(value) {
  amount.value.value = Math.max(1, Math.round(Number(value) || 1));
  keep_amounts();
}
const page = ref(null);
function close_key_form() {
  key_open.value = false;
  key_more.value = false;
  if (tab.value === "codes" && page.value) page.value.scrollTop = 0;
}
function create_codes() {
  settle_span();
  return run("codes", async () => {
    const { count, days, note, purpose } = key_form.value;
    const terms = hiring.value ? { purpose } : key_by_time.value ? { minutes: amount.value.value } : { credits: amount.value.value };
    const result = await order_command(bridge, "order-key-create", "", { link_id: props.linkId, count, days, note, ...terms });
    const created = result.codes || [];
    const ids = new Set(created.map(code => code.code_id));
    order_links_state.codes = [...created, ...(order_links_state.codes || []).filter(code => !ids.has(code.code_id))];
    load_order_detail(bridge).catch(failure => bridge.notify("error", failure.message));
    close_key_form();
    fresh.value = [...ids];
    clearTimeout(fresh_timer);
    fresh_timer = setTimeout(() => { fresh_lit.value = false; }, FRESH_MS);
    fresh_lit.value = true;
    bridge.notify("info", t("已生成 {count} 个使用码", { count: fresh.value.length }));
  });
}
onBeforeUnmount(() => clearTimeout(fresh_timer));
const fresh_codes = computed(() => fresh.value.map(code_of).filter(Boolean));
function copy_fresh() {
  copy(fresh_codes.value.map(link_with_code).join("\n"), t("已复制 {count} 个链接和使用码", { count: fresh_codes.value.length }));
}
function revoke_code(code) {
  return run(`code:${code.code_id}`, async () => {
    await order_command(bridge, "order-key-revoke", "", { code_id: code.code_id });
    await load_order_detail(bridge);
    bridge.notify("info", t("使用码已作废"));
  });
}
async function copy(text, message) {
  try { await navigator.clipboard.writeText(text); bridge.notify("info", message); }
  catch { bridge.notify("error", t("复制失败，请手动选中后复制")); }
}
// Codes made before the plain code was kept show only their last 4 characters and cannot be copied.
const copy_reason = (code) => !code.code ? t("这个码生成得早，只存了末 4 位，不能复制") : "";
// One address that opens the service with the code filled in (`#code=`, read and cleared by the page); the visitor still presses "开始".
const link_with_code = (code) => `${link_of(code.link_id)?.url || ""}#code=${encodeURIComponent(code.code)}`;
const mode_text = (delivery) => delivery?.mode === "time" ? t("按时间") : t("按条数");
const time_text = (value) => value ? format_datetime(time_ms(value), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
function code_terms_text(code) {
  if (code.purpose === "distribution") return t("不限 · 只用于分发，不能直接借用 · {time} 到期", { time: time_text(code.expires_at) });
  if (code.purpose === "personal") return t("借用一次 · {time} 到期", { time: time_text(code.expires_at) });
  if (code.mode !== "time") return t("剩余 {left}/{total} 条 · {time} 到期 · 最近使用 {used}", { left: code.remaining, total: code.credits, time: time_text(code.expires_at), used: time_text(code.last_used_at) });
  if (!code.started_at) return t("可用 {span}，还没开始用，须在 {time} 前开始", { span: span_text(code.minutes), time: time_text(code.expires_at) });
  return t("可用 {span}，{time} 结束 · 最近使用 {used}", { span: span_text(code.minutes), time: time_text(code.expires_at), used: time_text(code.last_used_at) });
}
const qr_svg = computed(() => qr_open.value && link.value?.url ? renderSVG(link.value.url, { border: 1 }) : "");
const hire_text = (hire) => t("借出专家：同时 {capacity} 份 · 每份最长 {minutes} 分钟 · 每份 {answers} 次回答", { capacity: hire?.capacity ?? 0, minutes: hire?.minutes ?? 0, answers: hire?.answers ?? 0 });
const lease_reason = (lease) => lease.reason ? LEASE_REASONS[lease.reason] || lease.reason : "";
function lease_text(lease) {
  if (lease.state === "ended") return t("{start} 开始 · {end} 结束 · {reason}", { start: time_text(lease.created_at), end: time_text(lease.ended_at), reason: lease_reason(lease) || t("原因未知") });
  return t("{start} 开始 · {end} 到期", { start: time_text(lease.created_at), end: time_text(lease.deadline) });
}
</script>

<template>
  <section v-if="link" class="order-detail-page">
    <div class="order-detail-bar">
      <UButton class="service-back" icon="i-lucide-arrow-left" size="sm" color="neutral" variant="ghost" :aria-label="t('返回服务列表')" @click="emit('back')" />
      <h2 class="order-detail-name" :title="link.title">{{ link.title }}</h2>
      <UBadge v-if="link.health?.status === 'degraded'" class="shrink-0 whitespace-nowrap" size="sm" variant="soft" color="warning" :title="health_summary">{{ t("降级运行") }}</UBadge>
      <UBadge v-else-if="link.health?.status === 'unavailable'" class="shrink-0 whitespace-nowrap order-health-badge is-unavailable" size="sm" variant="soft" color="warning" :title="health_summary">{{ t("异常需处理") }}</UBadge>
      <UBadge class="shrink-0 whitespace-nowrap" size="sm" variant="soft" :color="link.state === 'paused' ? 'neutral' : 'success'">{{ link.state === "paused" ? t("已暂停") : t("服务中") }}</UBadge>
      <div class="order-detail-tools">
        <UButton size="sm" color="neutral" variant="soft" :icon="link.state === 'paused' ? 'i-lucide-play' : 'i-lucide-pause'" :label="phone ? undefined : link.state === 'paused' ? t('恢复') : t('暂停')"
          :aria-label="link.state === 'paused' ? t('恢复服务') : t('暂停服务')" :title="link.state === 'paused' ? t('恢复服务') : t('暂停服务')"
          :loading="busy.has(`link:${link.link_id}`)" @click="set_link_state(link, link.state === 'paused' ? 'resume' : 'pause')" />
        <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-link-2-off" :label="phone ? undefined : t('下架')" :aria-label="t('下架')" :title="t('下架')" :disabled="busy.has(`link:${link.link_id}`)" @click="revoking_link = link" />
        <UButton icon="i-lucide-refresh-cw" size="sm" color="neutral" variant="ghost" :loading="loading" :aria-label="t('刷新')" :title="t('刷新')" @click="emit('refresh')" />
      </div>
    </div>
    <div class="order-link-url">
      <input :value="link.url || ''" readonly :aria-label="t('公开链接')" @focus="$event.target.select()" />
      <UButton icon="i-lucide-copy" size="xs" color="neutral" variant="soft" :aria-label="t('复制链接')" :title="t('复制链接')" :disabled="!link.url" @click="copy(link.url, t('已复制链接'))" />
      <UPopover v-model:open="qr_open" :content="{ align: 'end' }">
        <UButton icon="i-lucide-qr-code" size="xs" color="neutral" variant="soft" :aria-label="t('二维码')" :title="t('二维码')" :disabled="!link.url" />
        <template #content>
          <div v-if="qr_svg" class="order-link-qr" role="img" :aria-label="t('链接二维码')" v-html="qr_svg" />
        </template>
      </UPopover>
      <UButton icon="i-lucide-external-link" size="xs" color="neutral" variant="soft" :aria-label="t('自己试试')" :title="t('自己试试')" :disabled="!link.url" :to="link.url || undefined" target="_blank" rel="noopener noreferrer" />
    </div>
    <small v-if="hiring" class="order-manage-meta">{{ t("专家 {template}", { template: expert }) }} · {{ hire_text(link.hire) }}</small>
    <div v-else class="service-tiles">
      <div><span>{{ t("可用使用码") }}</span><strong>{{ usable_codes }}</strong><small>{{ t("共 {count} 个", { count: codes_of(linkId).length }) }}</small></div>
      <div><span>{{ t("服务房间") }}</span><strong>{{ order_links_state.rooms ? rooms.length : link.rooms ?? 0 }}</strong><small>{{ t("{count} 间工作中", { count: working_rooms }) }}</small></div>
      <div><span>{{ t("计费方式") }}</span><strong>{{ mode_text(link.delivery) }}</strong><small>{{ t("单任务最长 {limit}", { limit: span_text(link.delivery?.timeout_minutes || TIMEOUT_DEFAULT) }) }}</small></div>
      <div><span>{{ t("工作流") }}</span><strong :title="link.workflow || t('不用')">{{ link.workflow || t("不用") }}</strong><small :title="link.template_name || t('默认')">{{ t("模板 {template}", { template: link.template_name || t("默认") }) }}</small></div>
    </div>
    <nav class="service-tabs">
      <button v-for="(label, id) in tabs" :key="id" type="button" :aria-pressed="tab === id" @click="tab = id">{{ label }}</button>
    </nav>
    <div :key="tab" ref="page" class="order-detail-panel">
      <p v-if="link.health?.status && link.health.status !== 'ok' && health_summary" class="order-health-banner" :class="`is-${link.health.status}`" role="status">
        <UIcon name="i-lucide-triangle-alert" /><span>{{ health_summary }}</span>
      </p>
      <template v-if="tab === 'codes'">
        <div class="order-key-bar">
          <UButton size="sm" color="primary" variant="soft" :icon="key_open ? 'i-lucide-minus' : 'i-lucide-plus'" :label="t('生成使用码')"
            :aria-expanded="key_open" @click="key_open ? close_key_form() : key_open = true" />
        </div>
        <p v-if="hiring" class="order-manage-meta">{{ t("占用 {busy}/{capacity} · 借出的专家在对方电脑的房间里工作，这里不提供进入入口。", { busy: lent, capacity: link.hire?.capacity ?? 0 }) }}</p>
        <form v-if="key_open" class="order-key-new" @submit.prevent="create_codes" @keydown.esc.stop="close_key_form">
          <div class="order-key-fields">
            <div class="order-key-main">
              <label class="order-link-field">{{ t("给谁") }}<UInput v-model="key_form.note" :maxlength="80" :placeholder="t('可不填')" /></label>
              <div v-if="hiring" class="order-link-field">{{ t("码的用途") }}
                <div class="order-new-choices" role="radiogroup" :aria-label="t('码的用途')">
                  <UButton v-for="item in PURPOSES" :key="item.value" size="sm" color="neutral" :variant="key_form.purpose === item.value ? 'solid' : 'outline'" :label="item.label"
                    role="radio" :aria-checked="key_form.purpose === item.value" @click="key_form.purpose = item.value" />
                </div>
                <!-- Both notes share one cell, the other hidden, so switching purpose never moves 生成 and 取消 (#34524 item 4). -->
                <small class="order-new-hint order-purpose-hint">
                  <span :class="{ 'is-hidden': key_form.purpose !== 'distribution' }">{{ t("分发码只用于分发，不能直接借用：交给分发方，由它替每个人生成个人码。") }}</span>
                  <span :class="{ 'is-hidden': key_form.purpose === 'distribution' }">{{ t("个人码直接发给对方，借用一次，时长和次数按服务的上限。") }}</span>
                </small>
              </div>
              <div v-else class="order-link-field">{{ key_by_time ? t("可用时长") : t("每个几条") }}
                <div class="order-new-choices" role="radiogroup" :aria-label="key_by_time ? t('可用时长') : t('每个几条')">
                  <UButton v-for="preset in AMOUNT_PRESETS[key_by_time ? 'time' : 'count']" :key="preset.value" size="sm" color="neutral" :variant="amount.choice === preset.value ? 'solid' : 'outline'" :label="preset.label"
                    role="radio" :aria-checked="amount.choice === preset.value" @click="pick_amount(preset.value)" />
                  <UButton size="sm" color="neutral" :variant="amount.choice === 'custom' ? 'solid' : 'outline'" icon="i-lucide-sliders-horizontal" :label="t('自定义')"
                    role="radio" :aria-checked="amount.choice === 'custom'" @click="pick_amount('custom')" />
                </div>
              </div>
            </div>
            <div v-if="!hiring && amount.choice === 'custom' && key_by_time" class="order-span-wheel">
              <LimitPicker :ref="(picker) => { span_picker = picker; }" inline :duration="amount.value" duration-days :duration-label="t('可用时长')" @update:duration="set_amount" />
            </div>
            <label v-else-if="!hiring && amount.choice === 'custom'" class="order-link-field order-key-custom">{{ t("自定义条数") }}
              <UInput :model-value="amount.value" type="number" :min="1" @update:model-value="set_amount"><template #trailing><span class="order-days-unit">{{ t("条") }}</span></template></UInput>
            </label>
            <button type="button" class="order-key-more" :aria-expanded="key_more" @click="toggle_key_more">
              <UIcon :name="key_more ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />{{ t("更多") }}
            </button>
            <div v-if="key_more" class="order-key-extra">
              <label class="order-link-field">{{ t("生成几个") }}<UInput v-model.number="key_form.count" type="number" :min="1" :max="CODES_MAX" /></label>
              <label class="order-link-field">{{ t("激活期限") }}<UInput v-model.number="key_form.days" type="number" :min="1"><template #trailing><span class="order-days-unit">{{ t("天内") }}</span></template></UInput></label>
            </div>
          </div>
          <div class="order-key-submit">
            <UButton type="submit" size="sm" color="primary" icon="i-lucide-key-round" :label="t('生成')" :loading="busy.has('codes')" />
            <UButton type="button" size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="close_key_form()" />
            <small class="order-new-hint">{{ key_result }}</small>
          </div>
        </form>
        <div v-if="fresh_codes.length > 1" class="order-key-fresh">
          <small>{{ t("刚生成 {count} 个使用码", { count: fresh_codes.length }) }}</small>
          <UButton size="xs" color="primary" variant="soft" icon="i-lucide-copy" :label="t('复制全部')" :disabled="!link.url" @click="copy_fresh" />
        </div>
        <p v-if="!codes_of(linkId).length" class="order-link-empty">{{ !order_links_state.codes ? t("正在读取…") : t("还没有使用码。") }}</p>
        <template v-for="group in code_groups" :key="group.key">
          <button v-if="group.folding && group.codes.length" type="button" class="order-key-more" :aria-expanded="unusable_open" @click="unusable_open = !unusable_open">
            <UIcon :name="unusable_open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />{{ !hiring && group_rooms(group) ? t("不可用 {count} · {rooms} 间房", { count: group.codes.length, rooms: group_rooms(group) }) : t("不可用 {count}", { count: group.codes.length }) }}
          </button>
          <ul v-if="!group.folding || unusable_open" class="order-link-list">
            <li v-for="code in group.codes" :key="code.code_id" class="order-link-item">
              <div class="order-link-row" :class="{ 'is-fresh': fresh_lit && fresh.includes(code.code_id) }">
                <div class="order-link-row-main">
                  <strong v-if="hiring">{{ code.note || t("未备注") }}<UBadge size="sm" variant="soft" :color="code.purpose === 'distribution' ? 'info' : 'neutral'">{{ code.purpose === "distribution" ? t("分发码") : t("个人码") }}</UBadge><UBadge size="sm" variant="soft" :color="CODE_STATES[code_state(code)]?.[0] || 'neutral'">{{ CODE_STATES[code_state(code)]?.[1] || code.state }}</UBadge></strong>
                  <strong v-else>{{ code.note || t("未备注") }}<UBadge size="sm" variant="soft" :color="CODE_STATES[code_state(code)]?.[0] || 'neutral'">{{ CODE_STATES[code_state(code)]?.[1] || code.state }}</UBadge></strong>
                  <small>
                    <button v-if="code.code" type="button" class="order-link-code" :title="t('复制使用码')"
                      @click.stop="copy(code.code, t('已复制使用码'))">{{ code.code }}</button>
                    <span v-else :title="copy_reason(code)">…{{ code.tail }}</span>
                    <template v-if="!hiring && order_links_state.rooms"> · {{ t("{count} 间房", { count: code_rooms(code.code_id).length }) }}</template>
                  </small>
                  <small>{{ code_terms_text(code) }}</small>
                </div>
                <span v-if="code.state !== 'invalid' && code.state !== 'revoked'" class="order-link-copy" :title="copy_reason(code)"><UButton size="xs" color="primary" variant="soft" icon="i-lucide-send" :label="t('复制链接加码')" :disabled="!code.code || !link.url" @click="copy(link_with_code(code), t('已复制链接和使用码'))" /></span>
                <UButton v-if="code.state !== 'invalid'" size="xs" color="neutral" variant="ghost" icon="i-lucide-ban" :aria-label="t('作废使用码')" :title="code.state === 'revoked' ? t('已作废') : t('作废使用码')" :disabled="code.state === 'revoked' || busy.has(`code:${code.code_id}`)" @click="revoking_code = code" />
              </div>
              <!-- What the code opened, indented under it; a code with nothing opened adds no row. -->
              <ul v-if="hiring && code_leases(code.code_id).length" class="code-children code-leases">
                <li v-for="lease in code_leases(code.code_id)" :key="lease.lease_id">
                  <UBadge size="sm" variant="soft" :color="LEASE_STATES[lease.state]?.[0] || 'neutral'">{{ LEASE_STATES[lease.state]?.[1] || lease.state }}</UBadge>
                  <small>{{ lease_text(lease) }}</small>
                </li>
              </ul>
              <ServiceRooms v-else-if="!hiring && code_rooms(code.code_id).length" class="code-children" :rooms="code_rooms(code.code_id)" @watch-room="emit('watch-room', $event)" />
            </li>
          </ul>
        </template>
        <section v-if="stray_leases.length" class="service-rooms-section">
          <header class="service-section-title"><h3>{{ t("其他借出记录") }}</h3><small>{{ t("对应的使用码不在列表中") }}</small></header>
          <ul class="code-children code-leases">
            <li v-for="lease in stray_leases" :key="lease.lease_id">
              <UBadge size="sm" variant="soft" :color="LEASE_STATES[lease.state]?.[0] || 'neutral'">{{ LEASE_STATES[lease.state]?.[1] || lease.state }}</UBadge>
              <small>{{ lease_text(lease) }}</small>
            </li>
          </ul>
        </section>
        <section v-if="stray_rooms.length" class="service-rooms-section">
          <header class="service-section-title"><h3>{{ t("其他房间") }}</h3><small>{{ t("对应的使用码不在列表中") }}</small></header>
          <ServiceRooms :rooms="stray_rooms" show-code @watch-room="emit('watch-room', $event)" />
        </section>
      </template>
      <dl v-else-if="hiring" class="service-config config-group">
        <dt>{{ t("专家") }}</dt><dd>{{ expert }}</dd>
        <dt>{{ t("只读资料目录") }}</dt><dd>{{ (link.hire?.lender_read_roots || []).join("\n") || t("无") }}</dd>
        <dt>{{ t("联网") }}</dt><dd>{{ link.hire?.public_web ? t("允许（只访问公网）") : t("关闭") }}</dd>
        <dt>{{ t("Jev 风险监测") }}</dt>
        <dd class="jev-settings">
          <div role="group" :aria-label="t('Jev 风险监测')" class="order-new-choices">
            <UButton v-for="(label, mode) in jev_modes" :key="mode" size="sm" variant="soft" :label="label"
              :color="hire_jev_mode(link) === mode ? 'primary' : 'neutral'" :aria-pressed="hire_jev_mode(link) === mode"
              :disabled="busy.has(`jev:${link.link_id}`)" @click="change_jev(link, mode)" />
          </div>
          <p class="order-new-hint">{{ t("默认只记录风险，不拦截。选择“拦截”后，Jev 会阻止高风险提问或回答。") }}</p>
          <p class="order-new-hint">{{ t("即使只记录风险，判别模型也会收到专家名、提问及是否配置了专属提示词或服务说明。检查回答或提案时，还可能收到相关内容、标识、路径及提示词和说明的摘录。") }}</p>
        </dd>
        <dt>{{ t("上限") }}</dt><dd>{{ hire_text(link.hire) }}</dd>
        <dt>{{ t("对外简介") }}</dt><dd>{{ link.intro || "—" }}</dd>
        <dt>{{ t("联系方式") }}</dt><dd>{{ link.contact || "—" }}</dd>
        <dt>{{ t("给这位专家的说明") }}</dt><dd>{{ link.service_note || link.brief || "—" }}</dd>
        <dt>{{ t("上架方式") }}</dt><dd>{{ t("借出专家") }} · {{ link.state === "paused" ? t("已暂停") : t("服务中") }}</dd>
      </dl>
      <div v-else class="config-form">
        <p class="config-note">{{ t("改完自动保存，对之后新开的房间和任务生效，已开的房间不变") }}</p>
        <header class="config-group-title"><h3>{{ t("对外展示") }}</h3><small>{{ t("访客打开服务链接时看到") }}</small></header>
        <div class="config-group">
          <label class="config-field">
            <span>{{ t("名称") }}</span>
            <UInput v-model="draft.title" variant="none" :maxlength="80" class="w-full" :ui="{ base: 'px-0' }" :disabled="busy.has('edit:title')" @change="save_field('title')" />
          </label>
          <label class="config-field">
            <span>{{ t("对外简介") }}</span>
            <UTextarea v-model="draft.intro" variant="none" :maxlength="1000" :rows="1" autoresize class="w-full" :ui="{ base: 'px-0' }" :placeholder="t('未填写')" @change="save_field('intro')" />
          </label>
          <label class="config-field">
            <span>{{ t("联系方式") }}</span>
            <UTextarea v-model="draft.contact" variant="none" :maxlength="200" :rows="1" autoresize class="w-full" :ui="{ base: 'px-0' }" :placeholder="t('未填写')" @change="save_field('contact')" />
          </label>
        </div>
        <header class="config-group-title"><h3>{{ t("房间配置") }}</h3><small>{{ t("访客新开的房间按这里配置，访客看不到") }}</small></header>
        <div class="config-group">
          <div class="config-row config-row-stack">
            <span>{{ t("房间模板") }}</span>
            <RoomTemplateBar v-model="draft.template_id" />
            <small v-if="template_changed && !candidates_changed" class="order-new-hint">{{ template_checking ? t("正在检查…") : template_problems.length ? template_problems.join("；") : t("检查通过，正在保存…") }}</small>
          </div>
          <div class="config-row config-row-stack">
            <div class="order-candidates-head">
              <span>{{ t("主持人候选列表") }}</span>
              <UButton size="xs" color="neutral" variant="soft" icon="i-lucide-plus" :label="t('添加候选')" :disabled="draft.host_candidates.length >= HOST_CANDIDATES_MAX || !candidate_platforms.length" @click="add_host_candidate" />
            </div>
            <small class="order-new-hint">{{ t("主主持人不可用或额度耗尽时，按顺序自动切换备用主持人（最多 10 个）。") }}</small>
            <ol v-if="draft.host_candidates.length" class="order-candidates-list">
              <li v-for="(cand, index) in draft.host_candidates" :key="index" class="order-candidate-row">
                <span class="order-candidate-index">{{ index + 1 }}</span>
                <USelect :model-value="cand.platform" :items="candidate_platform_items(cand.platform)" size="xs" :aria-label="t('候选平台')" class="order-candidate-platform" @update:model-value="update_host_candidate_platform(index, $event)" />
                <UInput v-if="candidate_typed_model(cand)" :model-value="cand.model || ''" size="xs" :placeholder="t('默认模型')" :aria-label="t('候选模型')" class="order-candidate-model" @update:model-value="update_host_candidate_model(index, $event)" />
                <USelectMenu v-else value-key="value" :model-value="cand.model || DEFAULT_MODEL" :items="candidate_models(cand).items" :loading="candidate_models(cand).loading" size="xs" :aria-label="t('候选模型')" class="order-candidate-model" @update:model-value="update_host_candidate_model(index, $event)" />
                <UButton icon="i-lucide-chevron-up" size="xs" color="neutral" variant="ghost" :disabled="index === 0" :aria-label="t('上移')" @click="move_host_candidate(index, -1)" />
                <UButton icon="i-lucide-chevron-down" size="xs" color="neutral" variant="ghost" :disabled="index === draft.host_candidates.length - 1" :aria-label="t('下移')" @click="move_host_candidate(index, 1)" />
                <UButton icon="i-lucide-trash-2" size="xs" color="neutral" variant="ghost" :aria-label="t('删除候选')" @click="remove_host_candidate(index)" />
              </li>
            </ol>
            <small v-if="setup_changed" class="order-new-hint">{{ template_checking ? t("正在检查…") : template_problems.length ? template_problems.join("；") : t("检查通过，正在保存…") }}</small>
          </div>
          <div class="config-row" :title="t('工作流随房间模板，换模板即可更换')">
            <span>{{ t("工作流") }}</span>
            <span class="config-value is-locked">{{ shown_workflow }}</span>
          </div>
          <label class="config-field">
            <span>{{ t("给主持人的服务说明") }}</span>
            <UTextarea v-model="draft.brief" variant="none" :maxlength="2000" :rows="1" autoresize class="w-full" :ui="{ base: 'px-0' }" :placeholder="t('未填写')" @change="save_field('brief')" />
          </label>
        </div>
        <header class="config-group-title"><h3>{{ t("计费与上架") }}</h3><small>{{ t("带锁的两项改了会让已发出的使用码对不上") }}</small></header>
        <div class="config-group">
          <div class="config-row">
            <span>{{ t("单任务最长") }}</span>
            <UPopover :open="timeout_open" :content="{ align: 'end', sideOffset: 6, collisionPadding: 12 }" :ui="{ content: 'limit-popover-content config-time-popover' }" @update:open="set_timeout_open">
              <button type="button" class="config-time" :class="{ 'is-open': timeout_open }" :aria-expanded="timeout_open">{{ span_text(draft.timeout_minutes) }}</button>
              <template #content>
                <div class="config-time-editor">
                  <div class="config-time-heading"><span>{{ t("单任务最长") }}</span><button type="button" class="config-time-close" :aria-label="t('关闭{label}选择', { label: t('单任务最长') })" @click="set_timeout_open(false)"><UIcon name="i-lucide-x" /></button></div>
                  <LimitPicker :ref="(picker) => { timeout_picker = picker; }" inline :duration="draft.timeout_minutes" :duration-label="t('单任务最长')" @update:duration="draft.timeout_minutes = $event" />
                </div>
              </template>
            </UPopover>
          </div>
          <div class="config-row" :title="LOCKED_REASON">
            <span>{{ t("计费方式") }}</span>
            <span class="config-value is-locked"><UIcon name="i-lucide-lock" class="config-lock" />{{ mode_text(link.delivery) }}</span>
          </div>
          <div class="config-row" :title="LOCKED_REASON">
            <span>{{ t("上架方式") }}</span>
            <span class="config-value is-locked"><UIcon name="i-lucide-lock" class="config-lock" />{{ t("网站") }} · {{ link.state === "paused" ? t("已暂停") : t("服务中") }}</span>
          </div>
        </div>
      </div>
    </div>
  </section>
  <ConfirmDialog :open="Boolean(revoking_link)" :title="t('下架这项服务')" :description="t('下架后服务链接立即失效，对方不能再新开房间或发消息；正在做的那一轮照常做完。之后可以重新上架，生成新链接。')"
    :confirm-label="t('下架')" danger @update:open="(value) => { if (!value) revoking_link = null; }" @confirm="set_link_state(revoking_link, 'revoke')" />
  <ConfirmDialog :open="Boolean(revoking_code)" :title="t('作废使用码 …{tail}', { tail: revoking_code?.tail || '' })" :description="t('作废后这个码不能再新开房间，它开的房间也不能再发消息；已有记录保留。')"
    :confirm-label="t('作废使用码')" danger @update:open="(value) => { if (!value) revoking_code = null; }" @confirm="revoke_code(revoking_code)" />
</template>

<style scoped>
.order-detail-page { min-width: 0; display: grid; grid-template-rows: auto auto auto auto minmax(0, 1fr); gap: 12px; padding: 16px 22px 0; }
.service-tabs { display: flex; gap: 20px; border-bottom: 1px solid var(--ui-border); }
.service-tabs button { padding: 8px 0; font-weight: 500; font-size: 13px; color: var(--ui-text-muted); border-bottom: 2px solid transparent; }
.service-tabs button[aria-pressed=true] { color: var(--channel-accent); border-color: currentColor; }
/* Settings groups (same look as the schedule editor): a quiet title above each rounded group, rows split by hairlines,
   text fields with their label above, short values on the right of their label; every label in the same quiet style. */
.config-form { display: grid; min-width: 0; }
.config-note { margin: 0 2px 4px; color: var(--ui-text-muted); font-size: 12px; }
.config-group-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; margin: 14px 14px 6px; }
.config-group-title h3 { color: var(--ui-text-toned); font-size: 12px; font-weight: 600; }
.config-group-title small { color: var(--ui-text-dimmed); font-size: 12px; }
.config-group { overflow: hidden; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.config-group > * + * { border-top: 1px solid var(--ui-border-muted); }
.config-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding: 6px 14px; color: var(--ui-text-highlighted); font-size: 14px; }
.config-row > span:first-child, .config-field > span { color: var(--ui-text-muted); font-size: 13px; font-weight: 400; }
.config-row-stack { flex-direction: column; align-items: stretch; gap: 8px; padding-block: 12px; }
.config-field { display: grid; gap: 2px; padding: 10px 14px; font-size: 14px; cursor: text; transition: background-color .12s; }
.config-field:hover, .config-field:focus-within { background: color-mix(in srgb, var(--ui-text) 2.5%, transparent); }
.config-field:focus-within > span { color: var(--channel-accent); }
.config-value { display: inline-flex; align-items: center; gap: 6px; min-width: 0; text-align: right; }
.config-value.is-locked { color: var(--ui-text-muted); }
.config-lock { flex: none; width: 12px; height: 12px; color: var(--ui-text-dimmed); }
.config-time { padding: 2px 10px; border-radius: 8px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); color: var(--ui-text-highlighted); font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.4; white-space: nowrap; }
.config-time:hover { background: color-mix(in srgb, var(--ui-text) 12%, transparent); }
.config-time.is-open { color: var(--channel-accent); }
:global(.config-time-popover) { width: 272px; }
.config-time-editor { padding: 10px; }
.config-time-heading { display: flex; align-items: center; justify-content: space-between; color: var(--ui-text-muted); font-size: 11px; }
.config-time-close { display: grid; place-items: center; width: 24px; height: 24px; padding: 0; border-radius: 4px; }
.config-time-close:hover { background: var(--ui-bg-elevated); }
.config-time-close > [class*="icon"] { width: 14px; height: 14px; }
/* The lent expert's read-only list sits in one group: label column on the left, its value on the right. */
.service-config { display: grid; grid-template-columns: minmax(96px, 160px) minmax(0, 1fr); font-size: 13px; }
.service-config > * { padding: 11px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.service-config > :nth-child(n + 3) { border-top: 1px solid var(--ui-border-muted); }
.service-config > :nth-child(2) { border-top: 0; }
.service-config dt { padding-inline: 14px 12px; color: var(--ui-text-muted); }
.service-config dd { min-width: 0; padding-right: 14px; color: var(--ui-text-highlighted); }
.service-tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
.service-tiles > div { display: grid; gap: 2px; min-width: 0; padding: 10px 14px; border-radius: 10px; background: color-mix(in srgb, var(--ui-text) 3.5%, transparent); }
.service-tiles span { font-size: 12px; color: var(--ui-text-muted); }
.service-tiles strong { overflow: hidden; font-size: 18px; line-height: 1.3; font-weight: 650; color: var(--ui-text-highlighted); font-variant-numeric: tabular-nums; text-overflow: ellipsis; white-space: nowrap; }
.service-tiles small { overflow: hidden; font-size: 11px; color: var(--ui-text-dimmed); text-overflow: ellipsis; white-space: nowrap; }
@container services (max-width: 640px) { .service-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.jev-settings { display: grid; gap: 6px; white-space: normal; }
/* What a code opened sits indented under its row, joined to it by a quiet line on the left (#36896). */
.code-children { margin: -2px 0 8px 2px; padding: 0 0 0 10px; border-left: 2px solid var(--ui-border-muted); list-style: none; }
.code-leases { display: grid; gap: 4px; padding-block: 2px; }
.code-leases li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-height: 28px; }
.code-leases small { color: var(--ui-text-muted); font-size: 12px; }
/* Rooms or leases whose code is no longer listed: shown only when there are any, under a quiet heading. */
.service-rooms-section { display: grid; gap: 6px; margin-top: 14px; }
.service-section-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; }
.service-section-title h3 { color: var(--ui-text-toned); font-size: 12px; font-weight: 600; }
.service-section-title small { color: var(--ui-text-muted); font-size: 12px; }
@container services (min-width: 821px) { .service-back { display: none; } }
@container services (max-width: 820px) { .order-detail-page { padding: 12px 14px 0; } }
/* The name and its state on the left, the service's actions on the right, on one row at every width. */
.order-detail-bar { min-height: 36px; display: flex; flex: 1; align-items: center; gap: 6px; min-width: 0; }
.order-detail-name { min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 15px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.order-detail-tools { display: flex; flex: none; align-items: center; gap: 4px; margin-inline-start: auto; }
.order-detail-panel { overflow: auto; padding-bottom: 20px; overflow-wrap: anywhere; display: grid; grid-template-columns: minmax(0, 1fr); grid-auto-rows: max-content; align-content: start; gap: 10px; }
.order-manage-meta { overflow-wrap: anywhere; color: var(--ui-text-muted); font-size: 12px; }
.order-link-url { display: flex; align-items: center; gap: 6px; }
.order-link-url input { flex: 1; min-width: 0; padding: 5px 8px; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg-muted); font-size: 12px; }
.order-link-qr { width: 168px; padding: 8px; border-radius: 8px; background: #fff; }
.order-key-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; }
.order-key-new { display: grid; gap: 12px; padding: 14px; background: var(--ui-bg-muted); border-radius: 10px; }
.order-key-fields { display: grid; gap: 10px; }
.order-key-main { display: grid; grid-template-columns: minmax(0, 200px) minmax(0, 1fr); gap: 10px; align-items: start; }
.order-key-custom { max-width: 160px; }
.order-key-more { display: inline-flex; align-items: center; gap: 4px; justify-self: start; color: var(--ui-text-muted); font-size: 12px; }
.order-key-extra { display: grid; grid-template-columns: repeat(2, minmax(0, 140px)); gap: 10px; }
.order-key-submit { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.order-key-fresh { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--ui-text-muted); font-size: 12px; }
.order-new-hint { color: var(--ui-text-muted); font-size: 12px; }
.order-purpose-hint { display: grid; }
.order-purpose-hint > span { grid-area: 1 / 1; }
.order-purpose-hint > .is-hidden { visibility: hidden; }
.order-new-choices { display: flex; gap: 6px; flex-wrap: wrap; }
.order-span-wheel { padding: 0; }
.order-days-unit { color: var(--ui-text-muted); font-size: 12px; }
.order-link-field { display: grid; gap: 4px; font-size: 12px; color: var(--ui-text-muted); }
.order-link-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.order-link-item { border-bottom: 1px solid var(--ui-border); }
.order-link-row { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 6px 0; }
.order-link-row.is-fresh { background: color-mix(in srgb, var(--channel-accent) 10%, transparent); transition: background-color .6s; }
.order-link-row-main { position: relative; display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.order-link-row-main strong { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; font-weight: 500; }
.order-link-row-main small, .order-link-empty { color: var(--ui-text-muted); font-size: 12px; }
.order-link-empty { margin: 0; }
.order-health-banner { display: flex; align-items: center; gap: 6px; margin: 0; padding: 8px 12px; border-radius: 8px; font-size: 12px; line-height: 1.45; }
.order-health-banner > :first-child { flex: none; width: 15px; height: 15px; }
.order-health-banner.is-degraded { background: color-mix(in srgb, var(--ui-warning, #e0a33a) 12%, transparent); color: var(--ui-warning, #e0a33a); }
.order-health-banner.is-unavailable, .order-health-badge.is-unavailable { background: color-mix(in srgb, var(--ui-warning, #e0a33a) 18%, transparent); color: color-mix(in srgb, var(--ui-warning, #e0a33a) 72%, #8a4200); --tw-ring-color: color-mix(in srgb, var(--ui-warning, #e0a33a) 32%, transparent); }
.order-candidates-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 13px; color: var(--ui-text-muted); }
.order-candidates-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.order-candidate-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.order-candidate-index { flex: none; width: 18px; color: var(--ui-text-dimmed); font-size: 12px; text-align: center; font-variant-numeric: tabular-nums; }
.order-candidate-platform { width: 140px; flex-shrink: 0; }
.order-candidate-model { flex: 1; min-width: 110px; }
.order-link-copy { display: inline-flex; }
.order-link-code { position: relative; color: var(--channel-accent); font: inherit; cursor: pointer; user-select: all; text-underline-offset: 3px; }
.order-link-code:hover, .order-link-code:focus-visible { text-decoration: underline; }
.order-link-code:active { color: var(--ui-text-highlighted); }
@container services (max-width: 940px) {
  .order-key-main { grid-template-columns: minmax(0, 1fr); }
  .order-link-row { flex-wrap: wrap; }
  .order-link-row-main { flex-basis: 100%; }
}
/* On phones the whole detail scrolls as one page (#37266): a frozen header and tiles left too little room for the tab below. */
@container services (max-width: 640px) {
  .order-detail-page { grid-template-rows: none; align-content: start; overflow-y: auto; }
  .order-detail-panel { overflow: visible; }
}
</style>
