<script setup>
/**
 * Rooms and drafts store the selected text. In management mode selection is local,
 * and only explicit personal strategy saves and deletes write to the computer.
 */
import { computed, inject, ref } from "vue";

import { BUILTIN_HOST_STRATEGIES } from "../runner/expert_prompts.mjs";
import { t } from "./i18n.js";

// `manageLabel` and `note` let a room show its own strategy copy: the button opens it, the note says where it came from;
// the `extra` slot sits between the chips and the button.
const props = defineProps({ modelValue: { type: String, default: "" }, disabled: Boolean, loose: Boolean, management: Boolean,
  manageLabel: { type: String, default: "" }, note: { type: String, default: "" } });
const emit = defineEmits(["update:modelValue", "manage"]);
const { view, bridge } = inject("discussion");

const MAX_TEXT = 4000;
const MAX_NAME = 40;
const MAX_PRESETS = 20;
// Interface words per built-in id; the strategy text itself is what the host reads and is not translated.
const LABELS = { balanced: t("均衡"), fast: t("求快"), deep: t("深入"), frugal: t("省 Token") };
const SUMMARIES = {
  balanced: t("按事情大小，主持人按全局提示词自行拿捏"),
  fast: t("先拿到可用结果，单人一轮直出、常规免审"),
  deep: t("不赶时间一次做对，长考整包、双快审加终验"),
  frugal: t("严控开销，轻活自做、多步固定单人保缓存"),
};
// Names a personal strategy may not take, so its chip is never confused with a built-in one.
const RESERVED_NAMES = ["均衡", "求快", "深入", "省 Token", "Balanced", "Fast", "Thorough", "Save tokens"];

const builtins = BUILTIN_HOST_STRATEGIES
  .map((item) => ({ key: item.id, id: item.id, label: LABELS[item.id] || item.label, summary: SUMMARIES[item.id] || item.summary, text: item.text || "" }));
const personal = computed(() => (view.value.host_strategies || [])
  .filter((item) => item && typeof item.name === "string" && typeof item.text === "string")
  .map((item) => ({ key: `personal:${item.name}`, name: item.name, label: item.name, text: item.text })));
// Saving and deleting personal strategies goes to the computer, directly or through the paired one.
const can_save = computed(() => props.management && !props.disabled && Boolean(view.value.launch?.available || view.value.launch?.remote));

const current = computed(() => props.modelValue || "");
const normalized = (text) => String(text || "").trim();
/** The chip whose text is the current text: a built-in first, then a personal one; "" for edited text. */
const matched = computed(() => {
  const text = normalized(current.value);
  return builtins.find((item) => normalized(item.text) === text)?.key
    || personal.value.find((item) => normalized(item.text) === text)?.key || "";
});

// The parent keys this component by scope. A late room read must not undo an explicit choice.
const browsing = ref("");
const custom = computed(() => ({ key: "custom", label: t("自定义"), text: current.value }));
const options = computed(() => [...builtins, ...personal.value]);
const chips = computed(() => {
  if (!props.management) return options.value;
  return matched.value ? builtins : [...builtins, custom.value];
});
const personal_menu = computed(() => personal.value.map(item => ({
  label: item.label, onSelect: () => choose(item),
})));
const shown = computed(() => {
  if (props.management && browsing.value === "custom" && !matched.value) return custom.value;
  const selected = props.management && options.value.find((item) => item.key === browsing.value);
  return selected || options.value.find((item) => item.key === matched.value) || custom.value;
});
const note = computed(() => {
  const item = shown.value;
  if (item.key === "custom") return t("已自定义 · 切换档位将覆盖当前内容");
  return item.summary || t("个人策略「{name}」", { name: item.name });
});

/** Browsing never selects a strategy for a room or a template. */
function choose(item) {
  if (props.disabled) return;
  if (props.management) { browsing.value = item.key; return; }
  if (normalized(item.text) === normalized(current.value)) return;
  const previous = current.value;
  const dropped = !matched.value && normalized(previous);
  emit("update:modelValue", item.text);
  if (dropped) bridge.notify("info", t("已换成「{name}」，原来的自定义内容已丢弃", { name: item.label }),
    { actions: [{ label: t("恢复"), onClick: () => emit("update:modelValue", previous) }] });
}

const editor = ref(null);
const saving = ref(false);

/** Built-in and legacy custom text can only be saved as a personal copy. */
function start_edit(copy) {
  if (!can_save.value) return;
  const item = shown.value;
  if (!copy && !item.name) return;
  editor.value = { copy, name: copy ? "" : item.name, text: item.text };
}

/** Names are compared the way the computer compares them: trimmed and without regard to letter case. */
const name_key = (name) => String(name ?? "").trim().toLowerCase();
const RESERVED_KEYS = new Set(RESERVED_NAMES.map(name_key));
const name_exists = (name) => personal.value.some((item) => name_key(item.name) === name_key(name));

/** Why a name cannot be used, or "" when it can. */
function name_problem(name) {
  if (!name) return t("请填写策略名称");
  if (name.length > MAX_NAME) return t("策略名称最多 {count} 个字", { count: MAX_NAME });
  if (RESERVED_KEYS.has(name_key(name))) return t("不能与内置策略同名");
  if (!name_exists(name) && personal.value.length >= MAX_PRESETS) return t("个人策略最多 {count} 条，请先删除不用的", { count: MAX_PRESETS });
  return "";
}

/** Save the box's text under a new name or update the selected personal strategy in place. */
async function save_preset() {
  if (!can_save.value || saving.value || !editor.value) return;
  const { copy, name: raw_name, text: raw_text } = editor.value;
  const name = normalized(raw_name);
  const text = normalized(raw_text);
  const problem = name_problem(name) || (copy && name_exists(name) ? t("已有同名个人策略，请换一个名称") : "")
    || (!text ? t("策略内容为空，无法保存") : "");
  if (problem) { bridge.notify("warning", problem); return; }
  saving.value = true;
  try {
    if (!await bridge.save_host_strategy_preset(name, text)) return;
    browsing.value = `personal:${name}`;
    editor.value = null;
    bridge.notify("info", copy ? t("已存为个人策略「{name}」", { name }) : t("已覆盖个人策略「{name}」", { name }));
  } finally {
    saving.value = false;
  }
}

/** Delete the named copy only. Existing rooms keep the original text. */
async function remove_preset(item) {
  if (!can_save.value || !item.name) return;
  if (await bridge.delete_host_strategy_preset(item.name)) bridge.notify("info", t("已删除个人策略「{name}」", { name: item.name }), {
    actions: [{ label: t("恢复"), onClick: () => {
      if (name_exists(item.name)) return bridge.notify("warning", t("已有同名个人策略，无法恢复"));
      return bridge.save_host_strategy_preset(item.name, item.text);
    } }] });
}
</script>

<template>
  <div class="host-strategy" :class="{ 'is-loose': loose, 'is-management': management }">
    <div class="host-strategy-row">
      <div class="host-strategy-chips" role="radiogroup" :aria-label="management ? t('查看主持策略') : t('主持策略')">
        <button v-for="item in chips" :key="item.key" type="button" role="radio" class="host-strategy-chip"
          :class="{ 'is-selected': shown.key === item.key, 'is-first-personal': item === personal[0] }"
          :aria-checked="shown.key === item.key" :disabled="disabled" :title="item.summary || item.text" @click="choose(item)">{{ item.label }}</button>
      </div>
      <UDropdownMenu v-if="management && personal.length" :items="personal_menu" :content="{ align: 'end' }" :ui="{ content: 'channel-menu' }">
        <UButton :label="t('我的策略')" size="xs" color="neutral" :variant="shown.name ? 'soft' : 'ghost'"
          trailing-icon="i-lucide-chevron-down" :disabled="disabled" />
      </UDropdownMenu>
      <slot name="extra" />
      <UButton v-if="!management" class="host-strategy-manage" :label="manageLabel || t('经验页')" size="xs" color="neutral" variant="ghost"
        :disabled="disabled" @click="emit('manage')" />
    </div>
    <p v-if="!management" class="host-strategy-note" :class="{ 'is-custom': !matched && !props.note }" :title="props.note || note">{{ props.note || note }}</p>
    <template v-else>
      <p class="host-strategy-note" :title="shown.label">{{ t("当前查看「{name}」", { name: shown.label }) }}</p>
      <div :key="shown.key" class="host-strategy-preview" tabindex="0">{{ shown.text || t("均衡沿用主持人的通用规则，没有额外的策略正文。") }}</div>
      <div class="host-strategy-actions">
        <UButton icon="i-lucide-copy" :label="t('复制为新策略')" size="sm" color="neutral" variant="soft"
          :disabled="!can_save" :title="can_save ? undefined : t('连接本机服务后可保存')" @click="start_edit(true)" />
        <UButton :label="t('编辑')" size="sm" color="neutral" variant="ghost" :disabled="!can_save || !shown.name"
          :title="!shown.name ? t('复制为个人策略后可编辑') : undefined" @click="start_edit(false)" />
        <UButton :label="t('删除')" size="sm" color="error" variant="ghost" :disabled="!can_save || !shown.name"
          :title="shown.name ? t('删除个人策略「{name}」', { name: shown.name }) : t('只能删除个人策略')" @click="remove_preset(shown)" />
      </div>
      <UModal v-if="editor" :open="true" :title="editor.copy ? t('复制为新策略') : t('编辑个人策略「{name}」', { name: editor.name })"
        :dismissible="!saving" :close="!saving" :content="{ onInteractOutside: (event) => event.preventDefault() }"
        :ui="{ content: 'glass-panel studio-modal', body: 'dialog-body' }" @update:open="!$event && (editor = null)">
        <template #body>
          <form id="host-strategy-form" class="host-strategy-form" @submit.prevent="save_preset">
            <label v-if="editor.copy">{{ t("个人策略名称") }}
              <UInput v-model="editor.name" :maxlength="MAX_NAME" autofocus class="w-full" :disabled="saving" />
            </label>
            <label>{{ t("策略正文") }}
              <UTextarea v-model="editor.text" :maxlength="MAX_TEXT" :rows="8" class="w-full" :disabled="saving" />
            </label>
          </form>
        </template>
        <template #footer>
          <UButton :label="t('取消')" color="neutral" variant="ghost" :disabled="saving" @click="editor = null" />
          <UButton type="submit" form="host-strategy-form" :label="t('保存')" :loading="saving" :disabled="!can_save" />
        </template>
      </UModal>
    </template>
  </div>
</template>

<style scoped>
.host-strategy { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.host-strategy.is-loose { gap: 6px; }
.host-strategy-row { display: flex; align-items: center; gap: 8px; min-width: 0; min-height: 28px; }
/* One width for 经验页 and 编辑, so switching a room's own copy on or off moves nothing. */
.host-strategy-manage { flex-shrink: 0; align-self: flex-start; justify-content: center; min-width: 4.5em; margin-top: 2px; }
/* Wrap entire chips first. Only a name wider than the row needs to wrap inside its chip. */
.host-strategy-chips { display: flex; flex: 1; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
.host-strategy-chip { flex-shrink: 0; max-width: 100%; min-height: 26px; padding: 2px 11px; border: 1px solid var(--ui-border); border-radius: 13px; color: var(--ui-text-toned); font-size: 12px; white-space: normal; overflow-wrap: anywhere; }
.host-strategy-chip:hover:not(:disabled) { border-color: var(--ui-border-accented); }
.host-strategy-chip:disabled { opacity: .55; cursor: default; }
.host-strategy-chip.is-selected { border-color: color-mix(in srgb, var(--channel-accent) 55%, transparent); background: color-mix(in srgb, var(--channel-accent) 12%, transparent); color: var(--ui-text-highlighted); }
.host-strategy-chip.is-first-personal { position: relative; margin-inline-start: 6px; max-width: calc(100% - 6px); }
.host-strategy-chip.is-first-personal::before { content: ""; position: absolute; inset-inline-start: -7px; top: calc(50% - 8px); width: 1px; height: 16px; background: var(--ui-border); }
@media (max-width: 640px) {
  .host-strategy:not(.is-management) .host-strategy-chips { gap: 4px; }
  .host-strategy:not(.is-management) .host-strategy-chip { padding-inline: 5px; }
}
/* Always exactly one line: switching chips or editing never changes the height. */
.host-strategy-note { margin: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 12px; line-height: 20px; height: 20px; white-space: nowrap; text-overflow: ellipsis; }
.host-strategy-note.is-custom { color: light-dark(#9a6700, #e0b44a); }
.host-strategy.is-management { gap: 8px; }
.host-strategy-preview { height: 4lh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 14px; line-height: 1.6; color: var(--ui-text); }
.host-strategy-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.host-strategy-form, .host-strategy-form label { display: grid; gap: 8px; min-width: 0; }
.host-strategy-form { gap: 16px; }
</style>
