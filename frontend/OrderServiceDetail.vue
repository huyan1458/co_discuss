<script setup>
/**
 * One service of "已上架", in its own dialog over the list of services (owner #31472): its link, pause or unlist, and
 * its access codes (hand out by the service's billing, copy the whole code or the link with the code), each code with the
 * rooms it opened underneath (one opens the room to watch it, B2 §0.4). Full screen with a back button on phones. A
 * service unlisted while it is open (here or on another device) closes the dialog, saying so once.
 *
 * Props: `linkId`, the service shown ("" when closed). Emits `close`, and `watch-room` with a room to open.
 */
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { DialogTitle } from "reka-ui";
import { renderSVG } from "uqr";
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";
import { code_state, keep_link, load_order_detail, load_order_links, order_command, order_links_state } from "./order-links.js";
import ConfirmDialog from "./ConfirmDialog.vue";
import LimitPicker, { format_duration } from "./LimitPicker.vue";

const props = defineProps({ linkId: { type: String, default: "" } });
const emit = defineEmits(["close", "watch-room"]);
const { bridge } = inject("discussion");

const CODES_MAX = 50;
const TIMEOUT_DEFAULT = 30;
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
// A service room's state in the owner's list (`order-room-list`, B2 §0.4): working, queued behind the one that works,
// idle, or archived after a quiet spell.
const ROOM_STATES = { working: ["success", t("在干活")], queued: ["warning", t("排队中")], idle: ["neutral", t("空闲")], archived: ["neutral", t("已存档")] };

const phone_media = window.matchMedia(PHONE_QUERY);
const phone = ref(phone_media.matches);
const track_phone = (event) => { phone.value = event.matches; };
phone_media.addEventListener("change", track_phone);
onBeforeUnmount(() => phone_media.removeEventListener("change", track_phone));

const busy = ref("");
const loading = ref(false);
const links = computed(() => order_links_state.links || []);
const link_of = (link_id) => links.value.find((link) => link.link_id === link_id) || null;
const link = computed(() => link_of(props.linkId));
// The service last shown, so the dialog keeps its content while it closes.
const shown = ref(null);
watch(link, (value) => { if (value) shown.value = value; }, { immediate: true });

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
const key_form = ref({ count: 1, days: 30, note: "" });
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
const unfolded = ref([]);
// Unlisted by this dialog's own "下架": its own notice says so, the watch below stays quiet.
let unlisting = "";

// Each service opens with its forms closed and its codes folded.
watch(() => props.linkId, (link_id) => {
  if (!link_id) return;
  const dialog = page_dialog();
  if (dialog) dialog.style.height = "";
  key_open.value = false; key_more.value = false; fresh.value = []; unusable_open.value = false; unfolded.value = []; qr_open.value = false;
});
// No longer listed (unlisted here or elsewhere): close, saying so once.
watch(link, (value) => {
  if (!props.linkId || value || !order_links_state.links) return;
  if (unlisting !== props.linkId) bridge.notify("info", t("这项服务已下架"));
  unlisting = "";
  emit("close");
});

function keep_amounts() {
  try { localStorage.setItem(AMOUNT_STORE, JSON.stringify(amounts.value)); } catch { /* Private mode. */ }
}
const codes_of = (link_id) => (order_links_state.codes || []).filter((code) => code.link_id === link_id);
const code_of = (code_id) => (order_links_state.codes || []).find((code) => code.code_id === code_id) || null;
// The service's codes, newest first as listed (a code just made is on top): usable ones, then the rest folded.
const code_groups = computed(() => {
  const codes = codes_of(props.linkId);
  return [{ key: "usable", codes: codes.filter((code) => code_state(code) === "active") },
    { key: "unusable", codes: codes.filter((code) => code_state(code) !== "active"), folding: true }];
});
// The rooms a code opened, shown under it when it is unfolded; the latest activity first.
const code_rooms = (code_id) => (order_links_state.rooms || []).filter((room) => room.code_id === code_id)
  .sort((a, b) => (b.last_activity_at || 0) - (a.last_activity_at || 0));
const toggle_code = (code_id) => { unfolded.value = unfolded.value.includes(code_id) ? unfolded.value.filter((id) => id !== code_id) : [...unfolded.value, code_id]; };

async function refresh() {
  loading.value = true;
  try { await Promise.all([load_order_links(bridge), load_order_detail(bridge)]); }
  catch (failure) { bridge.notify("error", failure.message); }
  finally { loading.value = false; }
}
/** Run one owner action under its own busy key; the shown state changes only with the computer's answer. */
async function run(key, work) {
  if (busy.value) return;
  busy.value = key;
  try { return await work(); }
  catch (failure) {
    bridge.notify("error", failure.message);
    if (["setup_changed", "not_ready", "turn_changed"].includes(failure.code)) refresh();
  } finally { busy.value = ""; }
}
function set_link_state(target, action) {
  return run(`${action}:${target.link_id}`, async () => {
    if (action === "revoke") unlisting = target.link_id;
    try {
      const result = await order_command(bridge, `order-link-${action}`, "", { link_id: target.link_id });
      keep_link(result.link);
    } catch (failure) { unlisting = ""; throw failure; }
    bridge.notify("info", { pause: t("服务已暂停：不能新开房间，已开的房间对方只能看不能发"), resume: t("服务已恢复"), revoke: t("服务已下架") }[action]);
  });
}

// ---- Access codes, handed out by what the service bills: a number of messages, or a time of use from the first message ----
const span_text = (minutes) => format_duration(minutes, { days: true });
let span_picker = null;
const settle_span = () => span_picker?.settle();
const key_by_time = computed(() => link.value?.delivery?.mode === "time");
const amount = computed(() => amounts.value[key_by_time.value ? "time" : "count"]);
const amount_text = computed(() => key_by_time.value ? span_text(amount.value.value) : t("{count} 条", { count: amount.value.value }));
const key_result = computed(() => key_by_time.value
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
// Making codes is a page of this dialog in place of the details (owner #31898): the dialog keeps its size, place and
// header; the details' scroll comes back on return, or goes to the top to show the codes just made.
const page = ref(null);
let detail_scroll = 0;
const page_scroller = () => page.value?.closest(".order-detail-body") || null;
const page_dialog = () => page.value?.closest(".order-detail-dialog") || null;
function open_key_form() {
  const dialog = page_dialog(), scroller = page_scroller();
  detail_scroll = scroller?.scrollTop || 0;
  if (dialog && !phone.value) dialog.style.height = `${dialog.offsetHeight}px`;
  key_open.value = true;
  key_more.value = false;
  fresh.value = [];
  nextTick(() => { if (scroller) scroller.scrollTop = 0; });
}
function close_key_form(scroll_top = detail_scroll) {
  key_open.value = false;
  nextTick(() => {
    const dialog = page_dialog(), scroller = page_scroller();
    if (dialog) dialog.style.height = "";
    if (scroller) scroller.scrollTop = scroll_top;
  });
}
// Esc, and the back arrow on phones, return from the form to the details before they close the dialog.
const detail_content = { onEscapeKeyDown: (event) => { if (key_open.value) { event.preventDefault(); close_key_form(); } } };
function go_back() {
  if (key_open.value) close_key_form();
  else emit("close");
}
function create_codes() {
  settle_span();
  return run("codes", async () => {
    const { count, days, note } = key_form.value;
    const terms = key_by_time.value ? { minutes: amount.value.value } : { credits: amount.value.value };
    const result = await order_command(bridge, "order-key-create", "", { link_id: props.linkId, count, days, note, ...terms });
    await load_order_detail(bridge);
    close_key_form(0);
    fresh.value = (result.codes || []).map((code) => code.code_id);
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
const delivery_text = (delivery) => delivery?.mode === "time"
  ? t("按时间：单任务最长 {limit}", { limit: span_text(delivery.timeout_minutes) })
  : t("按条数：单任务最长 {limit}", { limit: span_text(delivery?.timeout_minutes || TIMEOUT_DEFAULT) });
const time_text = (value) => value ? format_datetime(value, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
function code_terms_text(code) {
  if (code.mode !== "time") return t("剩余 {left}/{total} 条 · {time} 到期 · 最近使用 {used}", { left: code.remaining, total: code.credits, time: time_text(code.expires_at), used: time_text(code.last_used_at) });
  if (!code.started_at) return t("可用 {span}，还没开始用，须在 {time} 前开始", { span: span_text(code.minutes), time: time_text(code.expires_at) });
  return t("可用 {span}，{time} 结束 · 最近使用 {used}", { span: span_text(code.minutes), time: time_text(code.expires_at), used: time_text(code.last_used_at) });
}
const qr_svg = computed(() => qr_open.value && shown.value?.url ? renderSVG(shown.value.url, { border: 1 }) : "");
</script>

<template>
  <UModal :open="Boolean(linkId && link)" :title="shown?.title || ''" :fullscreen="phone" :content="detail_content"
    :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal order-detail-dialog', header: 'order-detail-header', body: 'dialog-body order-detail-body' }"
    @update:open="(value) => { if (!value) emit('close'); }">
    <template #header>
      <div v-if="shown" class="order-detail-bar">
        <UButton v-if="phone" icon="i-lucide-arrow-left" size="sm" color="neutral" variant="ghost" :aria-label="key_open ? t('返回服务详情') : t('返回服务列表')" :title="key_open ? t('返回服务详情') : t('返回服务列表')" @click="go_back" />
        <DialogTitle class="order-detail-name" :title="shown.title">{{ shown.title }}</DialogTitle>
        <UBadge class="shrink-0 whitespace-nowrap" size="sm" variant="soft" :color="shown.state === 'paused' ? 'neutral' : 'success'">{{ shown.state === "paused" ? t("已暂停") : t("上架中") }}</UBadge>
        <div class="order-detail-tools">
          <UButton size="sm" color="neutral" variant="soft" :icon="shown.state === 'paused' ? 'i-lucide-play' : 'i-lucide-pause'" :label="phone ? undefined : shown.state === 'paused' ? t('恢复') : t('暂停')"
            :aria-label="shown.state === 'paused' ? t('恢复服务') : t('暂停服务')" :title="shown.state === 'paused' ? t('恢复服务') : t('暂停服务')"
            :loading="busy === `pause:${shown.link_id}` || busy === `resume:${shown.link_id}`" @click="set_link_state(shown, shown.state === 'paused' ? 'resume' : 'pause')" />
          <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-link-2-off" :label="phone ? undefined : t('下架')" :aria-label="t('下架')" :title="t('下架')" @click="revoking_link = shown" />
          <UButton icon="i-lucide-refresh-cw" size="sm" color="neutral" variant="ghost" :loading="loading" :aria-label="t('刷新')" :title="t('刷新')" @click="refresh" />
          <UButton v-if="!phone" icon="i-lucide-x" size="sm" color="neutral" variant="ghost" :aria-label="t('关闭')" :title="t('关闭')" @click="emit('close')" />
        </div>
      </div>
    </template>
    <template #body>
      <div ref="page" class="order-detail-page" :class="{ 'is-form': key_open }">
      <form v-if="shown && key_open" class="order-key-new" @submit.prevent="create_codes">
        <div class="order-key-head">
          <UButton type="button" icon="i-lucide-arrow-left" size="sm" color="neutral" variant="ghost" :label="t('返回')" :title="t('返回服务详情')" @click="close_key_form()" />
          <strong class="order-manage-section">{{ t("生成使用码") }}</strong>
        </div>
        <div class="order-key-fields">
        <div class="order-key-main">
          <label class="order-link-field">{{ t("给谁") }}<UInput v-model="key_form.note" :maxlength="80" :placeholder="t('可不填')" /></label>
          <div class="order-link-field">{{ key_by_time ? t("可用时长") : t("每个几条") }}
            <div class="order-new-choices" role="radiogroup" :aria-label="key_by_time ? t('可用时长') : t('每个几条')">
              <UButton v-for="preset in AMOUNT_PRESETS[key_by_time ? 'time' : 'count']" :key="preset.value" size="sm" color="neutral" :variant="amount.choice === preset.value ? 'solid' : 'outline'" :label="preset.label"
                role="radio" :aria-checked="amount.choice === preset.value" @click="pick_amount(preset.value)" />
              <UButton size="sm" color="neutral" :variant="amount.choice === 'custom' ? 'solid' : 'outline'" icon="i-lucide-sliders-horizontal" :label="t('自定义')"
                role="radio" :aria-checked="amount.choice === 'custom'" @click="pick_amount('custom')" />
            </div>
          </div>
        </div>
        <div v-if="amount.choice === 'custom' && key_by_time" class="order-span-wheel">
          <LimitPicker :ref="(picker) => { span_picker = picker; }" inline :duration="amount.value" duration-days :duration-label="t('可用时长')" @update:duration="set_amount" />
        </div>
        <label v-else-if="amount.choice === 'custom'" class="order-link-field order-key-custom">{{ t("自定义条数") }}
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
          <UButton type="submit" size="sm" color="primary" icon="i-lucide-key-round" :label="t('生成')" :loading="busy === 'codes'" />
          <UButton type="button" size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="close_key_form()" />
          <small class="order-new-hint">{{ key_result }}</small>
        </div>
      </form>
      <div v-else-if="shown" class="order-detail-panel">
        <div class="order-link-url">
          <input :value="shown.url || ''" readonly :aria-label="t('公开链接')" @focus="$event.target.select()" />
          <UButton icon="i-lucide-copy" size="xs" color="neutral" variant="soft" :aria-label="t('复制链接')" :title="t('复制链接')" :disabled="!shown.url" @click="copy(shown.url, t('已复制链接'))" />
          <UButton icon="i-lucide-qr-code" size="xs" color="neutral" variant="soft" :aria-label="t('二维码')" :title="t('二维码')" :disabled="!shown.url" @click="qr_open = !qr_open" />
          <UButton icon="i-lucide-external-link" size="xs" color="neutral" variant="soft" :aria-label="t('自己试试')" :title="t('自己试试')" :disabled="!shown.url" :to="shown.url || undefined" target="_blank" rel="noopener noreferrer" />
        </div>
        <div v-if="qr_svg" class="order-link-qr" role="img" :aria-label="t('链接二维码')" v-html="qr_svg" />
        <small class="order-manage-meta">{{ t("模板 {template} · 工作流 {workflow} · {rooms} 间房", { template: shown.template_name || t("默认"), workflow: shown.workflow || t("不用"), rooms: shown.rooms ?? 0 }) }} · {{ delivery_text(shown.delivery) }}</small>

        <div class="order-key-bar">
          <strong class="order-manage-section">{{ t("使用码") }}</strong>
          <UButton size="sm" color="primary" variant="soft" icon="i-lucide-key-round" :label="t('生成使用码')" @click="open_key_form" />
        </div>
        <div v-if="fresh_codes.length > 1" class="order-key-fresh">
          <small>{{ t("刚生成 {count} 个使用码", { count: fresh_codes.length }) }}</small>
          <UButton size="xs" color="primary" variant="soft" icon="i-lucide-copy" :label="t('复制全部')" :disabled="!shown.url" @click="copy_fresh" />
        </div>
        <p v-if="!codes_of(linkId).length" class="order-link-empty">{{ !order_links_state.codes ? t("正在读取…") : t("还没有使用码。") }}</p>
        <template v-for="group in code_groups" :key="group.key">
          <button v-if="group.folding && group.codes.length" type="button" class="order-key-more" :aria-expanded="unusable_open" @click="unusable_open = !unusable_open">
            <UIcon :name="unusable_open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />{{ t("不可用 {count}", { count: group.codes.length }) }}
          </button>
          <ul v-if="!group.folding || unusable_open" class="order-link-list">
            <li v-for="code in group.codes" :key="code.code_id" class="order-link-item">
              <div class="order-link-row" :class="{ 'is-fresh': fresh_lit && fresh.includes(code.code_id) }">
                <button type="button" class="order-link-row-main order-link-toggle" :aria-expanded="unfolded.includes(code.code_id)" :title="t('看这个码开的房间')" @click="toggle_code(code.code_id)">
                  <strong><UIcon :name="unfolded.includes(code.code_id) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="order-link-fold-icon" />{{ code.note || t("未备注") }}<UBadge size="sm" variant="soft" :color="CODE_STATES[code_state(code)]?.[0] || 'neutral'">{{ CODE_STATES[code_state(code)]?.[1] || code.state }}</UBadge></strong>
                  <small><code class="order-link-code">{{ code.code || `…${code.tail}` }}</code> · {{ t("{count} 间房", { count: code_rooms(code.code_id).length }) }}</small>
                  <small>{{ code_terms_text(code) }}</small>
                </button>
                <span v-if="code.state !== 'invalid' && code.state !== 'revoked'" class="order-link-copy" :title="copy_reason(code)"><UButton size="xs" color="primary" variant="soft" icon="i-lucide-send" :label="t('复制链接加码')" :disabled="!code.code || !shown.url" @click="copy(link_with_code(code), t('已复制链接和使用码'))" /></span>
                <span class="order-link-copy" :title="copy_reason(code) || t('复制使用码')"><UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-copy" :aria-label="t('复制使用码')" :disabled="!code.code" @click="copy(code.code, t('已复制使用码'))" /></span>
                <UButton v-if="code.state !== 'invalid'" size="xs" color="neutral" variant="ghost" icon="i-lucide-ban" :aria-label="t('作废使用码')" :title="code.state === 'revoked' ? t('已作废') : t('作废使用码')" :disabled="code.state === 'revoked' || busy === `code:${code.code_id}`" @click="revoking_code = code" />
              </div>
              <ul v-if="unfolded.includes(code.code_id)" class="order-link-rooms">
                <li v-if="!code_rooms(code.code_id).length" class="order-link-empty">{{ order_links_state.rooms ? t("还没有房间。对方输入这个码后，开的房间会列在这里。") : t("正在读取…") }}</li>
                <li v-for="room in code_rooms(code.code_id)" :key="room.room_id">
                  <button type="button" class="order-link-room" :title="t('进房旁观')" @click="emit('watch-room', room)">
                    <span class="order-link-row-main"><strong>{{ room.title || t("新房间") }}</strong><small>{{ t("最近活动 {time}", { time: time_text(room.last_activity_at) }) }}</small></span>
                    <UBadge class="shrink-0 whitespace-nowrap" v-if="room.connected === false" size="sm" variant="soft" color="neutral" :title="t('访客已不能进这间房，记录保留')">{{ t("已断开") }}</UBadge>
                    <UBadge class="shrink-0 whitespace-nowrap" size="sm" variant="soft" :color="ROOM_STATES[room.state]?.[0] || 'neutral'">{{ ROOM_STATES[room.state]?.[1] || room.state }}</UBadge>
                    <UIcon name="i-lucide-chevron-right" class="order-link-room-go" />
                  </button>
                </li>
              </ul>
            </li>
          </ul>
        </template>
      </div>
      </div>
    </template>
  </UModal>
  <ConfirmDialog :open="Boolean(revoking_link)" :title="t('下架这项服务')" :description="t('下架后服务链接立即失效，对方不能再新开房间或发消息；正在做的那一轮照常做完。之后可以重新上架，生成新链接。')"
    :confirm-label="t('下架')" danger @update:open="(value) => { if (!value) revoking_link = null; }" @confirm="set_link_state(revoking_link, 'revoke')" />
  <ConfirmDialog :open="Boolean(revoking_code)" :title="t('作废使用码 …{tail}', { tail: revoking_code?.tail || '' })" :description="t('作废后这个码不能再新开房间，它开的房间也不能再发消息；已有记录保留。')"
    :confirm-label="t('作废使用码')" danger @update:open="(value) => { if (!value) revoking_code = null; }" @confirm="revoke_code(revoking_code)" />
</template>

<style scoped>
/* The name and its state on the left, the service's actions on the right, on one row at every width. */
.order-detail-bar { display: flex; flex: 1; align-items: center; gap: 6px; min-width: 0; }
.order-detail-name { min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 15px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.order-detail-tools { display: flex; flex: none; align-items: center; gap: 4px; margin-inline-start: auto; }
.order-detail-panel { display: grid; grid-auto-rows: max-content; align-content: start; gap: 10px; }
.order-manage-meta { color: var(--ui-text-muted); font-size: 12px; }
.order-manage-section { font-size: 13px; font-weight: 600; }
.order-link-url { display: flex; align-items: center; gap: 6px; }
.order-link-url input { flex: 1; min-width: 0; padding: 5px 8px; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg-muted); font-size: 12px; }
.order-link-qr { width: 168px; padding: 8px; border-radius: 8px; background: #fff; }
.order-key-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; }
/* The form page fills the dialog's locked height: its back row and its generate and cancel row stay in view, only the
   fields between them scroll when "更多" or a custom amount makes them taller than a short dialog (#31912). */
.order-detail-page.is-form { height: 100%; min-height: 0; }
.order-key-new { display: flex; flex-direction: column; gap: 10px; height: 100%; min-height: 0; }
.order-key-head { display: flex; flex: none; align-items: center; gap: 6px; min-height: 32px; }
.order-key-fields { display: grid; grid-auto-rows: max-content; align-content: start; gap: 10px; flex: 1 1 auto; min-height: 0; overflow: auto; padding: 2px; }
.order-key-new > .order-key-submit { flex: none; }
.order-key-main { display: grid; grid-template-columns: minmax(0, 200px) minmax(0, 1fr); gap: 10px; align-items: start; }
.order-key-custom { max-width: 160px; }
.order-key-more { display: inline-flex; align-items: center; gap: 4px; justify-self: start; color: var(--ui-text-muted); font-size: 12px; }
.order-key-extra { display: grid; grid-template-columns: repeat(2, minmax(0, 140px)); gap: 10px; }
.order-key-submit { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.order-key-fresh { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--ui-text-muted); font-size: 12px; }
.order-new-hint { color: var(--ui-text-muted); font-size: 12px; }
.order-new-choices { display: flex; gap: 6px; flex-wrap: wrap; }
.order-span-wheel { padding: 0; }
.order-days-unit { color: var(--ui-text-muted); font-size: 12px; }
.order-link-field { display: grid; gap: 4px; font-size: 12px; color: var(--ui-text-muted); }
.order-link-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.order-link-item { border-bottom: 1px solid var(--ui-border); }
.order-link-row { display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 6px 0; }
.order-link-row.is-fresh { background: color-mix(in srgb, var(--channel-accent) 10%, transparent); transition: background-color .6s; }
.order-link-row-main { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.order-link-row-main strong { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; font-weight: 500; }
.order-link-row-main small, .order-link-empty { color: var(--ui-text-muted); font-size: 12px; }
.order-link-empty { margin: 0; }
.order-link-toggle { text-align: left; }
.order-link-fold-icon { flex: none; width: 14px; height: 14px; margin-inline-end: -4px; color: var(--ui-text-dimmed); }
.order-link-rooms { display: grid; gap: 2px; margin: 0 0 6px; padding: 0 0 0 18px; list-style: none; }
.order-link-copy { display: inline-flex; }
.order-link-code { font-family: ui-monospace, monospace; font-size: 13px; user-select: all; }
.order-link-room { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; border-radius: 6px; text-align: left; }
.order-link-room:hover { background: var(--ui-bg-elevated); }
.order-link-room-go { flex-shrink: 0; color: var(--ui-text-dimmed); }
@media (max-width: 640px) {
  .order-key-main { grid-template-columns: minmax(0, 1fr); }
  .order-link-row { flex-wrap: wrap; }
  .order-link-row-main { flex-basis: 100%; }
}
</style>

<style>
/* Desktop: details and the code form share a floor tall enough for the form with "更多" open, so a service with no
   codes yet neither jumps when the page switches nor squeezes the form's fields to a sliver (#31926). */
@media (min-width: 641px) { html[data-theme^="channel"] .channel-folder-modal.order-detail-dialog { max-width: 720px; min-height: min(380px, calc(100dvh - 2rem)); max-height: calc(100dvh - 2rem); } }
html[data-theme^="channel"] .channel-folder-modal.order-detail-dialog { display: flex; flex-direction: column; }
/* Phones: the whole screen, edge to edge, as UModal's fullscreen means it (the site's dialog panel otherwise keeps its margins). */
@media (max-width: 640px) {
  html[data-theme^="channel"] .channel-folder-modal.order-detail-dialog { inset: 0; width: 100vw; max-width: none; height: 100dvh; max-height: none; margin: 0; border: 0; border-radius: 0; transform: none; }
}
html[data-theme^="channel"] .order-detail-dialog .order-detail-body { flex: 1; min-height: 0; overflow: auto; }</style>
