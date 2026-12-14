<script setup>
/**
 * 待你确认 on the experience page (design: room 06ca7288ddcb #25969; flow: #25960, #25966).
 * Verified rule suggestions use the room's confirmation card. For legacy candidates "采纳" only marks one as chosen;
 * "提交" hands the chosen batch to MOSS, which merges it with the current rules once, and then it takes effect. A card
 * above the list follows the batch while it still needs the owner: merging, conflict or failed; once in effect it moves
 * to 最近 on the overview (with 撤销 there). Workflow suggestions stay in the list with 查看草稿 and are never merged.
 * Room strategies append to their source room on explicit approval. workflowsOnly limits the list to workflow drafts.
 * initialOpened and opened-change preserve expanded evidence across source visits.
 */
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import { t } from "./i18n.js";
import { diff_parts } from "./experience-diff.js";
import { calendar_day, format_datetime } from "./timezone.js";
import RuleSuggestionCard, { is_card_rule } from "./RuleSuggestionCard.vue";

const props = defineProps({ workflowsOnly: Boolean, initialOpened: Object });
const emit = defineEmits(["source", "draft", "opened-change"]);
const { view, bridge } = inject("discussion");
const data = computed(() => view.value.share || view.value.guest ? {} : view.value.launch.host_experience || {});
const DAY = 86400000;

const year_field = value => calendar_day(value).slice(0, 4) === calendar_day(Date.now()).slice(0, 4) ? {} : { year: "numeric" };
const short_time = value => value ? format_datetime(value, { ...year_field(value), month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) : "";
const short_date = value => value ? format_datetime(value, { ...year_field(value), month: "2-digit", day: "2-digit" }) : "";
const room_name = room_id => bridge.room_title?.(room_id) || room_id;

// Choices shown at once; the computer's answer replaces them (a failure puts them back).
const picked = ref({}), opened = ref({ ...props.initialOpened }), sending = ref(null);
function toggle_details(id) {
  opened.value[id] = !opened.value[id];
  emit("opened-change", { ...opened.value });
}
const is_workflow = item => item.kind === "workflow";
const is_room_strategy = item => item.kind === "room_strategy";
const is_batch_rule = item => (item.kind || "rule") === "rule" && !is_card_rule(item);
const candidates = computed(() => (data.value.suggestions || []).filter(item => item.stage !== "intent" && !item.merge_id && !item.decided_at));
const chosen = item => picked.value[item.id] ?? Boolean(item.selected);
// Keep the receipt in place for the rest of this visit, without counting it as a pending suggestion.
const shown = computed((previous = []) => {
  if (props.workflowsOnly) return candidates.value.filter(is_workflow);
  const rows = [...candidates.value];
  previous.forEach((item, index) => {
    if (!is_card_rule(item) || rows.some(row => row.id === item.id)) return;
    const receipt = data.value.history?.find(row => row.id === item.id && is_card_rule(row));
    if (receipt) rows.splice(index, 0, { ...receipt, created_at: item.created_at });
  });
  return rows;
});
const batch = computed(() => candidates.value.filter(is_batch_rule));
const chosen_ids = computed(() => batch.value.filter(item => item.status !== "refining" && chosen(item)).map(item => item.id));

// One group per source: a MOSS review, a room summary, the owner's own suggestions, or ideas from a room.
const groups = computed(() => {
  const list = new Map();
  for (const item of shown.value) {
    const source = item.source || {};
    const key = item.review_id != null ? `review:${item.review_id}` : item.summary_message_id != null ? `summary:${item.summary_message_id}`
      : source.kind === "user" || item.origin === "owner" ? "owner" : `room:${source.room_id || ""}`;
    if (!list.has(key)) list.set(key, { key, kind: key.split(":")[0], room: source.room_id, at: item.created_at || "", rows: [] });
    const group = list.get(key);
    if (String(item.created_at || "") < String(group.at || "z")) group.at = item.created_at;
    group.rows.push(item);
  }
  return [...list.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)));
});
function group_title(group) {
  if (group.kind === "review") return t("MOSS 复盘 · {time}", { time: short_time(group.at) });
  if (group.kind === "summary") return t("房间总结 · {room} · {time}", { room: room_name(group.room), time: short_time(group.at) });
  if (group.kind === "owner") return t("你提交的");
  return t("来自房间 · {room}", { room: room_name(group.room) });
}
const op_label = item => item.operation === "remove" || item.remove ? t("删除") : item.before != null || item.target ? t("修改") : t("新增");
const sources_of = item => (item.sources || [item.source]).filter(from => from?.room_id && from.message_id);
const own = item => item.source?.kind === "user" || item.origin === "owner";
const expires_soon = item => item.candidate_expires_at && Date.parse(item.candidate_expires_at) - Date.now() <= DAY;
const diff_of = item => item.before != null && item.after != null ? diff_parts(item.before, item.after) : null;
// Folded line: the situation it applies to; older suggestions without one fall back to the rule text. A removal
// shows the rule it removes, since its `text` is the reason shown under 为什么 (#27571).
const headline = item => item.situation || (is_remove(item) ? item.before || item.text : item.after || item.text || item.before) || "";
const is_remove = item => op_label(item) === t("删除");
// 为什么: the stated reason; older removals kept their reason in `text`, other older suggestions have none.
const why_of = item => item.why || (is_remove(item) ? item.text : "") || "";

async function act(input) {
  try { await bridge.manage_experience(input); return true; }
  catch (error) { bridge.notify("error", error.message); return false; }
}
async function toggle(item) {
  if (!is_batch_rule(item)) return;
  const next = !chosen(item);
  picked.value = { ...picked.value, [item.id]: next };
  if (!await act({ action: "select", ids: [item.id], selected: next })) picked.value = { ...picked.value, [item.id]: !next };
  else { const { [item.id]: _, ...rest } = picked.value; picked.value = rest; }
}
const strategy_busy = ref({});
async function decide_strategy(item, action) {
  if (strategy_busy.value[item.id]) return;
  strategy_busy.value[item.id] = true;
  try {
    const done = await act({ action, id: item.admission_id || item.id });
    // A failed append can leave an admission waiting for the owner's next confirmation.
    if (!done) await bridge.manage_experience().catch(() => {});
  } finally {
    delete strategy_busy.value[item.id];
  }
}
const menu = item => [[
  { label: t("和 MOSS 聊这条"), icon: "i-lucide-message-circle", disabled: item.status === "refining", onSelect: () => bridge.refine_with_moss([item]).catch(error => bridge.notify("error", error.message)) },
  { label: t("不要了"), icon: "i-lucide-x", onSelect: () => act({ action: "reject", id: item.id }) },
]];

// The batch card: the newest merge while it is running, in conflict or failed.
const merges = computed(() => (data.value.admissions || []).filter(job => job.operation === "merge"));
const card = computed(() => {
  if (sending.value) return sending.value;
  const job = merges.value.at(-1);
  if (!job) return null;
  return ["checking", "conflict", "failed"].includes(job.status) ? job : null;
});
const busy = computed(() => ["checking", "conflict", "failed"].includes(card.value?.status));
// While MOSS merges, re-read quietly so a failure or timeout shows its retry without reloading the page.
const MERGE_POLL_MS = 10000;
let merge_poll = null;
watch(() => card.value?.status === "checking" && !card.value.local, (checking) => {
  clearInterval(merge_poll);
  merge_poll = checking ? setInterval(() => bridge.manage_experience().catch(() => {}), MERGE_POLL_MS) : null;
}, { immediate: true });
onBeforeUnmount(() => clearInterval(merge_poll));
const keep = ref({});
async function submit() {
  const ids = chosen_ids.value;
  if (!ids.length || busy.value) return;
  sending.value = { status: "checking", candidate_ids: ids, local: true };
  const done = await act({ action: "merge", ids, entries_revision: data.value.entries_revision });
  sending.value = null;
  if (!done) return;
  const left_out = ids.filter(id => candidates.value.some(item => item.id === id && item.source_withdrawn));
  if (left_out.length) bridge.notify("warning", t("{count} 条候选的来源消息已撤回，未并入本批。", { count: left_out.length }));
}
const conflict_key = item => `${item.left_id}|${item.right_id}`;
function chosen_side(item) {
  return keep.value[conflict_key(item)] || (item.right_candidate_id ? item.right_id : item.left_candidate_id ? item.left_id : item.right_id);
}
async function resubmit() {
  const job = card.value;
  const choices = (job.conflicts || []).map(item => ({ left_id: item.left_id, right_id: item.right_id, keep_id: chosen_side(item) }));
  await act({ action: "retry-merge", id: job.id, entries_revision: data.value.entries_revision, ...(job.status === "conflict" ? { choices } : {}) });
}
const release = () => act({ action: "release-merge", id: card.value.id });
// Quote the whole batch without binding its candidates for refinement.
function talk_conflict() {
  const job = card.value;
  const lines = (job.conflicts || []).map(item => t("· {scenario}：「{left}」和「{right}」", { scenario: item.scenario, left: item.left_text, right: item.right_text }));
  bridge.chat_with_moss({ id: job.id, text: [t("经验合并冲突（批次 {id}）", { id: job.id }), ...lines].join("\n") });
}
const failure_text = job => ({ moss: t("MOSS 没有完成合并。"), timeout: t("等待 MOSS 超时。"), stale: t("规则在合并时变了，请重试。"),
  delivery: t("没有送到 MOSS，请检查软件登录或额度。"), not_configured: t("还没有配置 MOSS。") })[job.failure] || t("MOSS 没有完成合并。");
const moss_configured = computed(() => Boolean(data.value.review?.configured));

// Count for the nav: candidates still to decide, plus an unhandled conflict card.
const waiting_count = computed(() => shown.value.filter(item => !item.decided_at && !is_room_strategy(item)).length + (card.value?.status === "conflict" ? 1 : 0));
defineExpose({ waiting_count });
</script>

<template>
  <section class="experience-section experience-waiting" :aria-label="t('待你确认')">
    <h2 class="experience-waiting-heading">{{ t("待你确认") }}<span v-if="waiting_count" class="experience-count">{{ waiting_count }}</span></h2>

    <!-- The batch card: same place in every state. -->
    <article v-if="card && !workflowsOnly" class="experience-group experience-merge" :class="`is-${card.status}`">
      <header class="experience-merge-head">
        <UIcon v-if="card.status === 'checking'" name="i-lucide-loader" class="animate-spin" />
        <UIcon v-else name="i-lucide-alert-triangle" />
        <div class="experience-merge-title">
          <strong>{{ card.status === "checking" ? t("合并中 · {count} 条", { count: card.candidate_ids?.length || 0 })
            : card.status === "conflict" ? t("有冲突 · 没有生效") : t("没合并成") }}</strong>
          <small>{{ card.status === "checking" ? t("一般几十秒，可以先去做别的") : card.status === "conflict" ? (card.reason || t("有几处和现有规则说法相反")) : failure_text(card) }}</small>
        </div>
      </header>
      <!-- A conflict is talked through in MOSS's window (its question controls are there), not picked here (#26015). -->
      <div v-if="card.status === 'conflict'" class="experience-merge-body">
        <div v-for="item in card.conflicts || []" :key="conflict_key(item)" class="experience-conflict">
          <p class="experience-meta">{{ item.scenario }}</p>
          <p class="experience-conflict-text"><small>{{ item.left_candidate_id ? t("这批里的") : t("现在的规则") }}</small>{{ item.left_text }}</p>
          <p class="experience-conflict-text"><small>{{ item.right_candidate_id ? t("这批里的") : t("现在的规则") }}</small>{{ item.right_text }}</p>
        </div>
      </div>
      <div v-if="['conflict', 'failed'].includes(card.status)" class="experience-actions experience-merge-actions">
        <UButton size="sm" color="neutral" variant="ghost" :label="t('放回')" :title="t('这批不合并，候选回到列表')" @click="release" />
        <UButton v-if="card.status === 'conflict'" size="sm" class="channel-primary-button" icon="i-lucide-message-circle" :label="t('和 MOSS 谈')" @click="talk_conflict" />
        <UButton v-else size="sm" class="channel-primary-button" :label="t('重试')" @click="resubmit" />
      </div>
    </article>

    <p v-if="!groups.length && !card" class="experience-meta experience-none">{{ workflowsOnly ? t("还没有工作流建议。") : t("没有要你处理的。") }}</p>
    <div v-for="group in groups" :key="group.key" class="experience-group experience-waiting-group">
      <header class="experience-waiting-head" :class="{ 'is-moss': group.kind === 'review' }">
        <UIcon :name="group.kind === 'review' ? 'i-lucide-sparkles' : group.kind === 'owner' ? 'i-lucide-pencil-line' : 'i-lucide-messages-square'" class="experience-waiting-icon" />
        <div class="experience-waiting-title"><strong>{{ group_title(group) }}</strong></div>
      </header>
      <template v-for="item in group.rows" :key="item.id">
      <RuleSuggestionCard v-if="is_card_rule(item)" :id="'experience-' + item.id" :item="{ ...item, entries_revision: data.entries_revision }" management />
      <article v-else :id="'experience-' + item.id" class="experience-pending experience-admission experience-candidate" :class="{ 'is-chosen': is_batch_rule(item) && chosen(item), 'is-room-strategy': is_room_strategy(item) }" tabindex="-1">
        <span class="experience-kind" :class="is_workflow(item) ? 'is-workflow' : 'is-rule'"><UIcon :name="is_workflow(item) ? 'i-lucide-workflow' : is_room_strategy(item) ? 'i-lucide-door-open' : 'i-lucide-lightbulb'" /></span>
        <div class="experience-pending-main">
          <strong v-if="is_room_strategy(item)" class="experience-strategy-room">{{ t("房间策略 · {room}", { room: room_name(item.room_id || item.source.room_id) }) }}</strong>
          <button type="button" class="experience-admission-line" :aria-expanded="Boolean(opened[item.id])" @click="toggle_details(item.id)">{{ is_room_strategy(item) ? item.text : headline(item) }}</button>
          <div class="experience-admission-foot">
            <div class="experience-tags">
              <span v-if="!is_room_strategy(item)" class="experience-tag">{{ is_workflow(item) ? t("工作流") : op_label(item) }}</span>
              <span v-if="item.status === 'refining'" class="experience-tag">{{ t("深化中") }}</span>
              <span v-if="sources_of(item).length" class="experience-tag">{{ t("依据 {count} 处", { count: sources_of(item).length }) }}</span>
              <span v-if="item.expires_at" class="experience-tag">{{ t("到 {date}", { date: short_date(item.expires_at) }) }}</span>
              <span v-if="expires_soon(item)" class="experience-meta">{{ t("明天收起") }}</span>
              <span v-if="item.source_withdrawn" class="experience-meta">{{ t("来源 #{id} 已撤回", { id: item.source_withdrawn }) }}</span>
            </div>
            <div class="experience-pending-tools">
              <UButton v-if="is_workflow(item)" size="sm" color="neutral" variant="outline" :label="t('查看草稿')" @click="emit('draft', item)" />
              <template v-else-if="is_room_strategy(item)">
                <UButton v-if="!item.application_pending" size="sm" color="neutral" variant="ghost" :label="t('不要了')" :disabled="strategy_busy[item.id]" @click="decide_strategy(item, 'reject')" />
                <UButton size="sm" variant="outline" :label="item.application_pending || item.admission_id ? t('确认追加') : t('采纳并追加')" :disabled="strategy_busy[item.id]"
                  @click="decide_strategy(item, item.application_pending || item.admission_id ? 'confirm' : 'accept')" />
              </template>
              <UButton v-else-if="is_batch_rule(item)" size="sm" :color="chosen(item) ? 'primary' : 'neutral'" :variant="chosen(item) ? 'soft' : 'outline'" :icon="chosen(item) ? 'i-lucide-check' : undefined"
                :class="{ 'is-chosen': chosen(item) }" :label="chosen(item) ? t('已选') : t('采纳')" :aria-pressed="chosen(item)" :disabled="item.status === 'refining'" @click="toggle(item)" />
              <UDropdownMenu v-if="!is_room_strategy(item)" :items="menu(item)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :aria-label="t('更多操作')" :title="t('更多操作')" />
              </UDropdownMenu>
            </div>
          </div>
          <!-- Three parts in a fixed order, each bold label leading its content on the same line: what changes, why, where it came from (#27479, #27595). -->
          <div v-if="opened[item.id]" class="experience-pending-detail experience-detail-grid">
            <strong class="experience-detail-title">{{ t("改动") }}</strong>
            <div class="experience-detail-body">
              <template v-if="is_remove(item)">
                <p class="experience-previous"><small>{{ t("改前") }}</small><span class="experience-removed">{{ item.before }}</span></p>
                <p><small>{{ t("改后：移除该条") }}</small></p>
              </template>
              <p v-else-if="own(item) || is_room_strategy(item)">{{ item.text }}</p>
              <template v-else-if="item.before != null">
                <p class="experience-previous"><small>{{ t("改前") }}</small><template v-if="diff_of(item)"><span v-for="(part, k) in diff_of(item).removed" :key="k" :class="{ 'experience-removed': part.changed }">{{ part.text }}</span></template><template v-else>{{ item.before }}</template></p>
                <p><small>{{ t("改后") }}</small><template v-if="diff_of(item)"><span v-for="(part, k) in diff_of(item).added" :key="k" :class="{ 'experience-added': part.changed }">{{ part.text }}</span></template><template v-else>{{ item.after }}</template></p>
              </template>
              <template v-else><p><small>{{ t("原状：无对应规则") }}</small></p><p>{{ item.after || item.text }}</p></template>
            </div>
            <template v-if="why_of(item)">
              <strong class="experience-detail-title">{{ t("为什么") }}</strong>
              <div class="experience-detail-body"><p>{{ why_of(item) }}</p></div>
            </template>
            <template v-if="sources_of(item).length">
              <strong class="experience-detail-title">{{ t("出处") }}</strong>
              <ul class="experience-sources experience-detail-body">
                <li v-for="from in sources_of(item)" :key="from.room_id + ':' + from.message_id" class="experience-candidate-source">
                  <button type="button" class="experience-link" :title="from.excerpt || undefined" @click="emit('source', from)">{{ t("{room} #{id}", { room: room_name(from.room_id), id: from.message_id }) }}</button>
                  <span v-if="from.excerpt" class="experience-candidate-excerpt" :title="from.excerpt">{{ from.excerpt }}</span>
                </li>
              </ul>
            </template>
          </div>
        </div>
      </article>
      </template>
    </div>

    <!-- Bottom bar: sticks to the bottom of the content while there are candidates. -->
    <div v-if="batch.length && !workflowsOnly && !['conflict', 'failed'].includes(card?.status)" class="experience-submit-bar">
      <span>{{ busy ? t("上一批处理完才能再提交") : !chosen_ids.length ? t("还没选")
        : moss_configured ? t("已选 {count} 条 · 交给 MOSS 合并后生效", { count: chosen_ids.length }) : t("已选 {count} 条 · 原样加入，不合并", { count: chosen_ids.length }) }}</span>
      <UButton size="sm" :class="{ 'channel-primary-button': !busy && card?.status !== 'conflict' }" :color="busy || !chosen_ids.length ? 'neutral' : 'primary'"
        :disabled="busy || !chosen_ids.length" :label="t('提交')" @click="submit" />
    </div>
  </section>
</template>

<style scoped>
.experience-strategy-room, .is-room-strategy .experience-admission-line { white-space: pre-wrap; overflow-wrap: anywhere; }
.is-room-strategy .experience-admission-foot { flex-wrap: wrap; }
.is-room-strategy .experience-pending-tools { margin-left: auto; }
</style>
