<script setup>
/**
 * "接单": one place to manage every order link (B2 §0 "统一管理"). A link filter on top is shared by three tabs:
 * links (open a new one from a room, copy, pause, revoke), usage codes (hand out, filter by state, copy the whole code or
 * the link with the code) and orders (waiting ones first, the owner's decisions on the row). The dialog keeps one height
 * so the filter and the tabs never move; whatever was read before is shown at once and refreshed quietly.
 */
import { computed, inject, ref, watch } from "vue";
import { renderSVG } from "uqr";
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";
import { check_order_link, keep_link, load_order_detail, load_order_links, order_command, order_links_state, room_link, waiting_decisions } from "./order-links.js";
import ConfirmDialog from "./ConfirmDialog.vue";

const props = defineProps({ open: Boolean, waiting: { type: Number, default: 0 } });
const emit = defineEmits(["update:open", "settings"]);
const { bridge, view } = inject("discussion");

const ALL = "all";
const FOLLOWUPS_MAX = 10;
const CODES_MAX = 50;
// Rooms the computer opened for orders sit in this fixed folder; they are never a link's configuration.
const ORDER_FOLDER_KIND = "orders";
const CHECKS = {
  workflow: { label: t("房间已启用工作流"), target: "room" },
  cards: { label: t("每张卡片都有成员"), target: "room" },
  members: { label: t("成员都能由本机直接启动"), target: "room" },
  site: { label: t("电脑已接入线上站点"), target: "remote" },
  scheduler: { label: t("智能调度已配好"), target: "room" },
};
// Why a check failed, one sentence per problem the computer named (runner/order_links.mjs `link_check`).
const PROBLEMS = {
  workflow_off: () => t("房间没有启用工作流"),
  workflow_unreadable: (item) => t("工作流读不出来：{message}", { message: item.message || "" }),
  unassigned: (item) => t("卡片「{card}」还没有指定成员", item),
  member_unfit: (item) => t("卡片「{card}」的成员「{member}」不能跑订单", item),
  no_host: () => t("房间还没有主持人"),
  host_unfit: (item) => t("主持人「{member}」不能跑订单", item),
  manual: (item) => t("「{member}」是手动接入，跑订单要由本机直接启动", item),
  own_window: (item) => t("「{member}」接的是原窗口，跑订单要由本机直接启动", item),
  project_preset: (item) => t("「{member}」用的是项目预设，订单在空目录里跑，用不了", item),
  project_files: (item) => t("「{member}」的软件不能在订单的空目录里工作", item),
  subscription_cli: (item) => t("「{member}」的接入方式不能跑订单", item),
  unavailable: (item) => t("「{member}」现在用不了：{message}", { member: item.member, message: item.message || "" }),
  site_unbound: () => t("这台电脑还没有接入线上站点，对方打不开链接"),
  scheduler_unconfigured: () => t("智能调度还没配好，没法判断订单该不该接"),
};
const problem_text = (item) => PROBLEMS[item.rule]?.(item) || item.message || item.rule;
const CODE_STATES = { active: ["success", t("可用")], spent: ["neutral", t("已用完")], expired: ["neutral", t("已过期")], revoked: ["neutral", t("已作废")] };
const code_state = (code) => code.state === "active" && code.remaining <= 0 ? "spent" : code.state;
// An order's own state on the computer (runner/orders.mjs), and a turn's.
const ORDER_STATES = { review: t("待你决定"), starting: t("在做"), running: t("在做"), archiving: t("在做"), held: t("待放行"),
  succeeded: t("已交付"), declined: t("没接"), failed: t("没做成") };
const TURN_STATES = { received: t("已收到"), working: t("在做"), checking: t("在做"), held: t("待放行"), done: t("已交付"), declined: t("没接"), failed: t("没做成") };
const DECISION_LABELS = { accept: t("接"), decline: t("不接"), release: t("放行"), return: t("退回") };

const tab = ref("links");
const filter = ref(ALL);
const code_filter = ref(ALL);
const busy = ref("");
const loading = ref(false);
const creating = ref(false);
const new_room = ref("");
const form = ref({ title: "", intro: "", followups: 3 });
const key_form = ref({ link_id: "", count: 1, credits: 3, days: 30, note: "" });
const qr_link = ref("");
const revoking_link = ref(null);
const revoking_code = ref(null);

const links = computed(() => order_links_state.links || []);
const link_of = (link_id) => links.value.find((link) => link.link_id === link_id) || null;
const rooms_by_id = computed(() => new Map((view.value.rooms || []).map((room) => [room.id, room])));
const room_title = (room_id) => rooms_by_id.value.get(room_id)?.title || t("房间已不在");
const link_title = (link_id) => link_of(link_id)?.title || t("已下架的服务");
const in_filter = (item) => filter.value === ALL || item.link_id === filter.value;
const shown_links = computed(() => links.value.filter(in_filter));
const all_codes = computed(() => (order_links_state.codes || []).filter(in_filter));
const shown_codes = computed(() => all_codes.value.filter((code) => code_filter.value === ALL || code_state(code) === code_filter.value));
const code_of = (code_id) => (order_links_state.codes || []).find((code) => code.code_id === code_id) || null;
const order_waits = (order) => (order.turns || []).some((turn) => waiting_decisions(order, turn));
// Waiting orders first, then the newest.
const shown_orders = computed(() => (order_links_state.orders || []).filter(in_filter)
  .sort((a, b) => Number(order_waits(b)) - Number(order_waits(a)) || (b.created_at || 0) - (a.created_at || 0)));
const waiting_count = computed(() => (order_links_state.orders || []).filter(order_waits).length);

const filter_items = computed(() => [{ label: t("全部服务"), value: ALL },
  ...links.value.map((link) => ({ label: `${link.title} · ${room_title(link.room_id)}`, value: link.link_id }))]);
const tab_items = computed(() => [
  { label: t("服务"), value: "links", icon: "i-lucide-link", badge: shown_links.value.length || undefined },
  { label: t("使用码"), value: "codes", icon: "i-lucide-key-round", badge: all_codes.value.length || undefined },
  { label: t("订单"), value: "orders", icon: "i-lucide-inbox", badge: waiting_count.value || undefined },
]);
const code_filter_items = computed(() => [ALL, "active", "spent", "expired", "revoked"].map((value) => ({ value,
  label: value === ALL ? t("全部") : CODE_STATES[value][1], count: value === ALL ? all_codes.value.length : all_codes.value.filter((code) => code_state(code) === value).length })));

// ---- Opening a new link from a room ----
const order_folders = computed(() => new Set((view.value.folders || []).filter((folder) => folder.system_kind === ORDER_FOLDER_KIND).map((folder) => folder.id)));
const candidate_rooms = computed(() => (view.value.rooms || []).filter((room) => !room.system_kind && !room.archived && !order_folders.value.has(room.folder_id)));
// From `order-link-list`'s `rooms`: a room this computer has no setup for, or one without a workflow, cannot be picked.
function room_reason(room) {
  if (room_link(room.id)) return t("已上架");
  const rooms = order_links_state.rooms;
  if (!rooms) return "";
  if (!(room.id in rooms)) return t("这台电脑上没有这个房间的配置");
  return rooms[room.id] ? "" : t("没启用工作流");
}
const room_items = computed(() => candidate_rooms.value.map((room) => {
  const reason = room_reason(room);
  return { label: room.title, value: room.id, disabled: Boolean(reason), description: reason || undefined };
}));
const check = computed(() => new_room.value ? order_links_state.checks[new_room.value] || null : null);
const checks = computed(() => Object.keys(CHECKS).map((id) => ({ id, ...CHECKS[id], ...(check.value?.checks || []).find((item) => item.item === id) })));
const ready = computed(() => Boolean(check.value) && checks.value.every((item) => item.ok));
const checking = ref(false);
const create_reason = computed(() => !new_room.value ? t("先选一个房间") : !check.value ? t("正在检查…") : !ready.value ? t("先完成未通过的检查") : "");

async function check_room(room_id) {
  if (!room_id) return;
  checking.value = true;
  try {
    const result = await check_order_link(bridge, room_id);
    if (result.link) keep_link(result.link);
  } catch (failure) { bridge.notify("error", failure.message); }
  finally { if (room_id === new_room.value) checking.value = false; }
}
watch(new_room, (room_id) => { form.value = { title: "", intro: "", followups: 3 }; check_room(room_id); });
function start_creating() {
  creating.value = !creating.value;
  new_room.value = "";
}

// ---- Reading and acting ----
async function refresh() {
  loading.value = true;
  try { await Promise.all([load_order_links(bridge), load_order_detail(bridge)]); }
  catch (failure) { bridge.notify("error", failure.message); }
  finally { loading.value = false; }
}
watch(() => props.open, (open) => {
  if (!open) return;
  tab.value = props.waiting > 0 || waiting_count.value > 0 ? "orders" : "links";
  creating.value = false; qr_link.value = "";
  if (filter.value !== ALL && !link_of(filter.value)) filter.value = ALL;
  refresh();
}, { immediate: true });
watch(filter, (link_id) => { if (link_id !== ALL) key_form.value.link_id = link_id; });

/** Run one owner action under its own busy key; the shown state changes only with the computer's answer. */
async function run(key, work) {
  if (busy.value) return;
  busy.value = key;
  try { return await work(); }
  catch (failure) {
    bridge.notify("error", failure.message);
    // The room or the order changed after it was read: read again so the next try carries the new revision or turn.
    if (["room_changed", "turn_changed", "link_exists"].includes(failure.code)) { refresh(); check_room(new_room.value); }
  } finally { busy.value = ""; }
}
function create_link() {
  return run("create", async () => {
    const { title, intro, followups } = form.value;
    const result = await order_command(bridge, "order-link-create", new_room.value, { revision: check.value.revision, title, intro, followups });
    keep_link(result.link);
    creating.value = false; new_room.value = "";
    key_form.value.link_id = result.link.link_id;
    bridge.notify("info", t("已上架，服务链接可以发给对方了"));
  });
}
function set_link_state(link, action) {
  return run(`${action}:${link.link_id}`, async () => {
    const result = await order_command(bridge, `order-link-${action}`, "", { link_id: link.link_id });
    keep_link(result.link);
    if (action === "revoke" && filter.value === link.link_id) filter.value = ALL;
    bridge.notify("info", { pause: t("服务已暂停，对方暂时不能提交、追问或继续"), resume: t("服务已恢复"), revoke: t("服务已下架") }[action]);
  });
}
const key_link = computed(() => link_of(key_form.value.link_id) || (links.value.length === 1 ? links.value[0] : null));
const key_reason = computed(() => !links.value.length ? t("先上架一项服务") : !key_link.value ? t("先选服务") : "");
const key_link_items = computed(() => links.value.map((link) => ({ label: `${link.title} · ${room_title(link.room_id)}`, value: link.link_id })));
function create_codes() {
  return run("codes", async () => {
    const { count, credits, days, note } = key_form.value;
    const result = await order_command(bridge, "order-key-create", "", { link_id: key_link.value.link_id, count, credits, days, note });
    code_filter.value = ALL;
    await load_order_detail(bridge);
    bridge.notify("info", t("已生成 {count} 个使用码", { count: (result.codes || []).length }));
  });
}
function revoke_code(code) {
  return run(`code:${code.code_id}`, async () => {
    await order_command(bridge, "order-key-revoke", "", { code_id: code.code_id });
    await load_order_detail(bridge);
    bridge.notify("info", t("使用码已作废"));
  });
}
function decide(order, turn, decision) {
  return run(`decide:${order.order_id}`, async () => {
    await order_command(bridge, "order-decide", "", { order_id: order.order_id, turn: turn.seq, decision });
    await Promise.all([load_order_detail(bridge), load_order_links(bridge)]);
  });
}
async function copy(text, message) {
  try { await navigator.clipboard.writeText(text); bridge.notify("info", message); }
  catch { bridge.notify("error", t("复制失败，请手动选中后复制")); }
}
// Codes made before the plain code was kept show only their last 4 characters and cannot be copied.
const copy_reason = (code) => !code.code ? t("这个码生成得早，只存了末 4 位，不能复制") : "";
const link_with_code = (code) => t("打开 {url} ，输入使用码 {code}", { url: link_of(code.link_id)?.url || "", code: code.code });
function open_settings(target) {
  const room = rooms_by_id.value.get(new_room.value);
  emit("update:open", false);
  emit("settings", { room, target });
}

const time_text = (value) => value ? format_datetime(value, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
const qr_svg = computed(() => qr_link.value ? renderSVG(link_of(qr_link.value)?.url || "", { border: 1 }) : "");
// A follow-up or a continuation is one typed text; a new order is the job's fields.
function turn_text(turn) {
  const input = turn.input ?? turn.text;
  if (typeof input === "string") return input;
  const entries = Object.entries(input || {});
  if (entries.length === 1) return String(entries[0][1]);
  return entries.map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join("、") : value}`).join("\n");
}
function result_text(result) {
  const entries = Object.entries(result || {});
  return entries.length === 1 && typeof entries[0][1] === "string" ? entries[0][1] : JSON.stringify(result, null, 2);
}
const turn_kind = (turn, order) => turn.seq === 0 ? (order.parent_order_id ? t("继续") : t("需求")) : t("追问 {count}", { count: turn.seq });
const current_turn = (order) => (order.turns || []).find((turn) => waiting_decisions(order, turn)) || null;
</script>

<template>
  <UModal :open="open" :title="t('已上架')" :description="t('每项服务用一个房间作配置；对方打开服务链接，凭你发的使用码下单，交付成功才扣次数。')"
    :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal order-manage-dialog', body: 'dialog-body order-manage-body' }"
    @update:open="emit('update:open', $event)">
    <template #body>
      <div class="order-manage" :aria-busy="loading">
        <div class="order-manage-bar">
          <div class="order-manage-filter"><USelect v-model="filter" :items="filter_items" size="sm" class="w-full" :aria-label="t('按服务筛选')" /></div>
          <UButton icon="i-lucide-refresh-cw" size="sm" color="neutral" variant="ghost" :loading="loading" :aria-label="t('刷新')" :title="t('刷新')" @click="refresh" />
        </div>
        <UTabs v-model="tab" :items="tab_items" :content="false" variant="pill" color="neutral" size="sm" class="order-manage-tabs" :aria-label="t('已上架的服务')" />

        <div v-if="tab === 'links'" class="order-manage-panel">
          <div class="order-manage-actions">
            <UButton size="sm" color="primary" variant="soft" :icon="creating ? 'i-lucide-x' : 'i-lucide-plus'" :label="creating ? t('取消') : t('上架服务')" @click="start_creating" />
          </div>
          <section v-if="creating" class="order-manage-new">
            <label class="order-link-field is-wide">{{ t("用哪个房间作配置") }}
              <USelectMenu v-model="new_room" :items="room_items" value-key="value" :placeholder="t('选一个启用了工作流的房间')" :search-input="{ placeholder: t('搜索房间') }" size="sm" class="w-full" />
            </label>
            <ul class="order-link-checks">
              <li v-for="item in checks" :key="item.id">
                <UIcon :name="!check ? 'i-lucide-circle-dashed' : item.ok ? 'i-lucide-circle-check' : 'i-lucide-circle-x'" class="order-link-check-icon" :class="{ 'is-ok': check && item.ok, 'is-bad': check && !item.ok }" />
                <span class="order-link-check-text"><strong>{{ item.label }}</strong><small v-if="check && !item.ok">{{ (item.problems || []).map(problem_text).join("；") }}</small></span>
                <UButton size="xs" color="neutral" variant="soft" :label="t('去设置')" :disabled="!check || item.ok" :title="!check || item.ok ? t('这一项已通过') : ''" @click="open_settings(item.target)" />
              </li>
            </ul>
            <div class="order-link-form">
              <label class="order-link-field">{{ t("标题") }}<UInput v-model="form.title" :maxlength="80" :placeholder="t('默认用工作流名称')" /></label>
              <label class="order-link-field">{{ t("每次可追问几次") }}<UInput v-model.number="form.followups" type="number" :min="0" :max="FOLLOWUPS_MAX" /></label>
              <label class="order-link-field is-wide">{{ t("说明（对方会看到）") }}<UTextarea v-model="form.intro" :maxlength="1000" :rows="2" :placeholder="t('默认用工作流说明')" /></label>
            </div>
            <p class="order-link-note">{{ t("对方提交的内容和交付的结果会经过 Cloudflare 中转，和远程访问一样。") }}</p>
            <div class="order-manage-actions">
              <UButton color="primary" size="sm" icon="i-lucide-link" :label="t('上架')" :loading="busy === 'create' || checking" :disabled="Boolean(create_reason)" :title="create_reason" @click="create_link" />
              <small v-if="create_reason" class="order-link-reason">{{ create_reason }}</small>
            </div>
          </section>
          <p v-if="!shown_links.length" class="order-link-empty">{{ order_links_state.links ? t("还没有上架的服务。点“上架服务”，选一个启用了工作流的房间。") : t("正在读取…") }}</p>
          <article v-for="link in shown_links" :key="link.link_id" class="order-manage-card">
            <div class="order-manage-card-head">
              <strong>{{ link.title }}</strong>
              <UBadge size="sm" variant="soft" :color="link.state === 'paused' ? 'neutral' : 'success'">{{ link.state === "paused" ? t("已暂停") : t("上架中") }}</UBadge>
              <UBadge v-if="link.waiting" size="sm" variant="soft" color="warning">{{ t("{count} 张待处理", { count: link.waiting }) }}</UBadge>
            </div>
            <small class="order-manage-meta">{{ t("配置来自「{room}」 · 工作流 {workflow} · {codes} 个可用码 · {orders} 单", { room: room_title(link.room_id), workflow: link.workflow || "—", codes: link.codes ?? 0, orders: link.orders ?? 0 }) }}</small>
            <div class="order-link-url">
              <input :value="link.url || ''" readonly :aria-label="t('公开链接')" @focus="$event.target.select()" />
              <UButton icon="i-lucide-copy" size="xs" color="neutral" variant="soft" :aria-label="t('复制链接')" :title="t('复制链接')" :disabled="!link.url" @click="copy(link.url, t('已复制链接'))" />
              <UButton icon="i-lucide-qr-code" size="xs" color="neutral" variant="soft" :aria-label="t('二维码')" :title="t('二维码')" :disabled="!link.url" @click="qr_link = qr_link === link.link_id ? '' : link.link_id" />
              <UButton icon="i-lucide-external-link" size="xs" color="neutral" variant="soft" :aria-label="t('自己试一单')" :title="t('自己试一单')" :disabled="!link.url" :to="link.url || undefined" target="_blank" rel="noopener noreferrer" />
            </div>
            <div v-if="qr_link === link.link_id && qr_svg" class="order-link-qr" role="img" :aria-label="t('链接二维码')" v-html="qr_svg" />
            <div class="order-manage-actions">
              <UButton size="xs" color="neutral" variant="soft" :icon="link.state === 'paused' ? 'i-lucide-play' : 'i-lucide-pause'" :label="link.state === 'paused' ? t('恢复服务') : t('暂停服务')"
                :loading="busy === `pause:${link.link_id}` || busy === `resume:${link.link_id}`" @click="set_link_state(link, link.state === 'paused' ? 'resume' : 'pause')" />
              <UButton size="xs" color="neutral" variant="soft" icon="i-lucide-key-round" :label="t('发使用码')" @click="key_form.link_id = link.link_id; tab = 'codes'" />
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-link-2-off" :label="t('下架')" @click="revoking_link = link" />
            </div>
          </article>
        </div>

        <div v-else-if="tab === 'codes'" class="order-manage-panel">
          <form class="order-link-form order-link-key-form" @submit.prevent="create_codes">
            <label class="order-link-field is-wide">{{ t("给哪项服务") }}<USelect :model-value="key_link?.link_id" :items="key_link_items" :placeholder="t('选服务')" size="sm" :disabled="!links.length" @update:model-value="key_form.link_id = $event" /></label>
            <label class="order-link-field">{{ t("生成几个") }}<UInput v-model.number="key_form.count" type="number" :min="1" :max="CODES_MAX" :disabled="!links.length" /></label>
            <label class="order-link-field">{{ t("每个几次") }}<UInput v-model.number="key_form.credits" type="number" :min="1" :disabled="!links.length" /></label>
            <label class="order-link-field">{{ t("有效天数") }}<UInput v-model.number="key_form.days" type="number" :min="1" :disabled="!links.length" /></label>
            <label class="order-link-field">{{ t("备注（给了谁）") }}<UInput v-model="key_form.note" :maxlength="80" :disabled="!links.length" /></label>
            <UButton type="submit" size="sm" color="primary" variant="soft" icon="i-lucide-key-round" :label="t('发使用码')" :loading="busy === 'codes'" :disabled="Boolean(key_reason)" :title="key_reason" class="order-link-key-submit" />
          </form>
          <div class="order-manage-chips" role="group" :aria-label="t('按状态筛选')">
            <UButton v-for="item in code_filter_items" :key="item.value" size="xs" color="neutral" :variant="code_filter === item.value ? 'solid' : 'ghost'" @click="code_filter = item.value">{{ item.label }} {{ item.count }}</UButton>
          </div>
          <p v-if="!shown_codes.length" class="order-link-empty">{{ !order_links_state.codes ? t("正在读取…") : all_codes.length ? t("没有这个状态的使用码。") : links.length ? t("还没有使用码。") : t("上架服务后可以发使用码。") }}</p>
          <ul class="order-link-list">
            <li v-for="code in shown_codes" :key="code.code_id" class="order-link-row">
              <span class="order-link-row-main">
                <strong><code class="order-link-code">{{ code.code || `…${code.tail}` }}</code><UBadge size="sm" variant="soft" :color="CODE_STATES[code_state(code)]?.[0] || 'neutral'">{{ CODE_STATES[code_state(code)]?.[1] || code.state }}</UBadge></strong>
                <small>{{ code.note || t("未备注") }}<template v-if="filter === 'all'"> · {{ link_title(code.link_id) }}</template></small>
                <small>{{ t("剩余 {left}/{total} 次 · {time} 到期 · 最近使用 {used}", { left: code.remaining, total: code.credits, time: time_text(code.expires_at), used: time_text(code.last_used_at) }) }}</small>
              </span>
              <span class="order-link-copy" :title="copy_reason(code) || t('复制使用码')"><UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-copy" :aria-label="t('复制使用码')" :disabled="!code.code" @click="copy(code.code, t('已复制使用码'))" /></span>
              <span class="order-link-copy" :title="copy_reason(code) || (link_of(code.link_id)?.url ? '' : t('服务已下架'))"><UButton size="xs" color="neutral" variant="soft" icon="i-lucide-send" :label="t('复制链接加码')" :disabled="!code.code || !link_of(code.link_id)?.url" @click="copy(link_with_code(code), t('已复制链接和使用码'))" /></span>
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-ban" :aria-label="t('作废使用码')" :title="code.state === 'revoked' ? t('已作废') : t('作废使用码')" :disabled="code.state === 'revoked' || busy === `code:${code.code_id}`" @click="revoking_code = code" />
            </li>
          </ul>
        </div>

        <div v-else class="order-manage-panel">
          <p v-if="!shown_orders.length" class="order-link-empty">{{ order_links_state.orders ? t("还没有订单。") : t("正在读取…") }}</p>
          <article v-for="order in shown_orders" :key="order.order_id" class="order-link-order" :class="{ 'is-waiting': order_waits(order) }">
            <div class="order-link-order-head">
              <strong>{{ order.parent_order_id ? t("继续") : t("新单") }} · {{ time_text(order.created_at) }}</strong>
              <UBadge size="sm" variant="soft" :color="order_waits(order) ? 'warning' : 'neutral'">{{ ORDER_STATES[order.state] || order.state }}</UBadge>
              <small>{{ link_title(order.link_id) }} · …{{ code_of(order.code_id)?.tail || "????" }}<template v-if="code_of(order.code_id)?.note"> · {{ code_of(order.code_id).note }}</template> · {{ t("还可追问 {count} 次", { count: order.followups_left ?? 0 }) }}</small>
            </div>
            <div v-if="current_turn(order)" class="order-link-decide">
              <small>{{ order.waiting === "input" ? t("智能调度拿不准要不要接，等你决定。") : t("结果没过出口检查，放行后对方才能看到。") }}</small>
              <UButton v-for="decision in waiting_decisions(order, current_turn(order))" :key="decision" size="xs" :color="['accept', 'release'].includes(decision) ? 'primary' : 'neutral'" :variant="['accept', 'release'].includes(decision) ? 'solid' : 'soft'"
                :label="DECISION_LABELS[decision]" :disabled="busy === `decide:${order.order_id}`" @click="decide(order, current_turn(order), decision)" />
            </div>
            <details v-for="turn in order.turns || []" :key="turn.seq" class="order-link-turn" :open="Boolean(waiting_decisions(order, turn))">
              <summary>{{ turn_kind(turn, order) }} · {{ TURN_STATES[turn.state] || turn.state }}</summary>
              <pre class="order-link-text">{{ turn_text(turn) }}</pre>
              <pre v-if="turn.result" class="order-link-text is-result">{{ result_text(turn.result) }}</pre>
            </details>
          </article>
        </div>
      </div>
    </template>
  </UModal>
  <ConfirmDialog :open="Boolean(revoking_link)" :title="t('下架这项服务')" :description="t('下架后服务链接立即失效，对方不能再提交或追问；已经接下的单照常做完。之后可以重新上架，生成新链接。')"
    :confirm-label="t('下架')" danger @update:open="(value) => { if (!value) revoking_link = null; }" @confirm="set_link_state(revoking_link, 'revoke')" />
  <ConfirmDialog :open="Boolean(revoking_code)" :title="t('作废使用码 …{tail}', { tail: revoking_code?.tail || '' })" :description="t('作废后这个码不能再提交、追问或继续；它已有的记录保留。')"
    :confirm-label="t('作废使用码')" danger @update:open="(value) => { if (!value) revoking_code = null; }" @confirm="revoke_code(revoking_code)" />
</template>

<style scoped>
.order-manage { display: grid; grid-template-rows: auto auto minmax(0, 1fr); gap: 10px; height: 100%; min-height: 0; }
.order-manage-bar { display: flex; align-items: center; gap: 6px; }
.order-manage-filter { flex: 1; min-width: 0; }
.order-manage-tabs { min-height: 40px; }
.order-manage-panel { display: grid; align-content: start; gap: 10px; min-height: 0; overflow: auto; padding-right: 2px; }
.order-manage-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.order-manage-new { display: grid; gap: 10px; padding: 10px; border: 1px solid var(--ui-border); border-radius: 8px; }
.order-manage-card { display: grid; gap: 6px; padding: 10px; border: 1px solid var(--ui-border); border-radius: 8px; }
.order-manage-card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 14px; }
.order-manage-meta { color: var(--ui-text-muted); font-size: 12px; }
.order-manage-chips { display: flex; gap: 4px; flex-wrap: wrap; }
.order-link-checks, .order-link-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.order-link-checks li, .order-link-row { display: flex; align-items: center; gap: 8px; min-height: 40px; }
.order-link-row { padding: 6px 0; border-bottom: 1px solid var(--ui-border); }
.order-link-check-icon { flex: none; width: 18px; height: 18px; color: var(--ui-text-dimmed); }
.order-link-check-icon.is-ok { color: var(--ui-success); }
.order-link-check-icon.is-bad { color: var(--ui-error); }
.order-link-check-text, .order-link-row-main { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.order-link-check-text strong, .order-link-row-main strong { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; font-weight: 500; }
.order-link-check-text small, .order-link-row-main small, .order-link-note, .order-link-reason, .order-link-empty, .order-link-decide small { color: var(--ui-text-muted); font-size: 12px; }
.order-link-url { display: flex; align-items: center; gap: 6px; }
.order-link-url input { flex: 1; min-width: 0; padding: 5px 8px; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg-muted); font-size: 12px; }
.order-link-qr { width: 168px; padding: 8px; border-radius: 8px; background: #fff; }
.order-link-form { display: grid; grid-template-columns: 1fr 160px; gap: 10px; }
.order-link-key-form { grid-template-columns: repeat(3, minmax(0, 96px)) 1fr auto; align-items: end; }
.order-link-field { display: grid; gap: 4px; font-size: 12px; color: var(--ui-text-muted); }
.order-link-field.is-wide { grid-column: 1 / -1; }
.order-link-note, .order-link-empty { margin: 0; }
.order-link-copy { display: inline-flex; }
.order-link-code { font-family: ui-monospace, monospace; font-size: 13px; user-select: all; }
.order-link-order { display: grid; gap: 6px; padding: 8px 10px; border: 1px solid var(--ui-border); border-radius: 8px; }
.order-link-order.is-waiting { border-color: color-mix(in srgb, var(--ui-warning) 55%, transparent); }
.order-link-order-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; }
.order-link-order-head small { color: var(--ui-text-muted); font-size: 12px; }
.order-link-turn summary { cursor: pointer; font-size: 12px; color: var(--ui-text-muted); }
.order-link-text { margin: 4px 0; max-height: 180px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; }
.order-link-text.is-result { padding: 6px 8px; border-radius: 6px; background: var(--ui-bg-muted); }
.order-link-decide { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.order-link-decide small { flex: 1 1 auto; }
@media (max-width: 640px) {
  .order-link-form, .order-link-key-form { grid-template-columns: 1fr 1fr; }
  .order-link-key-submit { grid-column: 1 / -1; justify-self: start; }
  .order-link-row { flex-wrap: wrap; }
  .order-link-row-main { flex-basis: 100%; }
  .order-link-decide small { flex-basis: 100%; }
}
</style>

<style>
/* One height for every tab and state: the filter and the tabs stay where they are; the panel below scrolls. */
html[data-theme^="channel"] .channel-folder-modal.order-manage-dialog { max-width: 760px; height: min(760px, calc(100dvh - 2rem)); display: flex; flex-direction: column; }
html[data-theme^="channel"] .order-manage-dialog .order-manage-body { flex: 1; min-height: 0; overflow: hidden; }
</style>
