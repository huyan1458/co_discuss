<script setup>
/**
 * The editable configuration of one roster entry or joined member in the full-screen member picker (room #35949):
 * 接入, 平台 (a member added from a preset), the connection a local entry still lacks, 模型 / 强度 / 速度 (the shared
 * ModelEffortPicker, or ApiSettings for a model API member), 项目 and 启动; the expert prompt lives in the 档案 (#37400).
 * Every change applies at once; the picker's save bar decides whether it is kept as a preset.
 *
 * Props: `name` (member, platform or preset name the model list is kept under), `profile` (effective launch profile),
 * `member` (a joined member: edits go to its launch profile and its start can browse conversations; otherwise a roster
 * entry's draft), `mode` (cli or manual), `modes` (`{ value, label, title, disabled }` start choices), `platforms`
 * (`{ value, label }` for a member from a preset, else empty).
 * Emits `field` (field, value), `model`, `reset`, `mode` and `platform`.
 */
import { computed, inject, ref, watch } from "vue";
import ModelEffortPicker from "./ModelEffortPicker.vue";
import ApiSettings from "./ApiSettings.vue";
import SessionBrowser from "./SessionBrowser.vue";
import { access_choice_checked, access_choices, member_default_access } from "./member-actions.js";
import { SOFTWARE_PLATFORM_ORDER, adapter_profile, same_session_family } from "../runner/adapters/profiles.mjs";
import { cache_scope, read_software_snapshot } from "./latest-guard.js";
import { t } from "./i18n.js";

const props = defineProps({
  name: { type: String, required: true }, profile: { type: Object, required: true }, member: Boolean,
  mode: { type: String, default: "cli" }, modes: { type: Array, default: () => [] }, platforms: { type: Array, default: () => [] },
});
const emit = defineEmits(["field", "model", "reset", "mode", "platform"]);
const { view, bridge } = inject("discussion");
const platform = computed(() => bridge.platform_of(props.name));
const entries = computed(() => bridge.launch_clients[platform.value] || []);
const cross_platform = computed(() => props.platforms.length > 0);
// When a preset/advisor/new expert may switch platforms, fold only connected entries into the single 接入 picker,
// ordered to match 设置 → AI 软件 (SOFTWARE_PLATFORM_ORDER, then cli before app).
const access_entries = computed(() => {
  if (!cross_platform.value) return entries.value;
  const snapshot_items = read_software_snapshot(cache_scope(view.value))?.items;
  const by_adapter = Array.isArray(snapshot_items) && snapshot_items.length
    ? new Map(snapshot_items.filter((item) => item.adapter).map((item) => [item.adapter, item]))
    : null;
  const platform_rank = (name) => {
    const index = SOFTWARE_PLATFORM_ORDER.indexOf(name);
    return index === -1 ? SOFTWARE_PLATFORM_ORDER.length : index;
  };
  const kind_rank = (adapter) => {
    const kind = adapter_profile(adapter)?.kind;
    return kind === "cli" ? 0 : kind === "app" ? 1 : 2;
  };
  const ordered = [...props.platforms].sort((a, b) => platform_rank(a.value) - platform_rank(b.value));
  return ordered.flatMap((item) => [...(bridge.launch_clients[item.value] || [])]
    .sort((a, b) => kind_rank(a.value) - kind_rank(b.value))
    .filter((client) => {
      if (!by_adapter) return true;
      const state = by_adapter.get(client.value);
      if (!state) return true;
      return Boolean(state.installed && state.connected && !state.path_missing && !state.disabled);
    })
    .map((client) => ({
      value: `${item.value}:${client.value}`,
      label: client.label,
    })));
});
const selected_entry = computed(() => {
  const adapter = props.profile.adapter || (entries.value.length === 1 ? entries.value[0].value : cross_platform.value ? entries.value[0]?.value || "" : "");
  if (!cross_platform.value) return adapter;
  return platform.value && adapter ? `${platform.value}:${adapter}` : "";
});
function choose_entry(value) {
  if (!cross_platform.value) return emit("field", "adapter", value);
  const split = String(value || "").indexOf(":");
  if (split <= 0) return;
  const next_platform = value.slice(0, split), next_adapter = value.slice(split + 1);
  if (next_platform === platform.value) emit("field", "adapter", next_adapter);
  else emit("platform", next_platform, next_adapter);
}
const restricted = computed(() => view.value.launch.projects_restricted === true);
const automatic = computed(() => props.mode === "cli");
const relay_only = computed(() => !view.value.launch.available && Boolean(view.value.launch.relay));
// A member's own entry is chosen here only while the local service wakes it and the account may pick software.
const entry_locked = computed(() => !automatic.value || restricted.value || relay_only.value || access_entries.value.length < 2);
const entry_title = computed(() => !automatic.value ? t("手动启动时由你打开的软件决定") : restricted.value ? t("托管账号按电脑主人的设置接入")
  : relay_only.value ? t("由电脑上配置的软件唤醒") : access_entries.value.length < 2 ? t("此平台只有这一种接入方式") : "");
const api_member = computed(() => automatic.value && (props.profile.adapter === "api" || (!props.member && entries.value.length === 1 && entries.value[0]?.value === "api")));
const effective_adapter = computed(() => props.profile.adapter || (api_member.value ? "api" : ""));

// Project access: the level asked for, raised to the nearest its software offers (the same rule as the member card).
const full_only = computed(() => bridge.full_only_hint(effective_adapter.value));
const restricted_hint = computed(() => bridge.restricted_access_hint(props.profile));
const wanted_access = computed(() => props.profile.project_access || member_default_access(view.value.launch));
const access = computed(() => full_only.value ? "full" : bridge.supported_access(effective_adapter.value, wanted_access.value));
const sets_access = computed(() => !props.member || automatic.value && bridge.launch_can_set_access(props.name, view.value.launch));
const access_items = computed(() => access_choices(effective_adapter.value, full_only.value, restricted_hint.value));

/** Choose a project level with its ask flag, or say why a greyed one cannot be chosen. */
function choose_access(option) {
  if (option.explain_on_click) return bridge.notify("info", option.hint);
  emit("field", "project_access", option.base);
  emit("field", "ask_on_exceed", option.ask);
}

// A local entry still missing its path, IPC directory or source chat asks for it here; a field stays while it is edited.
const CONNECTION_FIELDS = { executable: { label: t("路径"), placeholder: t("可执行文件完整路径") },
  ipc_directory: { label: "IPC", placeholder: t("Sidecar IPC 目录") }, source_thread_id: { label: t("聊天"), placeholder: t("Codex App 来源聊天 ID") } };
const asked = ref([]);
const missing_connection = computed(() => {
  const adapter = props.profile.adapter;
  if (!props.member || !automatic.value || !adapter || adapter === "api" || restricted.value || relay_only.value) return [];
  return (adapter === "antigravity" ? ["ipc_directory"] : adapter === "codex" ? ["executable", "source_thread_id"] : ["executable"]).filter((field) => !props.profile[field]);
});
watch(missing_connection, (fields) => { asked.value = [...new Set([...asked.value, ...fields])]; }, { immediate: true });
watch(() => props.name, () => { asked.value = [...missing_connection.value]; });
const connection = computed(() => asked.value.map((field) => ({ field, ...CONNECTION_FIELDS[field] })));
const configurable = computed(() => !props.member || automatic.value && bridge.launch_model_state(props.name, view.value.launch, props.profile).supported);
const configuration_note = computed(() => {
  if (!automatic.value) return t("手动启动时，模型与思考强度在你打开的软件里选择。");
  const facts = adapter_profile(props.profile.adapter);
  if (facts?.kind === "app") return t("模型与思考强度在 App 原聊天中选择，本页不覆盖 App 设置。");
  if (facts?.kind === "cli") return t("此软件未提供可读取的模型列表。");
  return t("先选择软件入口。支持启动参数的 CLI 可在这里设置模型与强度。");
});

// 历史会话: a joined member woken by the local service may resume a conversation its software already holds.
const browsing = ref(false);
const browse_adapter = computed(() => {
  if (!props.member) return "";
  if (adapter_profile(props.profile.adapter)?.browse_sessions) return props.profile.adapter;
  return relay_only.value ? "" : entries.value.find((item) => adapter_profile(item.value)?.browse_sessions)?.value || "";
});
const current_mode = computed(() => props.mode === "cli" && props.profile.session_id ? "history" : props.mode);

/** Pick a start; 历史会话 opens the conversation list and binds only the conversation picked there. */
function choose_mode(option) {
  if (option.disabled) return;
  if (option.value === "history") { browsing.value = true; return; }
  emit("mode", option.value);
}

/** Bind the picked conversation through the entry that listed it. */
function resume_session(session) {
  if (props.mode !== "cli") emit("mode", "cli");
  if (props.profile.adapter !== browse_adapter.value && !relay_only.value) emit("field", "adapter", browse_adapter.value);
  emit("field", "session_id", session.id);
}
// A conversation belongs to the software that holds it: another entry keeps it only when both share one session store.
watch(() => props.profile.adapter, (next, previous) => {
  if (props.member && previous && next && next !== previous && props.profile.session_id && !same_session_family(next, previous)) emit("field", "session_id", null);
});
</script>

<template>
  <div class="member-config">
    <div class="member-config-row">
      <span>{{ t("接入") }}</span>
      <USelect :model-value="selected_entry" :items="access_entries" :placeholder="t('选择 CLI / App')" :disabled="entry_locked" :title="entry_title" :aria-label="t('{value1} 软件入口', { value1: name })" size="sm" class="w-full" @update:model-value="choose_entry" />
    </div>
    <div v-for="item in connection" :key="item.field" class="member-config-row">
      <span>{{ item.label }}</span>
      <UInput :model-value="profile[item.field] || ''" :placeholder="item.placeholder" :aria-label="`${name} ${item.placeholder}`" size="sm" class="w-full" @update:model-value="emit('field', item.field, $event)" />
    </div>
    <ApiSettings v-if="api_member" class="member-config-api" :name="name" effort />
    <ModelEffortPicker v-else-if="configurable && !connection.length" :name="name" :profile="profile" :portable="!member" inline @model="emit('model', $event)" @effort="emit('field', 'effort', $event)" @service-tier="emit('field', 'service_tier', $event)" @reset="emit('reset')" />
    <p v-else class="member-config-note"><UIcon name="i-lucide-monitor" />{{ configuration_note }}</p>
    <div class="member-config-row">
      <span>{{ t("项目") }}</span>
      <div class="expert-card-modes member-config-access" role="radiogroup" :aria-label="t('{value1} 的项目文件权限', { value1: name })" :aria-disabled="!sets_access" :title="sets_access ? undefined : t('此接入方式的项目权限由软件自己决定')">
        <button v-for="option in access_items" :key="option.key" type="button" role="radio" :title="option.hint ? t(option.hint) : undefined"
          :disabled="!sets_access || option.disabled && !option.explain_on_click" :aria-checked="sets_access && access_choice_checked(option, access, profile.ask_on_exceed)" @click="choose_access(option)">{{ t(option.label) }}</button>
      </div>
    </div>
    <div class="member-config-row">
      <span>{{ t("启动") }}</span>
      <div class="expert-card-modes" role="radiogroup" :aria-label="t('{value1} 启动方式', { value1: name })">
        <button v-for="option in modes" :key="option.value" type="button" role="radio" :title="option.title" :disabled="option.disabled"
          :aria-checked="current_mode === option.value" @click="choose_mode(option)">{{ option.label }}</button>
      </div>
    </div>
    <SessionBrowser v-if="browse_adapter" v-model:open="browsing" :name="name" :adapter="browse_adapter" :directory="profile.cwd || view.launch.workspace?.cwd || ''" :selected="profile.session_id || ''" @pick="resume_session" />
  </div>
</template>

<style scoped>
.member-config { position: relative; display: grid; gap: 9px; min-width: 0; color: var(--ui-text-muted); font-size: 12px; }
.member-config-row, .member-config :deep(.expert-card-field), .member-config :deep(.api-field) { display: grid; grid-template-columns: 40px minmax(0, 1fr); align-items: center; gap: 10px; min-width: 0; }
.member-config-row > span:first-child, .member-config :deep(.expert-card-field > span:first-child), .member-config :deep(.api-field > span:first-child) { color: var(--ui-text-dimmed); font-size: 12px; }
.member-config-row.is-tall { align-items: start; }
.member-config-row.is-tall > span:first-child { padding-top: 6px; }
.member-config :deep(.expert-card-modes) { min-width: 0; }
.member-config :deep(.expert-card-modes button) { flex: 1 1 0; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
/* Six project levels: each sized to its words so none is cut on a phone; a narrow width wraps the row, the same in every choice. */
.member-config .member-config-access { flex-wrap: wrap; }
.member-config .member-config-access button { flex: 1 1 auto; padding: 0 4px; overflow: visible; text-overflow: clip; }
.member-config :deep(.expert-card-modes[aria-disabled="true"]) { opacity: .5; }
.member-config :deep(.speed-tier-switch), .member-config :deep(.speed-tier-unavailable) { width: 100%; }
/* Align ModelRefresh with the 28x28 square [∞] button on the inline effort row directly below. */
.member-config :deep(.model-picker .model-refresh) { width: 28px; height: 28px; justify-content: center; border: 1px solid var(--ui-border-accented); border-radius: 6px; padding: 0; }
/* The strength row aligns its label with the other rows; 恢复默认 sits at the end of the speed row. */
.member-config :deep(.model-effort-slot) { display: grid; grid-template-columns: 40px minmax(0, 1fr); align-items: center; block-size: auto; min-block-size: 28px; gap: 10px; }
.member-config :deep(.model-effort-label) { display: block; grid-column: 1; color: var(--ui-text-dimmed); font-size: 12px; }
.member-config :deep(.model-effort-slot > :not(.model-effort-label)) { grid-column: 2; }
.member-config :deep(.expert-card-catalog) { margin: -4px 0 0 50px; display: flex; gap: 8px; color: var(--ui-text-dimmed); font-size: 11px; }
.member-config :deep(.expert-card-catalog > button) { color: var(--channel-accent); }
.member-config :deep(.expert-card-defaults) { justify-self: end; margin-top: -4px; color: var(--ui-text-dimmed); font-size: 11px; }
.member-config :deep(.expert-card-defaults:hover:not(:disabled)) { color: var(--channel-accent); }
.member-config :deep(.expert-card-defaults:disabled) { opacity: .4; }
.member-config :deep(.api-settings) { display: grid; gap: 9px; }
.member-config-note { display: flex; gap: 6px; margin: 0; color: var(--ui-text-muted); font-size: 12px; line-height: 1.6; }
.member-config-note > .iconify { flex-shrink: 0; width: 13px; height: 13px; margin-top: 3px; }
</style>
