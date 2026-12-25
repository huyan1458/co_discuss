<script setup>
/**
 * Quick-start demo topic chips above the composer in empty trial/demo rooms.
 * Clicking a chip fills the composer text for review without auto-sending.
 */
import { computed } from "vue";
import { t } from "./i18n.js";

const emit = defineEmits(["pick"]);

const chips = computed(() => [
  {
    id: "bug-hunt",
    icon: "i-lucide-bug",
    label: t("捉虫补测"),
    prompt: t("查并修好 coupon-ledger 的并发超扣 Bug，跑通测试"),
  },
  {
    id: "blind-review",
    icon: "i-lucide-messages-square",
    label: t("盲评会审"),
    prompt: t("开启 2 轮讨论：个人项目该先做插件还是先做托管？"),
  },
  {
    id: "interactive-chart",
    icon: "i-lucide-sliders-horizontal",
    label: t("交互图表"),
    prompt: t("画一个能拖滑块看退避抖动效果的对比图"),
  },
]);
</script>

<template>
  <div class="demo-topic-chips" role="group" :aria-label="t('推荐试驾议题')">
    <span class="demo-topic-chips-hint">{{ t("试试点一下：") }}</span>
    <button
      v-for="chip in chips"
      :key="chip.id"
      type="button"
      class="demo-topic-chip"
      :title="chip.prompt"
      @click="emit('pick', chip.prompt)"
    >
      <UIcon :name="chip.icon" class="demo-topic-chip-icon" aria-hidden="true" />
      <span>{{ chip.label }}</span>
    </button>
  </div>
</template>

<style scoped>
.demo-topic-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 0 2px 8px;
}
.demo-topic-chips-hint {
  font-size: 12px;
  color: var(--ui-text-muted);
  white-space: nowrap;
}
.demo-topic-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--ui-border);
  background: var(--ui-bg);
  color: var(--ui-text);
  font-size: 12.5px;
  line-height: 1.3;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}
.demo-topic-chip:hover {
  border-color: var(--ui-primary);
  background: var(--ui-bg-elevated);
}
.demo-topic-chip:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: 2px;
}
.demo-topic-chip-icon {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
  color: var(--ui-text-muted);
}
</style>
