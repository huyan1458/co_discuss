<script setup>
/**
 * Lightweight 5-step skippable onboarding overlay for trial/demo mode.
 * Never forces modal/tab switches or auto-selects discussion mode; persists
 * done/skipped status per lease in localStorage.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { t } from "./i18n.js";
import { is_trial_mode, read_tour_status, write_tour_status } from "./trial-mode.js";

const { view } = inject("discussion");
const is_trial = computed(() => is_trial_mode(view));
const dismissed = ref(false);
const step = ref(0); // 0 = welcome (step 1/5), ... 4 = starter chips (step 5/5)

const active = computed(() => is_trial.value && !dismissed.value);

const steps = computed(() => [
  {
    id: "welcome",
    title: t("欢迎来到共议试用工作台"),
    body: t("这里保留了完整的多 AI 协作工作台：成员、工作流、讨论、时间线与 Diff 都可直接体验。跟着 5 步快速上手，也可以随时跳过。"),
    selector: "",
  },
  {
    id: "new-room",
    title: t("第 2 步：新建房间"),
    body: t("点击左侧“新建房间”，为本次试驾创建一个独立的协作空间。"),
    selector: ".channel-nav-create",
  },
  {
    id: "members",
    title: t("第 3 步：查看已预配的 CLI 成员"),
    body: t("在“成员”页可以看到已预配的真实 CLI 成员。选择你想一起协作的成员和主持人。"),
    selector: ".create-roster",
  },
  {
    id: "workflow",
    title: t("第 4 步：选择工作流与开启方式"),
    body: t("你可以自行切换到“房间设置”，按需选择工作流或“开启讨论”；这里不会替你自动勾选。"),
    selector: ".create-steps, .create-setup",
  },
  {
    id: "chips",
    title: t("第 5 步：用一键试驾议题开场"),
    body: t("进入空房间后，点击输入框上方的推荐议题芯片，文字会先填入输入框，确认无误再发送。"),
    selector: ".demo-topic-chips",
  },
]);

const current = computed(() => steps.value[step.value] || steps.value[0]);
const is_first = computed(() => step.value === 0);
const is_last = computed(() => step.value === steps.value.length - 1);

let highlighted = null;
function clear_highlight() {
  if (highlighted) {
    highlighted.classList.remove("trial-tour-highlight");
    highlighted = null;
  }
}

function update_highlight() {
  clear_highlight();
  if (!active.value || typeof document === "undefined") return;
  const selector = current.value?.selector;
  if (!selector) return;
  const el = document.querySelector(selector);
  if (el) {
    highlighted = el;
    el.classList.add("trial-tour-highlight");
  }
}

function sync_dismissed() {
  if (!is_trial.value) {
    dismissed.value = true;
    clear_highlight();
    return;
  }
  const saved = read_tour_status(view);
  dismissed.value = saved === "done" || saved === "skipped";
  nextTick(update_highlight);
}

function next_step() {
  if (is_last.value) {
    write_tour_status(view, "done");
    dismissed.value = true;
    clear_highlight();
    return;
  }
  step.value += 1;
}

function prev_step() {
  if (step.value > 0) step.value -= 1;
}

function skip_tour() {
  write_tour_status(view, "skipped");
  dismissed.value = true;
  clear_highlight();
}

watch([is_trial, () => view.value?.trial?.lease_id], sync_dismissed, { immediate: true });
watch([step, active], () => nextTick(update_highlight));

let observer = null;
onMounted(() => {
  if (typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(() => {
      if (active.value && current.value?.selector && (!highlighted || !document.body.contains(highlighted))) {
        update_highlight();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
});

onBeforeUnmount(() => {
  observer?.disconnect();
  clear_highlight();
});
</script>

<template>
  <aside
    v-if="active"
    class="trial-tour-card"
    :class="{ 'is-welcome': is_first }"
    role="dialog"
    aria-modal="false"
    :aria-label="t('新手引导')"
  >
    <div class="trial-tour-head">
      <span class="trial-tour-step">{{ step + 1 }} / {{ steps.length }}</span>
      <button type="button" class="trial-tour-skip" @click="skip_tour">
        {{ is_first ? t("跳过，自己逛") : t("跳过引导") }}
      </button>
    </div>
    <h3 class="trial-tour-title">{{ current.title }}</h3>
    <p class="trial-tour-body">{{ current.body }}</p>
    <div class="trial-tour-actions">
      <UButton
        v-if="!is_first"
        size="xs"
        color="neutral"
        variant="ghost"
        :label="t('上一步')"
        @click="prev_step"
      />
      <UButton
        size="xs"
        color="primary"
        class="channel-primary-button trial-tour-next"
        :label="is_first ? t('开始引导') : is_last ? t('完成引导') : t('下一步')"
        @click="next_step"
      />
    </div>
  </aside>
</template>

<style scoped>
.trial-tour-card {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 60;
  width: min(340px, calc(100vw - 24px));
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--ui-border-accented);
  background: var(--ui-bg-elevated);
  color: var(--ui-text);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
  pointer-events: auto;
}
.trial-tour-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}
.trial-tour-step {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ui-text-muted);
  font-variant-numeric: tabular-nums;
}
.trial-tour-skip {
  padding: 2px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ui-text-muted);
  font-size: 12px;
  cursor: pointer;
}
.trial-tour-skip:hover {
  color: var(--ui-text-highlighted);
  background: var(--channel-ghost-hover);
}
.trial-tour-title {
  margin: 0 0 6px;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--ui-text-highlighted);
}
.trial-tour-body {
  margin: 0 0 12px;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--ui-text-toned);
}
.trial-tour-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
:global(.trial-tour-highlight) {
  outline: 2px solid var(--ui-primary) !important;
  outline-offset: 2px;
  border-radius: 8px;
}
@media (max-width: 700px) {
  .trial-tour-card {
    right: 12px;
    left: 12px;
    bottom: 12px;
    width: auto;
  }
}
</style>
