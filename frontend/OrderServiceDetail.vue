<script setup>
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from "vue";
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
const tab = ref("codes");
const links = computed(() => order_links_state.links || []);
const link_of = (link_id) => links.value.find((link) => link.link_id === link_id) || null;
const link = computed(() => link_of(props.linkId));
const expert = computed(() => hire_expert_name(link.value));
// "进房" lends one expert into the borrower's own room: its third tab lists the leases, with no way into that room.
const hiring = computed(() => link.value?.channel === "hire");
const jev_modes = { record: t("只记录"), block: t("拦截"), off: t("关闭监测") };
const tabs = computed(() => ({ codes: t("使用码"), config: t("服务配置"), rooms: hiring.value ? t("借出记录") : t("服务房间") }));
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
// The code whose rooms the "服务房间" tab shows, set from a code's "N 间房"; cleared there, or by opening another service.
const room_code = ref(null);
watch(() => props.linkId, () => { room_code.value = null; });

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
const shown_rooms = computed(() => room_code.value ? code_rooms(room_code.value) : rooms.value);
const filter_code = computed(() => room_code.value ? code_of(room_code.value) : null);
function show_code_rooms(code) {
  room_code.value = code.code_id;
  tab.value = "rooms";
}

// ---- Changing a listed service in place (#35146): text at once, a new template with the revision its check returned ----
const editing = ref(false);
const draft = ref(null);
const template_check = ref(null);
const template_checking = ref(false);
let template_timer = null, template_serial = 0;
const template_changed = computed(() => Boolean(draft.value?.template_id) && draft.value.template_id !== link.value?.template_id);
// While a new template is picked, the workflow row shows what that template brings; otherwise the service's own.
const shown_workflow = computed(() => {
  if (!editing.value || !template_changed.value) return link.value?.workflow || t("不用");
  const template = (view.value.launch.room_templates || []).find((item) => item.id === draft.value.template_id);
  return template?.workflow ? template.workflow.label || template.workflow.id : t("不用");
});
const LOCKED_REASON = t("改了会让已发出的使用码对不上，请下架后重新上架");
function start_edit() {
  const { title, intro, contact, brief, template_id, delivery } = link.value;
  draft.value = { title, intro: intro || "", contact: contact || "", brief: brief || "", template_id: template_id || "", timeout_minutes: delivery?.timeout_minutes || TIMEOUT_DEFAULT };
  template_check.value = null;
  editing.value = true;
}
function stop_edit() {
  editing.value = false;
  template_serial++;
  clearTimeout(template_timer);
}
onBeforeUnmount(stop_edit);
async function check_template() {
  const serial = ++template_serial;
  template_checking.value = true;
  try {
    const result = await order_command(bridge, "order-link-update-check", "", { link_id: props.linkId, template_id: draft.value.template_id });
    if (serial === template_serial) template_check.value = result;
  } catch (failure) { if (serial === template_serial) { template_check.value = null; bridge.notify("error", failure.message); } }
  finally { if (serial === template_serial) template_checking.value = false; }
}
watch(() => editing.value && draft.value?.template_id, () => {
  template_serial++;
  clearTimeout(template_timer);
  template_check.value = null;
  template_checking.value = false;
  if (!editing.value || !template_changed.value) return;
  template_checking.value = true;
  template_timer = setTimeout(check_template, CHECK_DELAY_MS);
});
const template_problems = computed(() => (template_check.value?.checks || []).filter((item) => !item.ok).flatMap((item) => item.problems || []).map(check_problem_text));
const save_reason = computed(() => !draft.value?.title.trim() ? t("请填写服务名称")
  : template_changed.value && (template_checking.value || !template_check.value) ? t("正在检查…")
  : template_changed.value && !template_check.value.ready ? t("先完成未通过的检查") : "");
function save_edit() {
  if (save_reason.value) return;
  return run("edit", async () => {
    const current = link.value, next = draft.value;
    const minutes = Math.min(TIMEOUT_MAX, Math.max(1, Math.round(Number(next.timeout_minutes) || TIMEOUT_DEFAULT)));
    const changes = Object.fromEntries([["title", next.title.trim()], ["intro", next.intro], ["contact", next.contact], ["brief", next.brief]]
      .filter(([key, value]) => value !== (current[key] || "")));
    if (minutes !== current.delivery?.timeout_minutes) changes.timeout_minutes = minutes;
    if (template_changed.value) Object.assign(changes, { template_id: next.template_id, revision: template_check.value.revision });
    if (Object.keys(changes).length) {
      const result = await order_command(bridge, "order-link-update", "", { link_id: current.link_id, ...changes });
      keep_link(result.link);
      bridge.notify("info", t("服务配置已更新，链接和使用码不变"));
    }
    stop_edit();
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
      if (key === "edit" && template_changed.value) check_template();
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
const delivery_text = (delivery) => delivery?.mode === "time"
  ? t("按时间：单任务最长 {limit}", { limit: span_text(delivery.timeout_minutes) })
  : t("按条数：单任务最长 {limit}", { limit: span_text(delivery?.timeout_minutes || TIMEOUT_DEFAULT) });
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
    <small v-else class="order-manage-meta">{{ t("模板 {template} · 工作流 {workflow} · {rooms} 间房", { template: link.template_name || t("默认"), workflow: link.workflow || t("不用"), rooms: link.rooms ?? 0 }) }} · {{ delivery_text(link.delivery) }}</small>
    <nav class="service-tabs">
      <button v-for="(label, id) in tabs" :key="id" type="button" :aria-pressed="tab === id" @click="tab = id">{{ label }}</button>
    </nav>
    <div :key="tab" ref="page" class="order-detail-panel">
      <template v-if="tab === 'codes'">
        <div class="order-key-bar">
          <UButton size="sm" color="primary" variant="soft" :icon="key_open ? 'i-lucide-minus' : 'i-lucide-plus'" :label="t('生成使用码')"
            :aria-expanded="key_open" @click="key_open ? close_key_form() : key_open = true" />
        </div>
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
            <UIcon :name="unusable_open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />{{ t("不可用 {count}", { count: group.codes.length }) }}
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
                    <template v-if="!hiring"> · <button type="button" class="order-link-code" :title="t('看这个码开的房间')" @click.stop="show_code_rooms(code)">{{ t("{count} 间房", { count: code_rooms(code.code_id).length }) }}</button></template>
                  </small>
                  <small>{{ code_terms_text(code) }}</small>
                </div>
                <span v-if="code.state !== 'invalid' && code.state !== 'revoked'" class="order-link-copy" :title="copy_reason(code)"><UButton size="xs" color="primary" variant="soft" icon="i-lucide-send" :label="t('复制链接加码')" :disabled="!code.code || !link.url" @click="copy(link_with_code(code), t('已复制链接和使用码'))" /></span>
                <UButton v-if="code.state !== 'invalid'" size="xs" color="neutral" variant="ghost" icon="i-lucide-ban" :aria-label="t('作废使用码')" :title="code.state === 'revoked' ? t('已作废') : t('作废使用码')" :disabled="code.state === 'revoked' || busy.has(`code:${code.code_id}`)" @click="revoking_code = code" />
              </div>
            </li>
          </ul>
        </template>
      </template>
      <template v-else-if="tab === 'rooms' && hiring">
        <p class="order-manage-meta">{{ t("占用 {busy}/{capacity} · 借出的专家在对方电脑的房间里工作，这里不提供进入入口。", { busy: lent, capacity: link.hire?.capacity ?? 0 }) }}</p>
        <ul v-if="leases.length" class="order-link-list">
          <li v-for="lease in leases" :key="lease.lease_id" class="order-link-item">
            <div class="order-link-row">
              <div class="order-link-row-main">
                <strong>{{ t("码 …{tail}", { tail: code_of(lease.code_id)?.tail || "" }) }}<UBadge size="sm" variant="soft" :color="LEASE_STATES[lease.state]?.[0] || 'neutral'">{{ LEASE_STATES[lease.state]?.[1] || lease.state }}</UBadge></strong>
                <small>{{ lease_text(lease) }}</small>
              </div>
            </div>
          </li>
        </ul>
        <p v-else class="order-link-empty">{{ t("还没有借出记录。对方用个人码借用后会列在这里。") }}</p>
      </template>
      <template v-else-if="tab === 'rooms'">
        <div v-if="room_code" class="room-code-filter">
          <span>{{ t("使用码 {note} · …{tail} 开的房间", { note: filter_code?.note || t("未备注"), tail: filter_code?.tail || "" }) }}</span>
          <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-x" :label="t('看全部')" @click="room_code = null" />
        </div>
        <ServiceRooms v-if="shown_rooms.length" :rooms="shown_rooms" show-code @watch-room="emit('watch-room', $event)" />
        <p v-else class="order-link-empty">{{ !order_links_state.rooms ? t("正在读取…") : room_code ? t("还没有房间。对方输入这个码后，开的房间会列在这里。") : t("还没有服务房间。") }}</p>
      </template>
      <dl v-else-if="hiring" class="service-config">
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
      <template v-else>
        <div class="order-key-bar">
          <template v-if="editing">
            <span :title="save_reason"><UButton size="sm" color="primary" icon="i-lucide-check" :label="t('保存')" :disabled="Boolean(save_reason)" :loading="busy.has('edit')" @click="save_edit" /></span>
            <UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" :disabled="busy.has('edit')" @click="stop_edit" />
            <small class="order-new-hint config-edit-hint">{{ save_reason || t("改动对之后新开的房间和任务生效，已开的房间不变") }}</small>
          </template>
          <UButton v-else size="sm" color="neutral" variant="soft" icon="i-lucide-pencil" :label="t('编辑')" @click="start_edit" />
        </div>
        <dl class="service-config">
          <dt>{{ t("名称") }}</dt><dd><UInput v-if="editing" v-model="draft.title" :maxlength="80" class="w-full" /><template v-else>{{ link.title }}</template></dd>
          <dt>{{ t("房间模板") }}</dt>
          <dd v-if="editing" class="config-template">
            <RoomTemplateBar v-model="draft.template_id" />
            <small v-if="template_changed" class="order-new-hint">{{ template_checking ? t("正在检查…") : template_problems.length ? template_problems.join("；") : t("检查通过，保存后新开的房间按此模板配置成员与工作流") }}</small>
          </dd>
          <dd v-else>{{ link.template_name || t("默认") }}</dd>
          <dt>{{ t("工作流") }}</dt><dd :class="{ 'is-locked': editing }" :title="editing ? t('工作流随房间模板，换模板即可更换') : undefined">{{ shown_workflow }}</dd>
          <dt>{{ t("对外简介") }}</dt><dd><UTextarea v-if="editing" v-model="draft.intro" :maxlength="1000" :rows="2" class="w-full" /><template v-else>{{ link.intro || "—" }}</template></dd>
          <dt>{{ t("联系方式") }}</dt><dd><UTextarea v-if="editing" v-model="draft.contact" :maxlength="200" :rows="1" class="w-full" /><template v-else>{{ link.contact || "—" }}</template></dd>
          <dt>{{ t("给主持人的服务说明") }}</dt><dd><UTextarea v-if="editing" v-model="draft.brief" :maxlength="2000" :rows="3" class="w-full" /><template v-else>{{ link.brief || "—" }}</template></dd>
          <dt>{{ t("单任务最长") }}</dt>
          <dd><UInput v-if="editing" v-model="draft.timeout_minutes" type="number" :min="1" :max="TIMEOUT_MAX" class="config-timeout"><template #trailing><span class="order-days-unit">{{ t("分钟") }}</span></template></UInput>
            <template v-else>{{ span_text(link.delivery?.timeout_minutes || TIMEOUT_DEFAULT) }}</template></dd>
          <dt>{{ t("计费方式") }}</dt><dd class="is-locked" :title="LOCKED_REASON"><UIcon name="i-lucide-lock" class="config-lock" />{{ mode_text(link.delivery) }}</dd>
          <dt>{{ t("上架方式") }}</dt><dd class="is-locked" :title="LOCKED_REASON"><UIcon name="i-lucide-lock" class="config-lock" />{{ t("网站") }} · {{ link.state === "paused" ? t("已暂停") : t("服务中") }}</dd>
        </dl>
      </template>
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
.service-config { display: grid; grid-template-columns: 30% minmax(0, 1fr); font-size: 13px; }
.service-config > * { padding: 12px 0; border-bottom: 1px solid var(--ui-border); white-space: pre-wrap; overflow-wrap: anywhere; }
.service-config dt { color: var(--ui-text-muted); padding-right: 10px; }
.jev-settings { display: grid; gap: 6px; white-space: normal; }
.service-config dd.is-locked { color: var(--ui-text-dimmed); }
.config-lock { width: 12px; height: 12px; margin-inline-end: 4px; vertical-align: -1px; }
.config-template { display: grid; gap: 6px; white-space: normal; }
.config-timeout { max-width: 160px; }
.config-edit-hint { min-width: 0; margin-inline-start: auto; }
.room-code-filter { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; padding: 0 4px 0 10px; border-radius: 6px; background: var(--ui-bg-muted); color: var(--ui-text-muted); font-size: 12px; }
@container services (min-width: 821px) { .service-back { display: none; } }
@container services (max-width: 820px) { .order-detail-page { padding: 12px 14px 0; } }
/* The name and its state on the left, the service's actions on the right, on one row at every width. */
.order-detail-bar { min-height: 36px; display: flex; flex: 1; align-items: center; gap: 6px; min-width: 0; }
.order-detail-name { min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 15px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.order-detail-tools { display: flex; flex: none; align-items: center; gap: 4px; margin-inline-start: auto; }
.order-detail-panel { overflow: auto; padding-bottom: 20px; overflow-wrap: anywhere; display: grid; grid-auto-rows: max-content; align-content: start; gap: 10px; }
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
.order-link-copy { display: inline-flex; }
.order-link-code { position: relative; color: var(--channel-accent); font: inherit; cursor: pointer; user-select: all; text-underline-offset: 3px; }
.order-link-code:hover, .order-link-code:focus-visible { text-decoration: underline; }
.order-link-code:active { color: var(--ui-text-highlighted); }
@container services (max-width: 940px) {
  .order-key-main { grid-template-columns: minmax(0, 1fr); }
  .order-link-row { flex-wrap: wrap; }
  .order-link-row-main { flex-basis: 100%; }
}
</style>
