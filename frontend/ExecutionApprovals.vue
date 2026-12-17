<script setup>
/**
 * The approval bar on a running execution card (plan 权限模型重构与平台内批准 §4.4): one row per tool request the member's
 * software asked to go beyond its level, with the tool, its input as sent (cut at 16,000 characters, as in a private
 * chat), 允许 / 拒绝 and the time left. Only the room's owner (this browser or a paired device) decides; anyone else
 * reads 等待房主批准. A decision shows at once and is undone with a notice if the computer refuses it.
 * Every state keeps one skeleton: the right side of the head has a fixed width, holding either the buttons or the
 * state's words, so nothing on the card moves between waiting, allowed, denied, expired and closed.
 *
 * Props: `execution` (a room execution with `id`, `waiting_approval` and `approvals[]`, empty for readers other than the owner: `request_id, tool_name, input_text, status,
 * decision, expires_at, created_at`), `roomId`, `canDecide`.
 */
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import { t } from "./i18n.js";

const INPUT_MAX = 16000;
const TICK_MS = 1000;
const props = defineProps({ execution: { type: Object, required: true }, roomId: { type: String, required: true }, canDecide: Boolean });
const { bridge } = inject("discussion");

// Decisions sent from this page, shown until the computer's own state catches up: request_id → "allowed" | "denied".
const sent = ref(new Map());
const now = ref(Date.now());
let timer = 0;

const STATE_LABELS = { allowed: t("已允许"), denied: t("已拒绝"), expired: t("已超时，按拒绝处理"), closed: t("已关闭") };
const time_ms = (value) => !value ? 0 : typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(value) || 0;
/** What a request shows now: this page's decision over a still-pending one, and a pending one past its time as expired. */
function state_of(item) {
  if (item.status === "pending" && sent.value.has(item.request_id)) return sent.value.get(item.request_id);
  // Decided by the owner and waiting for the runner to pass it on: shown as the decision.
  if (item.status === "queued") return item.decision === "allow" ? "allowed" : "denied";
  if (item.status === "pending" && time_ms(item.expires_at) <= now.value) return "expired";
  return item.status === "pending" ? "pending" : STATE_LABELS[item.status] ? item.status : "closed";
}
const items = computed(() => (props.execution.approvals || []).map((item) => {
  const text = String(item.input_text || "");
  return { ...item, state: state_of(item), text: text.length > INPUT_MAX ? `${text.slice(0, INPUT_MAX)}\n${t("……（参数过长，已截断）")}` : text };
}));
const pending = computed(() => items.value.some((item) => item.state === "pending"));
watch(pending, (value) => {
  clearInterval(timer);
  if (!value) return;
  // The clock stood still while nothing was waiting; catch it up before the first frame of a new request's countdown.
  now.value = Date.now();
  timer = setInterval(() => { now.value = Date.now(); }, TICK_MS);
}, { immediate: true });
onBeforeUnmount(() => clearInterval(timer));
// Once the computer reports a request as settled, this page's own record of it is no longer needed.
watch(() => props.execution.approvals, (list) => {
  const settled = (list || []).filter((item) => item.status !== "pending").map((item) => item.request_id);
  if (settled.some((id) => sent.value.has(id))) sent.value = new Map([...sent.value].filter(([id]) => !settled.includes(id)));
});
const seconds_left = (item) => Math.max(0, Math.ceil((time_ms(item.expires_at) - now.value) / 1000));

/** Show the decision at once; take it back with a notice if the computer refuses it. */
async function decide(item, decision) {
  if (item.state !== "pending" || sent.value.has(item.request_id)) return;
  sent.value = new Map(sent.value).set(item.request_id, decision === "allow" ? "allowed" : "denied");
  try {
    await bridge.decide_execution_approval(props.roomId, { execution_id: props.execution.id, request_id: item.request_id,
      tool_name: item.tool_name, input_text: item.input_text, expires_at: item.expires_at }, decision);
  } catch (failure) {
    const next = new Map(sent.value);
    next.delete(item.request_id);
    sent.value = next;
    bridge.notify("error", failure?.message || t("未能提交审批决定"));
  }
}
</script>

<template>
  <div v-if="items.length || execution.waiting_approval" class="exec-approvals" :aria-label="t('工具审批')">
    <!-- Readers other than the owner get no tool text, only that the member is waiting. -->
    <div v-if="!items.length" class="exec-approval" role="status">
      <div class="exec-approval-head"><strong class="exec-approval-tool"><UIcon name="i-lucide-shield-question" />{{ t("等待房主批准") }}</strong></div>
    </div>
    <div v-for="item in items" :key="item.request_id" class="exec-approval" :class="`is-${item.state}`" role="group" :aria-label="t('工具审批 · {tool}', { tool: item.tool_name })">
      <div class="exec-approval-head">
        <strong class="exec-approval-tool" :title="item.tool_name"><UIcon name="i-lucide-shield-question" />{{ t("工具审批") }} · {{ item.tool_name }}</strong>
        <span class="exec-approval-side" :role="item.state === 'pending' ? undefined : 'status'">
          <template v-if="item.state === 'pending' && canDecide">
            <span class="exec-approval-time">{{ t("剩余 {seconds} 秒", { seconds: seconds_left(item) }) }}</span>
            <UButton size="xs" color="primary" :label="t('允许')" @click="decide(item, 'allow')" />
            <UButton size="xs" color="neutral" variant="outline" :label="t('拒绝')" @click="decide(item, 'deny')" />
          </template>
          <span v-else-if="item.state === 'pending'" class="exec-approval-state">{{ t("等待房主批准 · 剩余 {seconds} 秒", { seconds: seconds_left(item) }) }}</span>
          <span v-else class="exec-approval-state">{{ STATE_LABELS[item.state] }}</span>
        </span>
      </div>
      <pre v-if="item.text" class="exec-approval-input">{{ item.text }}</pre>
    </div>
  </div>
</template>

<style scoped>
.exec-approvals { display: grid; gap: 6px; margin-top: 8px; }
.exec-approval { display: grid; gap: 4px; min-width: 0; padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--ui-warning, #e0a33a) 45%, var(--ui-border)); border-radius: 8px; background: color-mix(in srgb, var(--ui-warning, #e0a33a) 6%, transparent); font-size: 12px; }
.exec-approval:not(.is-pending) { border-color: var(--ui-border-muted); background: transparent; }
/* One line for the tool and one fixed-width side, whatever it holds, so a decision moves nothing. */
.exec-approval-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; min-width: 0; }
.exec-approval-tool { display: inline-flex; flex: 1 1 12em; align-items: center; gap: 6px; min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-weight: 600; white-space: nowrap; text-overflow: ellipsis; }
.exec-approval-tool > span { flex: none; width: 14px; height: 14px; color: var(--ui-warning, #e0a33a); }
.exec-approval-side { display: inline-flex; flex: none; align-items: center; justify-content: flex-end; gap: 6px; min-block-size: 28px; min-inline-size: 15.5em; }
.exec-approval-time { color: var(--ui-text-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.exec-approval-state { color: var(--ui-text-muted); white-space: nowrap; }
.is-allowed .exec-approval-state { color: var(--ui-success, #3fb27f); }
.is-denied .exec-approval-state, .is-expired .exec-approval-state { color: var(--ui-error); }
.exec-approval-input { max-height: 12lh; margin: 0; overflow: auto; color: var(--ui-text-toned); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; line-height: 16px; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
