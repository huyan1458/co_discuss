<script>
// Keep only the last account's list and last comparison in memory.
let cached = {};
</script>

<script setup>
import { computed, inject, onBeforeUnmount, ref, shallowRef, watch } from "vue";

import ConfirmDialog from "./ConfirmDialog.vue";
import { t } from "./i18n.js";
import { format_datetime } from "./timezone.js";

const emit = defineEmits(["close"]);
const { bridge, view } = inject("discussion");
const scope = view.value.file_cache_scope;
if (!scope || cached.scope !== scope) cached = { scope };
const history = shallowRef(cached.history);
const selected = ref(cached.diff?.version || history.value?.versions[0]?.id || "");
const diff = shallowRef(cached.diff);
const confirming = ref(false), restoring = ref(false), marking = ref(new Map());
const retry = ref(false);
const SHORT_ID = 8;
const short_id = id => id.slice(0, SHORT_ID);
const versions = computed(() => history.value?.versions || []);
const chosen = computed(() => versions.value.find(row => row.id === selected.value));
const stable = row => marking.value.get(row.id) ?? row.stable;
const options = computed(() => versions.value.map(row => ({
  value: row.id,
  label: [stable(row) ? "★" : "", format_datetime(row.time), short_id(row.id)].filter(Boolean).join(" · "),
})));
const can_restore = computed(() => chosen.value && diff.value?.version === selected.value
  && diff.value.strategy_revision != null && diff.value.changes.length > 0 && !restoring.value);

let active = true, list_request = 0, diff_request = 0;
const current = () => active && scope === view.value.file_cache_scope;
onBeforeUnmount(() => { active = false; });
watch(() => view.value.file_cache_scope, () => {
  cached = {};
  emit("close");
});

function show_list({ versions, version_available, strategy_revision }) {
  history.value = cached.history = { versions, version_available, strategy_revision };
  if (!chosen.value || !version_available) selected.value = version_available ? versions[0]?.id || "" : "";
  if (!selected.value || diff.value?.strategy_revision !== strategy_revision) {
    confirming.value = false;
    diff.value = cached.diff = null;
  }
}

async function load_history() {
  const request = ++list_request;
  retry.value = false;
  try {
    const result = await bridge.manage_experience({ action: "version_list" });
    if (!current() || request !== list_request) return;
    show_list(result);
    if (selected.value) await compare(selected.value);
  } catch (error) {
    if (!current() || request !== list_request || diff.value || (history.value && !chosen.value)) return;
    retry.value = true;
    bridge.notify("error", error.message);
  }
}

async function compare(version) {
  const request = ++diff_request;
  selected.value = version;
  retry.value = false;
  if (diff.value?.version !== version) {
    confirming.value = false;
    diff.value = cached.diff = null;
  }
  try {
    const result = await bridge.manage_experience({ action: "version_diff", version });
    if (!current() || request !== diff_request || version !== selected.value) return;
    const { changes, strategy_revision } = result;
    if (confirming.value && strategy_revision !== diff.value?.strategy_revision) confirming.value = false;
    diff.value = cached.diff = { version, changes, strategy_revision };
  } catch (error) {
    if (!current() || request !== diff_request || diff.value) return;
    retry.value = true;
    bridge.notify("error", error.message);
  }
}

async function mark_stable() {
  const row = chosen.value;
  if (!row || !current() || marking.value.has(row.id)) return;
  const target = !row.stable;
  marking.value.set(row.id, target);
  try {
    const result = await bridge.manage_experience({ action: "version_stable", version: row.id,
      stable: target, strategy_revision: history.value.strategy_revision });
    if (!current() || !result) return;
    ++list_request;
    show_list(result);
    if (selected.value && !diff.value) compare(selected.value);
  } catch (error) {
    if (current()) {
      bridge.notify("error", error.message);
      load_history();
    }
  } finally {
    marking.value.delete(row.id);
  }
}

async function restore() {
  if (!current() || !can_restore.value) return;
  const { version, strategy_revision } = diff.value;
  restoring.value = true;
  try {
    const result = await bridge.manage_experience({ action: "version_restore", version, strategy_revision });
    if (!current() || !result) return;
    ++list_request;
    show_list(result);
    if (result.strategy_version) bridge.notify("info", t("已恢复版本 {version}，下次派活时生效。", { version: short_id(version) }));
    else bridge.notify("warning", t("配置已恢复，但未能记录新版本。"));
    if (selected.value) await compare(selected.value);
  } catch (error) {
    if (current()) {
      bridge.notify("error", error.message);
      ++diff_request;
      diff.value = cached.diff = null;
      await load_history();
    }
  } finally { restoring.value = false; }
}

function heading(key) {
  const [kind, name] = key.split(":");
  const id = key.slice(kind.length + 1);
  switch (kind) {
    case "rule": return t("通用规则 · {id}", { id: short_id(id) });
    case "strategy": return t("个人策略 · {name}", { name: id });
    case "prompt": return t("所有成员的提示词");
    case "model": return t("主持模型规则 · {name}", { name: id });
    case "platform": return t("平台提示词 · {name}", { name: id });
    case "member": return t("专属提示词 · {name}", { name: id });
    case "trial": return t("{room} 的试用规则 · {id}", { room: bridge.room_title(name), id: short_id(id.slice(name.length + 1)) });
    case "order": return t("条目顺序");
    default: return key;
  }
}

function describe(value) {
  if (value == null) return t("无此项");
  if (typeof value === "string") return value || t("未设置");
  if (Array.isArray(value)) return value.map(heading).join("\n");
  if ("after" in value) {
    return t("试用基准\n{base}\n\n试用内容\n{trial}", { base: describe(value.before), trial: describe(value.after) });
  }
  const lines = [value.text ?? t("沿用内置内容")];
  if (value.enabled != null) lines.push(value.enabled ? t("已启用") : t("已停用"));
  if (value.expires_at) lines.push(t("到期时间为 {time}", { time: format_datetime(value.expires_at) }));
  return lines.join("\n") || t("未设置");
}

load_history();
</script>

<template>
  <UModal :open="true" :title="t('版本历史')" :content="{ onInteractOutside: event => event.preventDefault() }"
    :ui="{ content: 'glass-panel studio-modal strategy-history-modal', body: 'dialog-body strategy-history-body' }"
    @update:open="open => { if (!open) emit('close'); }">
    <template #body>
      <div class="history-tools">
        <USelect :model-value="selected" :items="options" :aria-label="t('选择历史版本')" :disabled="!chosen"
          :placeholder="history || retry ? t('选择历史版本') : t('加载中…')" @update:model-value="compare" />
        <UButton icon="i-lucide-star" color="neutral" :variant="chosen && stable(chosen) ? 'soft' : 'outline'"
          :label="chosen && stable(chosen) ? t('取消稳定标记') : t('标为稳定版')" :aria-pressed="Boolean(chosen && stable(chosen))"
          :disabled="!chosen || history.strategy_revision == null || marking.has(selected)" @click="mark_stable" />
        <UButton :disabled="!can_restore" :loading="restoring" :label="t('恢复此版本')" @click="confirming = true" />
      </div>
      <div :key="selected" class="history-changes">
        <div v-if="retry" class="history-status">
          <UButton color="neutral" variant="outline" :label="t('重试')" @click="load_history" />
        </div>
        <p v-else-if="history && !history.version_available" class="history-status">
          {{ t("版本历史不可用。请检查运行共议的电脑是否已安装 Git。现有配置仍可使用。") }}
        </p>
        <p v-else-if="history && !chosen" class="history-status">{{ t("还没有保存过版本。") }}</p>
        <template v-else-if="!diff">
          <USkeleton v-for="index in 2" :key="index" class="h-24 w-full" />
        </template>
        <p v-else-if="!diff.changes.length" class="history-status">{{ t("此版本与当前配置相同。") }}</p>
        <article v-for="change in diff?.changes" v-else :key="change.id">
          <h3>{{ heading(change.id) }}</h3>
          <div class="history-pair">
            <section><small>{{ t("当前配置") }}</small><p>{{ describe(change.before) }}</p></section>
            <section><small>{{ t("恢复后") }}</small><p>{{ describe(change.after) }}</p></section>
          </div>
        </article>
      </div>
      <ConfirmDialog v-model:open="confirming" :title="t('恢复版本 {version}？', { version: short_id(selected) })"
        :description="t('将按所示差异恢复此账号的配置，并保留旧版本。下次派活时生效，运行中的任务不受影响。')"
        :confirm-label="t('确认恢复')" @confirm="restore" />
    </template>
  </UModal>
</template>

<style scoped>
:global(html .glass-panel.studio-modal.strategy-history-modal) { width: calc(100vw - 24px); max-width: 820px; height: min(660px, 100dvh - 32px); }
:global(.studio-modal .strategy-history-body) { display: flex; flex-direction: column; min-height: 0; overflow: hidden; gap: 16px; }
.history-tools { display: grid; grid-template-columns: minmax(0, 1fr) 9rem auto; gap: 8px; }
.history-tools > * { min-width: 0; justify-content: center; }
.history-tools > :first-child { justify-content: space-between; }
.history-changes { display: grid; align-content: start; gap: 14px; overflow: auto; scrollbar-gutter: stable; }
.history-status { margin: 32px auto; max-width: 32em; text-align: center; color: var(--ui-text-muted); font-size: 14px; }
article { min-width: 0; font-size: 14px; overflow-wrap: anywhere; }
h3 { margin-bottom: 6px; font-weight: 600; }
.history-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); border: 1px solid var(--ui-border); border-radius: 10px; overflow: hidden; }
section { padding: 10px 12px; background: var(--ui-bg-muted); }
section + section { background: color-mix(in srgb, var(--ui-primary) 6%, transparent); }
small { color: var(--ui-text-muted); }
section + section small { color: var(--ui-primary); }
section p { margin-top: 4px; white-space: pre-wrap; line-height: 1.6; }
@media (max-width: 640px) {
  .history-tools { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .history-tools > :first-child { grid-column: 1 / -1; }
  .history-pair { grid-template-columns: minmax(0, 1fr); }
}
</style>
