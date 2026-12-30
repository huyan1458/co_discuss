<script setup>
import { t } from './i18n.js';
import { computed, inject } from "vue";

/**
 * The owner's answer to a member's question, shown in the transcript as the question it answered: each question with all
 * of its options, the chosen ones marked and the rest dimmed, the free answer, or the room action (ask the host to
 * recommend, or leave it to the host). The same card shows while the answer is being saved and once it is (user #26228).
 * `answer` is the message's `question_answer` (backend/questions.py `answered_by`).
 */
const props = defineProps({ answer: { type: Object, required: true } });
const { bridge } = inject("discussion");
const ACTIONS = { skip: () => t("已跳过，未作决定"), recommend: () => t("请主持人先讨论并给推荐"), delegate: () => t("交给主持人决定") };
const STATUS_LABELS = {
  answered: () => t("已回答"),
  skipped: () => t("已跳过"),
  waiting_recommendation: () => t("待推荐"),
  delegated: () => t("已转交"),
  waiting_user: () => t("待回答"),
  expired: () => t("已过期"),
  cancelled: () => t("已取消"),
};
const action_label = computed(() => ACTIONS[props.answer.action]?.() || "");
const status_label = computed(() => STATUS_LABELS[props.answer.status]?.() || "");
const status_class = computed(() => {
  const status = props.answer.status;
  if (status === "answered") return "is-done";
  if (status === "waiting_user" || status === "waiting_recommendation" || status === "delegated") return "is-pending";
  return "is-muted";
});
const explanation_html = computed(() => props.answer.explanation ? bridge.render_room_markdown(props.answer.explanation) : "");
const rows = computed(() => props.answer.questions.map((item) => {
  const given = props.answer.answers.find((entry) => entry.id === item.id) || {};
  const selected = new Set(given.selected || []);
  return { item, selected, custom: given.custom || "", skipped: !action_label.value && !selected.size && !given.custom };
}));
</script>

<template>
  <section class="question-answer" :aria-label="t('回答问题 #{value1}', { value1: answer.id })">
    <header class="question-answer-head">
      <UIcon name="i-lucide-message-circle-question" class="question-answer-icon" />
      <span>{{ t('回答 {value1} 的问题 #{value2}', { value1: bridge.display_name(answer.asker), value2: answer.id }) }}</span>
      <span v-if="status_label" class="question-answer-status" :class="status_class">{{ status_label }}</span>
    </header>
    <p v-if="action_label" class="question-answer-action"><UIcon name="i-lucide-corner-down-right" />{{ action_label }}</p>
    <div v-for="row in rows" :key="row.item.id" class="question-answer-item">
      <p class="question-answer-title">{{ row.item.question }}<span v-if="row.skipped" class="question-answer-skipped">{{ t('（跳过）') }}</span></p>
      <ul v-if="row.item.options.length" class="question-answer-options">
        <li v-for="(option, index) in row.item.options" :key="option.id" :class="{ 'is-selected': row.selected.has(option.id) }"
          :aria-label="row.selected.has(option.id) ? t('已选：{value1}', { value1: option.label }) : option.label">
          <span class="question-answer-marker" aria-hidden="true"><UIcon v-if="row.selected.has(option.id)" name="i-lucide-check" /><template v-else>{{ index + 1 }}</template></span>
          <span class="question-answer-label">{{ option.label }}</span>
        </li>
      </ul>
      <p v-if="row.custom" class="question-answer-custom"><UIcon name="i-lucide-pencil" />{{ row.custom }}</p>
    </div>
    <p v-if="answer.text" class="question-answer-text">{{ answer.text }}</p>
    <details v-if="answer.explanation" class="question-answer-explanation">
      <summary>
        <span>{{ t('查看提问说明') }}</span>
        <span v-if="answer.explanation_message_id" class="question-answer-ref">#{{ answer.explanation_message_id }}</span>
      </summary>
      <div class="question-answer-explanation-body markdown-body" v-html="explanation_html"></div>
    </details>
  </section>
</template>

<style scoped>
/* Same tokens as the question card above the composer (QuestionCard.vue), so the answer reads as that card, settled. */
.question-answer { display: flex; flex-direction: column; gap: 8px; margin-top: 4px; padding: 10px 12px; border: 1px solid var(--channel-edge-float, var(--ui-border)); border-radius: 12px; font-size: 13px; line-height: 20px; }
.question-answer-head { display: flex; align-items: center; gap: 6px; color: var(--ui-primary); font-size: 12px; font-weight: 600; line-height: 18px; }
.question-answer-icon { flex-shrink: 0; width: 14px; height: 14px; }
.question-answer-status { margin-left: auto; flex-shrink: 0; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 500; line-height: 16px; }
.question-answer-status.is-done { background: color-mix(in srgb, var(--ui-success, #22c55e) 14%, transparent); color: var(--ui-success, #22c55e); }
.question-answer-status.is-pending { background: color-mix(in srgb, var(--ui-warning, #f59e0b) 14%, transparent); color: var(--ui-warning, #f59e0b); }
.question-answer-status.is-muted { background: var(--channel-ghost-active, var(--ui-bg-accented)); color: var(--ui-text-muted); }
.question-answer-action, .question-answer-custom { display: flex; align-items: flex-start; gap: 6px; color: var(--ui-text-highlighted); font-weight: 500; white-space: pre-wrap; overflow-wrap: anywhere; }
.question-answer-action :deep(.iconify), .question-answer-custom :deep(.iconify) { flex-shrink: 0; width: 14px; height: 14px; margin-top: 3px; color: var(--ui-primary); }
.question-answer-item { display: flex; flex-direction: column; gap: 4px; }
.question-answer-title { color: var(--ui-text-highlighted); font-weight: 600; }
.question-answer-skipped { color: var(--ui-text-dimmed); font-weight: 400; }
.question-answer-options { display: flex; flex-direction: column; gap: 2px; }
.question-answer-options li { display: flex; align-items: flex-start; gap: 8px; padding: 3px 8px; border: 1px solid transparent; border-radius: 8px; color: var(--ui-text-dimmed); opacity: .6; }
.question-answer-options li.is-selected { border-color: color-mix(in srgb, var(--ui-primary) 36%, transparent); background: color-mix(in srgb, var(--ui-primary) 10%, transparent); color: var(--ui-text-highlighted); opacity: 1; }
.question-answer-marker { display: inline-grid; flex-shrink: 0; place-items: center; width: 18px; height: 18px; margin-top: 1px; border-radius: 5px; background: var(--channel-ghost-active, var(--ui-bg-accented)); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
.question-answer-options li.is-selected .question-answer-marker { background: var(--ui-primary); color: var(--ui-bg); }
.question-answer-marker :deep(.iconify) { width: 12px; height: 12px; }
.question-answer-label { min-width: 0; overflow-wrap: anywhere; }
.question-answer-text { color: var(--ui-text); white-space: pre-wrap; overflow-wrap: anywhere; }
.question-answer-explanation { margin-top: 2px; padding-top: 6px; border-top: 1px solid color-mix(in srgb, var(--ui-border) 75%, transparent); color: var(--ui-text-muted); font-size: 12px; line-height: 18px; }
.question-answer-explanation > summary { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; list-style: disclosure-closed inside; color: var(--ui-text-muted); }
.question-answer-explanation[open] > summary { list-style-type: disclosure-open; margin-bottom: 4px; }
.question-answer-explanation > summary:hover { color: var(--ui-text); }
.question-answer-ref { color: var(--ui-text-dimmed); font-variant-numeric: tabular-nums; }
.question-answer-explanation-body { padding: 4px 0 0 10px; border-left: 2px solid color-mix(in srgb, var(--ui-border-accented) 70%, transparent); color: var(--ui-text-muted); font-size: calc(12px * var(--card-text-scale, 1)); line-height: 1.55; overflow-wrap: anywhere; }
.question-answer-explanation-body :deep(p),
.question-answer-explanation-body :deep(li),
.question-answer-explanation-body :deep(blockquote) { line-height: 1.55; }
.question-answer-explanation-body :deep(p) { margin-bottom: 6px; }
.question-answer-explanation-body :deep(p:last-child) { margin-bottom: 0; }
.question-answer-explanation-body :deep(:is(h1, h2, h3, h4, h5, h6)) { font-size: 1em; font-weight: 600; margin-block: 6px 3px; }
@media (max-width: 700px) {
  .question-answer { gap: 6px; padding: 8px 10px; border-radius: 10px; font-size: 12px; line-height: 18px; }
  .question-answer-options li { gap: 7px; padding: 2px 6px; }
  .question-answer-marker { width: 16px; height: 16px; font-size: 10px; }
}
</style>
