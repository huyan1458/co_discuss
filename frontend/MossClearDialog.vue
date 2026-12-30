<script setup>
import { computed, inject, ref, watch } from "vue";
import { injectDialogRootContext } from "reka-ui";
import { t } from "./i18n.js";
import {
  MEMORY_LIMIT_FALLBACK,
  can_clear_window,
  clear_resume_room,
  clear_resume_step,
  clear_window,
  format_memory_kb,
  memory_capacity_tone,
  memory_clear_flow_room,
  memory_editor_room,
  memory_smart_summary,
  utf8_bytes,
} from "./moss-room-settings.js";

const props = defineProps({
  memory: { type: Object, default: null },
  windowTitle: { type: String, default: "" },
});

const open = defineModel("open", { type: Boolean, default: false });
const { view, bridge, act } = inject("discussion");
// A narrow screen opens the rail in a drawer; release it when navigating out.
const drawer = injectDialogRootContext(null);
const final_step = ref(false);
const sending = ref(false);

const memory_bytes = computed(() => utf8_bytes(props.memory?.text || ""));
const memory_limit = computed(() => Number(props.memory?.limit) || MEMORY_LIMIT_FALLBACK);
const memory_tone = computed(() => memory_capacity_tone(memory_bytes.value, memory_limit.value));
const memory_has_text = computed(() => Boolean(props.memory?.text?.trim()));
const memory_size_label = computed(() => t("{used} / {limit} KB", {
  used: format_memory_kb(memory_bytes.value),
  limit: format_memory_kb(memory_limit.value),
}));
const memory_preview = computed(() => {
  if (!props.memory) return t("正在读取当前记忆摘要…");
  if (props.memory.error) return t("读不到记忆：{error}", { error: props.memory.error });
  if (!memory_has_text.value) return t("当前为空文档。新会话不会记得未写入记忆文档的聊天内容。");
  return memory_smart_summary(props.memory.text);
});

watch(open, (shown) => {
  if (!shown) {
    final_step.value = false;
    return;
  }
  if (clear_resume_room.value && clear_resume_room.value === view.value.room?.id) {
    clear_resume_room.value = "";
    final_step.value = clear_resume_step.value === 2;
    clear_resume_step.value = 2;
  } else {
    final_step.value = false;
  }
});
watch(() => view.value.room?.id, () => { open.value = false; });

function edit_memory() {
  memory_editor_room.value = view.value.room.id;
  memory_clear_flow_room.value = view.value.room.id;
  open.value = false;
  drawer?.onOpenChange(false);
  act("tab", "overview");
}

async function confirm() {
  if (!final_step.value || sending.value || !can_clear_window(view.value)) return;
  sending.value = true;
  try {
    await clear_window(bridge, view.value.room);
    drawer?.onOpenChange(false);
    open.value = false;
  } catch (error) { bridge.notify("error", error.message); }
  finally { sending.value = false; }
}
</script>

<template>
  <UModal :open="open" :title="final_step ? t('再次确认清空') : t('清空对话')" :dismissible="!sending" :close="!sending"
    :content="{ onInteractOutside: event => event.preventDefault() }" :ui="{ content: 'glass-panel studio-modal', body: 'dialog-body' }"
    @update:open="value => { if (!sending) open = value; }">
    <template #body>
      <div class="clear-body">
        <template v-if="!final_step">
          <ul>
            <li>{{ t("清空当前窗口的消息，开始新的 AI 会话。") }}</li>
            <li>{{ t("旧记录移入“房间 → 旧对话”，可以查阅或彻底删除。") }}</li>
            <li>{{ t("保留窗口设置、目录和记忆文档（MEMORY.md）。") }}</li>
          </ul>
          <div class="memory-note">
            <div class="memory-note-top">
              <strong>{{ t("先核对本窗口记忆（MEMORY.md）") }}</strong>
              <span v-if="memory && !memory.error" class="memory-note-size" :class="`is-${memory_tone}`">{{ memory_size_label }}</span>
            </div>
            <p class="memory-note-preview" :class="{ 'is-empty': memory && !memory.error && !memory_has_text, 'is-error': Boolean(memory?.error) }">{{ memory_preview }}</p>
            <UButton :label="memory && !memory.error && !memory_has_text ? t('编写记忆') : t('查看或补充记忆')" icon="i-lucide-notebook-pen" size="sm" color="neutral" variant="outline" @click="edit_memory" />
          </div>
        </template>
        <p v-else class="clear-confirm-text">{{ windowTitle
          ? t("已确认 {name} 的记忆文档无需再补。清空后，当前窗口消息将移入“旧对话”，MOSS 开启全新会话。", { name: windowTitle })
          : t("请确认记忆文档已更新。清空后，当前窗口的消息将移入旧对话，MOSS 会开始新会话。") }}</p>
        <div class="clear-buttons">
          <UButton color="neutral" variant="ghost" :disabled="sending" :label="final_step ? t('返回') : t('取消')" @click="final_step ? final_step = false : open = false" />
          <UButton v-if="final_step" color="error" :loading="sending" :disabled="!can_clear_window(view) || sending" :label="t('确认清空')" @click="confirm" />
          <UButton v-else color="neutral" variant="outline" :label="t('清空对话')" :disabled="!can_clear_window(view)" @click="final_step = true" />
        </div>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.clear-body { display: grid; gap: 16px; }
.clear-body ul { list-style: disc; padding-inline-start: 1.3em; line-height: 1.8; }
.memory-note { border-inline-start: 3px solid var(--ui-warning); padding: 10px 14px; background: var(--ui-bg-elevated); border-radius: 6px; border: 1px solid var(--ui-border-muted); border-inline-start-width: 3px; border-inline-start-color: var(--ui-warning); }
.memory-note-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.memory-note-size { font-size: 11px; color: var(--ui-text-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.memory-note-size.is-warning { color: light-dark(#9a6700, #f3c46b); }
.memory-note-size.is-error { color: var(--ui-error, #f05252); }
.memory-note-preview { margin: 6px 0 10px; font-size: 12px; line-height: 1.55; color: var(--ui-text-toned); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.memory-note-preview.is-empty { color: var(--ui-text-muted); }
.memory-note-preview.is-error { color: var(--ui-error, #f05252); }
.clear-confirm-text { margin: 0; font-size: 13px; line-height: 1.7; }
.clear-buttons { display: flex; justify-content: flex-end; gap: 8px; }
</style>
