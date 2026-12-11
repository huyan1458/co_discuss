<script setup>
/**
 * "Open for orders" on one room (B2 §10.7): the pre-checks with a way to each setting, the room's one public link,
 * the usage codes handed out for it and the orders they brought, with the owner's decisions on the orders that wait.
 * Every state keeps the same four sections in the same places; what does not apply yet is greyed with the reason.
 * Whatever was read before is shown at once and refreshed quietly; results go to the corner notices.
 */
import { computed, inject, ref, watch } from "vue";
import { renderSVG } from "uqr";
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";
import { check_order_link, keep_link, load_link_detail, order_command, order_links_state, room_link, waiting_decisions } from "./order-links.js";
import ConfirmDialog from "./ConfirmDialog.vue";

const props = defineProps({ open: Boolean, room: { type: Object, default: null } });
const emit = defineEmits(["update:open", "settings"]);
const { bridge } = inject("discussion");

const FOLLOWUPS_MAX = 10;
const CODES_MAX = 50;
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
  member_unfit: (item) => t("卡片「{card}」的成员「{member}」不能接单", item),
  no_host: () => t("房间还没有主持人"),
  host_unfit: (item) => t("主持人「{member}」不能接单", item),
  manual: (item) => t("「{member}」是手动接入，接单要由本机直接启动", item),
  own_window: (item) => t("「{member}」接的是原窗口，接单要由本机直接启动", item),
  project_preset: (item) => t("「{member}」用的是项目预设，订单在空目录里跑，用不了", item),
  project_files: (item) => t("「{member}」的软件不能在订单的空目录里工作", item),
  subscription_cli: (item) => t("「{member}」的接入方式不能接单", item),
  unavailable: (item) => t("「{member}」现在用不了：{message}", { member: item.member, message: item.message || "" }),
  site_unbound: () => t("这台电脑还没有接入线上站点，对方打不开链接"),
  scheduler_unconfigured: () => t("智能调度还没配好，没法判断该不该接单"),
};
const problem_text = (item) => PROBLEMS[item.rule]?.(item) || item.message || item.rule;
const CODE_STATES = { active: ["success", t("可用")], spent: ["neutral", t("已用完")], expired: ["neutral", t("已过期")], revoked: ["neutral", t("已作废")] };
const code_state = (code) => code.state === "active" && code.remaining <= 0 ? "spent" : code.state;
// An order's own state on the computer (runner/orders.mjs), and a turn's.
const ORDER_STATES = { review: t("待你决定"), starting: t("在做"), running: t("在做"), archiving: t("在做"), held: t("待放行"),
  succeeded: t("已交付"), declined: t("没接"), failed: t("没做成") };
const TURN_STATES = { received: t("已收到"), working: t("在做"), checking: t("在做"), held: t("待放行"), done: t("已交付"), declined: t("没接"), failed: t("没做成") };
const DECISION_LABELS = { accept: t("接"), decline: t("不接"), release: t("放行"), return: t("退回") };

const room_id = computed(() => props.room?.id || "");
const link = computed(() => room_link(room_id.value));
const check = computed(() => order_links_state.checks[room_id.value] || null);
const checks = computed(() => Object.keys(CHECKS).map((id) => ({ id, ...CHECKS[id], ...(check.value?.checks || []).find((item) => item.item === id) })));
const ready = computed(() => Boolean(check.value) && checks.value.every((item) => item.ok));
const codes = computed(() => link.value ? order_links_state.codes[link.value.link_id] || null : null);
const orders = computed(() => link.value ? order_links_state.orders[link.value.link_id] || null : null);
const paused = computed(() => link.value?.state === "paused");

const checking = ref(false);
const form = ref({ title: "", intro: "", followups: 3 });
const key_form = ref({ count: 1, credits: 3, days: 30, note: "" });
const made_codes = ref([]);
const busy = ref("");
const qr_open = ref(false);
const revoking_link = ref(false);
const revoking_code = ref(null);

const time_text = (value) => value ? format_datetime(value, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "—";
const qr_svg = computed(() => qr_open.value && link.value?.url ? renderSVG(link.value.url, { border: 1 }) : "");
const create_reason = computed(() => !check.value ? t("正在检查…") : !ready.value ? t("先完成上面未通过的检查") : "");
const key_reason = computed(() => !link.value ? t("先生成链接") : "");

/** Re-read the checks, the link and, when there is one, its codes and orders; shown data stays meanwhile. */
async function refresh() {
  const id = room_id.value;
  if (!id) return;
  checking.value = true;
  try {
    const result = await check_order_link(bridge, id);
    // The check names the room's current link; none means it was revoked elsewhere.
    if (result.link) keep_link(result.link);
    else if ("link" in result) order_links_state.links = (order_links_state.links || []).filter((item) => item.room_id !== id);
    if (link.value) await load_link_detail(bridge, link.value);
  } catch (failure) { bridge.notify("error", failure.message); }
  finally { if (id === room_id.value) checking.value = false; }
}
watch(() => [props.open, room_id.value], ([open]) => {
  if (!open) return;
  made_codes.value = []; qr_open.value = false;
  refresh();
}, { immediate: true });

/** Run one owner action under its own busy key; the shown state changes only with the computer's answer. */
async function run(key, work) {
  if (busy.value) return;
  busy.value = key;
  try { return await work(); }
  catch (failure) {
    bridge.notify("error", failure.message);
    // The room or the order changed after it was read: read again so the next try carries the new revision or turn.
    if (["room_changed", "turn_changed", "link_exists"].includes(failure.code)) refresh();
  } finally { busy.value = ""; }
}

function create_link() {
  return run("create", async () => {
    const { title, intro, followups } = form.value;
    const result = await order_command(bridge, "order-link-create", room_id.value, { revision: check.value.revision, title, intro, followups });
    keep_link(result.link);
    order_links_state.codes[result.link.link_id] = [];
    order_links_state.orders[result.link.link_id] = [];
    bridge.notify("info", t("已开放接单，链接可以发给对方了"));
  });
}
function set_link_state(action) {
  return run(action, async () => {
    const result = await order_command(bridge, `order-link-${action}`, room_id.value, { link_id: link.value.link_id });
    keep_link(result.link);
    if (action === "revoke") refresh();
    bridge.notify("info", { pause: t("链接已暂停，对方暂时不能提交、追问或继续"), resume: t("链接已恢复"), revoke: t("链接已作废") }[action]);
  });
}
function create_codes() {
  return run("codes", async () => {
    const { count, credits, days, note } = key_form.value;
    const result = await order_command(bridge, "order-key-create", room_id.value, { link_id: link.value.link_id, count, credits, days, note });
    made_codes.value = (result.codes || []).map((item) => item.code);
    await load_link_detail(bridge, link.value);
  });
}
function revoke_code(code) {
  return run(`code:${code.code_id}`, async () => {
    await order_command(bridge, "order-key-revoke", room_id.value, { code_id: code.code_id });
    await load_link_detail(bridge, link.value);
    bridge.notify("info", t("使用码已作废"));
  });
}
function decide(order, turn, decision) {
  return run(`decide:${order.order_id}`, async () => {
    await order_command(bridge, "order-decide", room_id.value, { order_id: order.order_id, turn: turn.seq, decision });
    await load_link_detail(bridge, link.value);
  });
}
async function copy(text, message) {
  try { await navigator.clipboard.writeText(text); bridge.notify("info", message); }
  catch { bridge.notify("error", t("复制失败，请手动选中后复制")); }
}

// Orders grouped by the code that brought them, codes in list order; an order whose code is gone still shows.
const order_groups = computed(() => {
  const groups = new Map();
  for (const order of orders.value || []) {
    if (!groups.has(order.code_id)) groups.set(order.code_id, { code_id: order.code_id, tail: code_of(order.code_id)?.tail || "????", orders: [] });
    groups.get(order.code_id).orders.push(order);
  }
  return [...groups.values()];
});
const code_of = (code_id) => (codes.value || []).find((code) => code.code_id === code_id) || null;
const order_waits = (order) => (order.turns || []).some((turn) => waiting_decisions(order, turn));
// A follow-up or a continuation is one typed text; a new order is the job's fields.
function turn_text(turn) {
  const input = turn.input ?? turn.text;
  if (typeof input === "string") return input;
  const entries = Object.entries(input || {});
  if (entries.length === 1 && entries[0][0] === "text") return String(entries[0][1]);
  return entries.map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join("、") : value}`).join("\n");
}
const turn_kind = (turn, order) => turn.seq === 0 ? (order.parent_order_id ? t("继续") : t("需求")) : t("追问 {count}", { count: turn.seq });
</script>

<template>
  <UModal :open="open" :title="t('开放接单「{name}」', { name: room?.title || '' })"
    :description="t('对方打开公开链接，输入你发的使用码后提交需求；每单在新的空目录里按这个房间的配置跑，交付成功才扣次数。')"
    :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal order-link-dialog', body: 'dialog-body' }"
    @update:open="emit('update:open', $event)">
    <template #body>
      <div class="order-link" :aria-busy="checking">
        <section class="order-link-section">
          <h3>{{ t("前置检查") }}<UButton icon="i-lucide-refresh-cw" size="xs" color="neutral" variant="ghost" :loading="checking" :aria-label="t('重新检查')" :title="t('重新检查')" @click="refresh" /></h3>
          <ul class="order-link-checks">
            <li v-for="item in checks" :key="item.id">
              <UIcon :name="!check ? 'i-lucide-circle-dashed' : item.ok ? 'i-lucide-circle-check' : 'i-lucide-circle-x'" class="order-link-check-icon" :class="{ 'is-ok': check && item.ok, 'is-bad': check && !item.ok }" />
              <span class="order-link-check-text"><strong>{{ item.label }}</strong><small v-if="check && !item.ok">{{ (item.problems || []).map(problem_text).join("；") }}</small></span>
              <UButton size="xs" color="neutral" variant="soft" :label="t('去设置')" :disabled="!check || item.ok" :title="!check || item.ok ? t('这一项已通过') : ''" @click="emit('settings', item.target)" />
            </li>
          </ul>
        </section>

        <section class="order-link-section">
          <h3>{{ t("公开链接") }}<UBadge v-if="link" size="sm" variant="soft" :color="paused ? 'neutral' : 'success'">{{ paused ? t("已暂停") : t("接单中") }}</UBadge></h3>
          <div class="order-link-url">
            <input :value="link ? link.url : ''" :placeholder="t('生成后显示在这里')" readonly :aria-label="t('公开链接')" @focus="$event.target.select()" />
            <UButton icon="i-lucide-copy" size="xs" color="neutral" variant="soft" :label="t('复制')" :disabled="!link" @click="copy(link.url, t('已复制链接'))" />
            <UButton icon="i-lucide-qr-code" size="xs" color="neutral" variant="soft" :aria-label="t('二维码')" :title="t('二维码')" :disabled="!link" @click="qr_open = !qr_open" />
            <UButton icon="i-lucide-external-link" size="xs" color="neutral" variant="soft" :label="t('自己试一单')" :disabled="!link" :to="link?.url" target="_blank" rel="noopener noreferrer" />
          </div>
          <div v-if="qr_svg" class="order-link-qr" role="img" :aria-label="t('链接二维码')" v-html="qr_svg" />
          <div class="order-link-form">
            <label class="order-link-field">{{ t("标题") }}<UInput :model-value="link ? link.title : form.title" :maxlength="80" :placeholder="t('默认用工作流名称')" :disabled="Boolean(link)" @update:model-value="form.title = $event" /></label>
            <label class="order-link-field">{{ t("每次可追问几次") }}<UInput :model-value="link ? link.followups : form.followups" type="number" :min="0" :max="FOLLOWUPS_MAX" :disabled="Boolean(link)" @update:model-value="form.followups = Number($event)" /></label>
            <label class="order-link-field is-wide">{{ t("说明（对方会看到）") }}<UTextarea :model-value="link ? link.intro : form.intro" :maxlength="1000" :rows="2" :placeholder="t('默认用工作流说明')" :disabled="Boolean(link)" @update:model-value="form.intro = $event" /></label>
          </div>
          <p class="order-link-note">{{ t("对方提交的内容和交付的结果会经过 Cloudflare 中转，和远程访问一样。") }}</p>
          <div class="order-link-actions">
            <UButton v-if="!link" color="primary" size="sm" icon="i-lucide-link" :label="t('生成链接')" :loading="busy === 'create'" :disabled="Boolean(create_reason)" :title="create_reason" @click="create_link" />
            <UButton v-else color="primary" size="sm" :icon="paused ? 'i-lucide-play' : 'i-lucide-pause'" :label="paused ? t('恢复链接') : t('暂停链接')" :loading="busy === 'pause' || busy === 'resume'" @click="set_link_state(paused ? 'resume' : 'pause')" />
            <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-link-2-off" :label="t('作废链接')" :disabled="!link" :title="link ? '' : t('先生成链接')" @click="revoking_link = true" />
            <small v-if="create_reason && !link" class="order-link-reason">{{ create_reason }}</small>
          </div>
        </section>

        <section class="order-link-section" :class="{ 'is-idle': !link }">
          <h3>{{ t("使用码") }}</h3>
          <form class="order-link-form order-link-key-form" @submit.prevent="create_codes">
            <label class="order-link-field">{{ t("生成几个") }}<UInput v-model.number="key_form.count" type="number" :min="1" :max="CODES_MAX" :disabled="!link" /></label>
            <label class="order-link-field">{{ t("每个几次") }}<UInput v-model.number="key_form.credits" type="number" :min="1" :disabled="!link" /></label>
            <label class="order-link-field">{{ t("有效天数") }}<UInput v-model.number="key_form.days" type="number" :min="1" :disabled="!link" /></label>
            <label class="order-link-field">{{ t("备注（给了谁）") }}<UInput v-model="key_form.note" :maxlength="80" :disabled="!link" /></label>
            <UButton type="submit" size="sm" color="primary" variant="soft" icon="i-lucide-key-round" :label="t('发使用码')" :loading="busy === 'codes'" :disabled="Boolean(key_reason)" :title="key_reason" class="order-link-key-submit" />
          </form>
          <div v-if="made_codes.length" class="order-link-made">
            <p>{{ t("使用码只显示这一次，请现在复制发给对方。") }}</p>
            <pre>{{ made_codes.join("\n") }}</pre>
            <UButton size="xs" icon="i-lucide-copy" color="primary" variant="soft" :label="t('复制全部')" @click="copy(made_codes.join('\n'), t('已复制 {count} 个使用码', { count: made_codes.length }))" />
          </div>
          <ul class="order-link-list">
            <li v-if="!codes || !codes.length" class="order-link-empty">{{ !link ? t("生成链接后可以发使用码。") : codes ? t("还没有使用码。") : t("正在读取…") }}</li>
            <li v-for="code in codes || []" :key="code.code_id" class="order-link-row">
              <span class="order-link-code">…{{ code.tail }}</span>
              <span class="order-link-row-main"><strong>{{ code.note || t("未备注") }}<UBadge size="sm" variant="soft" :color="CODE_STATES[code_state(code)]?.[0] || 'neutral'">{{ CODE_STATES[code_state(code)]?.[1] || code.state }}</UBadge></strong>
                <small>{{ t("剩余 {left}/{total} 次 · {time} 到期 · 最近使用 {used}", { left: code.remaining, total: code.credits, time: time_text(code.expires_at), used: time_text(code.last_used_at) }) }}</small></span>
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-ban" :aria-label="t('作废使用码')" :title="code.state === 'revoked' ? t('已作废') : t('作废使用码')" :disabled="code.state === 'revoked' || busy === `code:${code.code_id}`" @click="revoking_code = code" />
            </li>
          </ul>
        </section>

        <section class="order-link-section" :class="{ 'is-idle': !link }">
          <h3>{{ t("订单") }}</h3>
          <p v-if="!orders || !orders.length" class="order-link-empty">{{ !link ? t("开放接单后，对方提交的单会列在这里。") : orders ? t("还没有订单。") : t("正在读取…") }}</p>
          <div v-for="group in order_groups" :key="group.code_id" class="order-link-group">
            <h4>…{{ group.tail }}<small v-if="code_of(group.code_id)?.note"> · {{ code_of(group.code_id).note }}</small></h4>
            <article v-for="order in group.orders" :key="order.order_id" class="order-link-order" :class="{ 'is-waiting': order_waits(order) }">
              <div class="order-link-order-head">
                <strong>{{ order.parent_order_id ? t("继续") : t("新单") }} · {{ time_text(order.created_at) }}</strong>
                <UBadge size="sm" variant="soft" :color="order_waits(order) ? 'warning' : 'neutral'">{{ ORDER_STATES[order.state] || order.state }}</UBadge>
                <small>{{ t("还可追问 {count} 次", { count: order.followups_left ?? 0 }) }}</small>
              </div>
              <details v-for="turn in order.turns || []" :key="turn.seq" class="order-link-turn" :open="Boolean(waiting_decisions(order, turn))">
                <summary>{{ turn_kind(turn, order) }} · {{ TURN_STATES[turn.state] || turn.state }}</summary>
                <pre class="order-link-text">{{ turn_text(turn) }}</pre>
                <pre v-if="turn.result" class="order-link-text is-result">{{ JSON.stringify(turn.result, null, 2) }}</pre>
                <div v-if="waiting_decisions(order, turn)" class="order-link-decide">
                  <small>{{ order.waiting === "input" ? t("智能调度拿不准要不要接，等你决定。") : t("结果没过出口检查，放行后对方才能看到。") }}</small>
                  <UButton v-for="decision in waiting_decisions(order, turn)" :key="decision" size="xs" :color="['accept', 'release'].includes(decision) ? 'primary' : 'neutral'" :variant="['accept', 'release'].includes(decision) ? 'solid' : 'soft'"
                    :label="DECISION_LABELS[decision]" :disabled="busy === `decide:${order.order_id}`" @click="decide(order, turn, decision)" />
                </div>
              </details>
            </article>
          </div>
        </section>
      </div>
    </template>
  </UModal>
  <ConfirmDialog :open="revoking_link" :title="t('作废这条接单链接')" :description="t('作废后链接立即失效，对方不能再提交或追问；已经接下的单照常做完。之后可以重新开放，生成新链接。')"
    :confirm-label="t('作废链接')" danger @update:open="(value) => { if (!value) revoking_link = false; }" @confirm="set_link_state('revoke')" />
  <ConfirmDialog :open="Boolean(revoking_code)" :title="t('作废使用码 …{tail}', { tail: revoking_code?.tail || '' })" :description="t('作废后这个码不能再提交、追问或继续；它已有的记录保留。')"
    :confirm-label="t('作废使用码')" danger @update:open="(value) => { if (!value) revoking_code = null; }" @confirm="revoke_code(revoking_code)" />
</template>

<style scoped>
.order-link { display: grid; gap: 18px; }
.order-link-section { display: grid; gap: 10px; }
.order-link-section.is-idle { opacity: .72; }
.order-link-section h3 { display: flex; align-items: center; gap: 8px; margin: 0; font-weight: 600; }
.order-link-section h4 { margin: 4px 0; font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
.order-link-section h4 small { color: var(--ui-text-muted); font-weight: 400; }
.order-link-checks, .order-link-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.order-link-checks li, .order-link-row { display: flex; align-items: center; gap: 10px; min-height: 40px; }
.order-link-check-icon { flex: none; width: 18px; height: 18px; color: var(--ui-text-dimmed); }
.order-link-check-icon.is-ok { color: var(--ui-success); }
.order-link-check-icon.is-bad { color: var(--ui-error); }
.order-link-check-text, .order-link-row-main { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.order-link-check-text strong, .order-link-row-main strong { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; font-weight: 500; }
.order-link-check-text small, .order-link-row-main small, .order-link-note, .order-link-reason, .order-link-empty, .order-link-decide small { color: var(--ui-text-muted); font-size: 12px; }
.order-link-url { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.order-link-url input { flex: 1 1 220px; min-width: 0; padding: 5px 8px; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg-muted); font-size: 12px; }
.order-link-qr { width: 168px; padding: 8px; border-radius: 8px; background: #fff; }
.order-link-form { display: grid; grid-template-columns: 1fr 160px; gap: 10px; }
.order-link-key-form { grid-template-columns: repeat(3, minmax(0, 96px)) 1fr auto; align-items: end; }
.order-link-field { display: grid; gap: 4px; font-size: 12px; color: var(--ui-text-muted); }
.order-link-field.is-wide { grid-column: 1 / -1; }
.order-link-note, .order-link-empty { margin: 0; }
.order-link-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.order-link-made { display: grid; gap: 6px; padding: 10px; border-radius: 8px; background: color-mix(in srgb, var(--ui-warning) 10%, transparent); }
.order-link-made p { margin: 0; font-size: 12px; color: var(--ui-warning); }
.order-link-made pre { margin: 0; font-size: 13px; user-select: all; }
.order-link-made > :last-child { justify-self: start; }
.order-link-code { flex: none; width: 56px; font-family: ui-monospace, monospace; font-size: 12px; color: var(--ui-text-muted); }
.order-link-group { display: grid; gap: 6px; }
.order-link-order { display: grid; gap: 4px; padding: 8px 10px; border: 1px solid var(--ui-border); border-radius: 8px; }
.order-link-order.is-waiting { border-color: color-mix(in srgb, var(--ui-warning) 55%, transparent); }
.order-link-order-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; }
.order-link-order-head small { margin-left: auto; color: var(--ui-text-muted); font-size: 12px; }
.order-link-turn summary { cursor: pointer; font-size: 12px; color: var(--ui-text-muted); }
.order-link-text { margin: 4px 0; max-height: 180px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; }
.order-link-text.is-result { padding: 6px 8px; border-radius: 6px; background: var(--ui-bg-muted); }
.order-link-decide { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.order-link-decide small { flex: 1 1 100%; }
@media (max-width: 640px) {
  .order-link-form, .order-link-key-form { grid-template-columns: 1fr 1fr; }
  .order-link-key-submit { grid-column: 1 / -1; justify-self: start; }
}
</style>

<style>
html[data-theme^="channel"] .channel-folder-modal.order-link-dialog { max-width: 640px; }
</style>
