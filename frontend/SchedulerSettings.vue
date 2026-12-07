<script setup>
import { use_model_search } from "./ModelEffortPicker.vue";
/**
 * Optional smart scheduling: the new-room form edits the draft for the room to create; the room's settings (`room`) edit
 * the open room's own scheduling, shown `compact` as a switch with a one-line summary whose settings open on demand.
 * The key goes only to the local private store.
 */
import { computed, inject, nextTick, ref, watch } from "vue";
import RosterAdd from "./RosterAdd.vue";
import CapabilitySlot from "./CapabilitySlot.vue";
import { t } from './i18n.js';

const props = defineProps({ free: { type: Boolean, default: false }, blocker: { type: String, default: "" },
  room: { type: Boolean, default: false }, compact: { type: Boolean, default: false }, disabled: { type: Boolean, default: false } });
const { view, bridge } = inject("discussion");
// The open room's saved scheduling, with the key saved on this computer for its provider's root.
const room_saved = computed(() => {
  const saved = view.value.launch.room_models?.scheduler;
  if (!saved) return { enabled: false };
  const base_url = view.value.launch.scheduler_providers?.[saved.provider]?.base_url;
  return { enabled: true, ...saved, api_key_ref: view.value.launch.api_keys?.[base_url] || "" };
});
// In a room, a choice that cannot be saved yet (no model or key) waits here until it is complete.
const room_draft = ref(null);
const scheduler = computed(() => props.room ? room_draft.value || room_saved.value : view.value.launch.scheduler || {});
/** Change some fields, in order: the draft writes the new-room form; a room saves once provider, model and key are all there. */
async function write(fields) {
  if (!props.room) { for (const [field, value] of Object.entries(fields)) bridge.write_scheduler(field, value); return; }
  const next = { ...scheduler.value, ...fields };
  if ("provider" in fields || (fields.enabled && !next.provider)) {
    const providers = view.value.launch.scheduler_providers || {};
    next.provider ||= Object.keys(providers).find((name) => view.value.launch.api_keys?.[providers[name].base_url]) || Object.keys(providers)[0] || "";
    const preset = providers[next.provider];
    next.model = preset?.models[0] || "";
    next.api_key_ref = preset ? view.value.launch.api_keys?.[preset.base_url] || "" : "";
  }
  if (next.enabled && !(next.provider && next.model && next.api_key_ref)) { room_draft.value = next; return; }
  room_draft.value = next;
  try { if (next.enabled || room_saved.value.enabled) await bridge.set_room_scheduler(next.enabled ? next : null); }
  catch (failure) { bridge.notify("error", failure.message); }
  finally { if (room_draft.value === next) room_draft.value = null; }
}
const providers = computed(() => Object.entries(view.value.launch.scheduler_providers || {}).map(([value, item]) => ({ value, label: item.label })));
const models = computed(() => bridge.sort_model_items((view.value.launch.scheduler_providers?.[scheduler.value.provider]?.models || []).map((id) => ({ label: id, value: id }))));
const { items: model_items, on_input: search_models, on_open: reset_model_search } = use_model_search(() => models.value);
// Brand marks for the add row and card; OpenAI's mark reuses the Codex avatar colors.
const PROVIDER_ICONS = { jev: { icon: "/icons/typesafe.png" }, decisions: { icon: "/icons/openai.svg", style: "codex" } };
// Only one decision model per room fills a single slot: choosing another provider replaces the current one.
const active = computed(() => Boolean(scheduler.value.enabled) && !props.blocker);
const add_row = ref(null);
const add_items = computed(() => providers.value.map(({ value, label }) => {
  const selected = active.value && scheduler.value.provider === value;
  return { value, name: label, initials: label.slice(0, 2), ...PROVIDER_ICONS[value], disabled: Boolean(props.blocker), selected,
    title: selected ? t('当前决策模型') : active.value ? t('替换为 {value1}', { value1: label }) : label, aria_label: active.value && !selected ? t('替换决策模型为 {value1}', { value1: label }) : t('添加决策模型 {value1}', { value1: label }) };
}));
const api_key = ref(""), key_visible = ref(false), saving = ref(false);
// The card shows a summary; its settings stay behind "设置" like the participant cards. A compact row shows only the back.
const editing = ref(false);
// Opening the back remembers the settings so Cancel can restore them.
let opened_with = null;
function open_settings() {
  opened_with = { ...scheduler.value };
  editing.value = true;
}
/** Keep what was saved and close the back; in a room, a choice still missing its model or key is dropped. */
function close_settings() {
  opened_with = null;
  editing.value = false;
  api_key.value = "";
  key_visible.value = false;
  if (props.room) room_draft.value = null;
}
/** Discard edits made since the back opened. */
function cancel_settings() {
  const before = opened_with;
  opened_with = null;
  api_key.value = "";
  editing.value = false;
  if (!before) return;
  if (!props.room) { write({ model: before.model, api_key_ref: before.api_key_ref }); return; }
  // A room puts back what it had saved, or drops a choice that was never saved.
  room_draft.value = null;
  const now = room_saved.value;
  if (["enabled", "provider", "model"].some((field) => (before[field] || "") !== (now[field] || ""))) {
    const complete = before.enabled && before.provider && before.model && before.api_key_ref;
    bridge.set_room_scheduler(complete ? before : null).catch((failure) => bridge.notify("error", failure.message));
  }
}
/** Add one provider as the room's decision model; the provider goes first so it brings its preset model and saved key. */
function add_provider(provider) {
  if (active.value && scheduler.value.provider === provider) return;
  editing.value = false;
  opened_with = null;
  write({ provider, enabled: true });
  nextTick(() => { if (status.value.tone !== "ready") open_settings(); });
}
/** Remove the decision model and return keyboard focus to the add row. */
function remove_provider() {
  close_settings();
  write({ enabled: false });
  nextTick(() => add_row.value?.focus_first());
}
const provider_label = computed(() => providers.value.find((item) => item.value === scheduler.value.provider)?.label || t('未选择'));
const status = computed(() => !scheduler.value.model ? { tone: "warn", text: t('未选模型') } : !scheduler.value.api_key_ref ? { tone: "warn", text: t('缺少密钥') } : { tone: "ready", text: t('已配置') });
// A key saved earlier is never sent back to the page, so only a masked mark stands in for it.
const SAVED_MARK = "••••••••••••";
// A key entered for one provider does not belong to another.
watch(() => scheduler.value.provider, () => { api_key.value = ""; });
const check = ref({ state: "" });
// A changed provider, model or key needs a fresh check.
watch(() => [scheduler.value.provider, scheduler.value.model, scheduler.value.api_key_ref], () => { check.value = { state: "" }; });
// Turning scheduling off closes the card so it reopens as a summary.
watch(() => scheduler.value.enabled, (enabled) => { if (!enabled) editing.value = false; });

/** Send one tiny question through the local service so the configuration is proven before the room relies on it. */
async function check_config() {
  check.value = { state: "loading" };
  try { await bridge.check_scheduler(scheduler.value); check.value = { state: "ok" }; bridge.notify("info", t('检查通过：决策模型已响应')); }
  catch (failure) { check.value = { state: "error" }; bridge.notify("error", failure.message); }
}
const description = computed(() => props.free
  ? t('接入决策模型，推荐更适合回答的成员，由你一键采纳。')
  : t('接入决策模型，自动安排插话回应与下一轮发言。'));

/** Persist the entered key and close only after the write succeeds. */
async function finish_settings() {
  if (saving.value) return;
  if (!api_key.value.trim()) { close_settings(); return; }
  saving.value = true;
  try {
    const api_key_ref = await bridge.save_scheduler_api_key(api_key.value, scheduler.value.provider);
    if (props.room) await write({ api_key_ref });
    close_settings();
  }
  catch (failure) { bridge.notify("error", failure.message); }
  finally { saving.value = false; }
}
</script>

<template>
  <div class="scheduler-settings">
    <p v-if="!compact && !active" class="scheduler-description">{{ blocker ? `${description}（${blocker}）` : description }}</p>
    <RosterAdd v-if="!disabled && !active" ref="add_row" :label="t('添加决策模型')" :items="add_items" @add="add_provider" />
    <p v-if="!active" class="scheduler-empty">{{ disabled ? t('未开启') : t('未添加决策模型。只能放一个，点其他供应商会替换。') }}</p>
    <CapabilitySlot v-else :name="provider_label" :icon="PROVIDER_ICONS[scheduler.provider]?.icon" :initials="provider_label.slice(0, 2)"
      :avatar-style="PROVIDER_ICONS[scheduler.provider]?.style" :status="status" :detail="scheduler.model || t('未选择')"
      :editing="editing" :disabled="disabled" :saving="saving" :settings-label="t('设置智能调度的决策模型')"
      removable :remove-label="t('移出决策模型 {value1}', { value1: provider_label })"
      @settings="open_settings" @remove="remove_provider" @cancel="cancel_settings" @done="finish_settings">
      <template #tools>
        <UButton icon="i-lucide-zap" :aria-label="t('检查智能调度配置')" :title="t('检查配置：向决策模型发送一道极短的是非题，核对供应商、模型与密钥')" size="xs" variant="ghost"
          :color="check.state === 'ok' ? 'success' : check.state === 'error' ? 'error' : 'neutral'" :loading="check.state === 'loading'"
          :disabled="!scheduler.api_key_ref || !scheduler.model || !view.launch.available" @click="check_config" />
      </template>
      <RosterAdd :label="t('添加决策模型')" :items="add_items" @add="add_provider" />
      <label class="scheduler-field"><span>{{ t('模型') }}</span><UInputMenu mode="autocomplete" ignore-filter :model-value="scheduler.model || ''" :items="model_items" value-key="value" @input="search_models" @update:open="reset_model_search" :aria-label="t('智能调度模型')" :placeholder="t('模型 ID')" size="xs" class="w-full" @update:model-value="write({ model: $event })" /></label>
      <label class="scheduler-field"><span>{{ t('密钥') }}</span>
        <UInput v-model="api_key" type="text" autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true" :placeholder="scheduler.api_key_ref ? SAVED_MARK : t('填写所选供应商的 API Key')" :aria-label="t('智能调度 API Key')" size="xs" class="w-full" :loading="saving" :ui="{ base: key_visible ? '' : 'scheduler-key-masked', trailing: 'pe-0.5' }" @keydown.enter.prevent="finish_settings">
          <template #trailing><UButton :icon="key_visible ? 'i-lucide-eye-off' : 'i-lucide-eye'" :disabled="!api_key" :aria-label="key_visible ? t('隐藏密钥') : t('显示密钥')" :aria-pressed="key_visible" size="xs" color="neutral" variant="link" @click="key_visible = !key_visible" /></template>
        </UInput>
      </label>
      <p class="scheduler-note">{{ t('决策模型只做选择、不生成文本，只按输入计费。判断时会把房间标题和最近 10～20 条消息发给所选供应商；密钥只存本机。') }}</p>
    </CapabilitySlot>
  </div>
</template>

<style scoped>
.scheduler-settings { display: grid; gap: 10px; min-width: 0; }
.scheduler-empty { margin: 0; padding: 18px 12px; border: 1px dashed var(--ui-border); border-radius: 8px; text-align: center; color: var(--ui-text-muted); font-size: 12px; }
.scheduler-description { margin: 0; color: var(--ui-text-muted); font-size: 13px; }
.scheduler-field { display: grid; grid-template-columns: max-content minmax(0, 1fr); align-items: center; gap: 8px; color: var(--ui-text-muted); font-size: 12px; }
.scheduler-note { margin: 0; color: var(--ui-text-muted); font-size: 11px; line-height: 1.5; }
.scheduler-settings :deep(.scheduler-key-masked) { -webkit-text-security: disc; }
</style>
