<script>
import { shallowReactive } from "vue";

const media_settings_cache = shallowReactive(new Map());
const media_settings_reads = new Map();
const media_settings_writes = new Map();
const media_settings_versions = new Map();
const media_key = (scope, mode) => JSON.stringify([scope, mode]);

/** Return the last service settings confirmed for this computer and account. */
export function cached_media_settings(scope, mode) {
  return media_settings_cache.get(media_key(scope, mode));
}

/** Deduplicate reads without letting a late read overwrite a newer settings write. */
export function read_media_settings(bridge, scope, mode) {
  const key = media_key(scope, mode);
  if (media_settings_writes.has(key)) return media_settings_writes.get(key);
  if (media_settings_reads.has(key)) return media_settings_reads.get(key);
  const version = media_settings_versions.get(key);
  const pending = bridge.local_request(`${mode}-settings`, {}).then(result => {
    if (media_settings_versions.get(key) === version) media_settings_cache.set(key, result);
    return media_settings_cache.get(key);
  }).finally(() => media_settings_reads.delete(key));
  media_settings_reads.set(key, pending);
  return pending;
}

export function write_media_settings(bridge, scope, mode, input) {
  const key = media_key(scope, mode);
  media_settings_versions.set(key, (media_settings_versions.get(key) || 0) + 1);
  const pending = (media_settings_writes.get(key) || Promise.resolve()).catch(() => {}).then(async () => {
    if (bridge.snapshot().file_cache_scope !== scope) return;
    const result = await bridge.local_request(`${mode}-settings`, input);
    media_settings_cache.set(key, result);
    return result;
  }).finally(() => { if (media_settings_writes.get(key) === pending) media_settings_writes.delete(key); });
  media_settings_writes.set(key, pending);
  return pending;
}
</script>

<script setup>
import { use_model_search } from "./ModelEffortPicker.vue";
/**
 * Image or video generation service for a room: adding it in Create Room or switching it on in Collaboration Settings
 * lets the room generate media. Endpoint, key, model and limits belong to this computer (saved once, shared across rooms);
 * `enabled` and `mode` belong to this room. Keys go only to the local private store and never return to the page.
 */
import { computed, inject, nextTick, onMounted, reactive, ref, watch } from "vue";
import { create_latest_guard } from "./latest-guard.js";
import RosterAdd from "./RosterAdd.vue";
import ModelSettings from "./ModelSettings.vue";
import CapabilitySlot from "./CapabilitySlot.vue";
import { t } from "./i18n.js";

const props = defineProps({ enabled: Boolean, mode: { type: String, default: "api" }, disabled: Boolean, compact: Boolean, video: Boolean, modelService: Boolean, specialist: String, specialistOptions: { type: Array, default: () => [] } });
const emit = defineEmits(["update:enabled", "update:mode", "update:specialist"]);
const { bridge, view } = inject("discussion");
const LABEL = props.modelService ? "Tripo" : props.video ? "OpenAI Videos" : "OpenAI Images";
const service_mode = props.modelService ? "model" : props.video ? "video" : "image";
const VIDEO_SIZES = ["720x1280", "1280x720", "1024x1792", "1792x1024"];
const VIDEO_LIMITS = { max_seconds: 12, allowed_sizes: VIDEO_SIZES };
const IMAGE_LIMITS = { max_n: 10, max_quality: "max", max_pixels: 8294400 };
const QUALITIES = ["low", "medium", "high", "xhigh", "max"];
const mode_labels = computed(() => ({ api: t("API 生图"), codex: t("订阅生图"), both: t("两者都开") }));
const subscription_only = computed(() => !props.modelService && !props.video && props.mode === "codex");
const action_label = computed(() => props.modelService ? t("设置 Tripo") : props.video ? t("设置视频服务") : t("设置生图服务"));
const scope = computed(() => view?.value?.file_cache_scope || "");
const empty_settings = () => ({ base_url: "", model: "", api_key_ref: "", configured: false, catalog: [], limits: props.video ? VIDEO_LIMITS : IMAGE_LIMITS });
const settings = reactive({ ...empty_settings(), ...cached_media_settings(scope.value, service_mode) });
let confirmed = cached_media_settings(scope.value, service_mode) ? snapshot() : null;
const unavailable = ref("");
const add_row = ref(null);
const add_items = computed(() => [{ value: service_mode, name: LABEL, initials: props.modelService ? "T" : "OI", icon: props.modelService ? "/icons/tripo.svg" : "/icons/openai.svg", style: "codex",
  disabled: props.disabled || (props.video && Boolean(unavailable.value)), selected: props.enabled,
  title: unavailable.value ? t("需连接本机服务：{value1}", { value1: unavailable.value }) : props.enabled ? t("已添加") : LABEL,
  aria_label: props.modelService ? t("添加 Tripo") : props.video ? t("添加视频服务") : t("添加生图服务 {value1}", { value1: LABEL }) }]);
const models = computed(() => bridge.sort_model_items(settings.catalog.map(value => ({ value, label: value }))));
const { items: model_items, on_input: search_models, on_open: reset_model_search } = use_model_search(() => models.value);
const status = computed(() => props.modelService ? (cached_media_settings(scope.value, "model")?.configured ? { tone: "ready", text: t("已配置") } : { tone: "warn", text: t("未配置") }) : subscription_only.value ? { tone: "ready", text: mode_labels.value.codex }
  : !settings.model ? { tone: "warn", text: t("未选模型") } : !settings.api_key_ref ? { tone: "warn", text: t("缺少密钥") } : { tone: "ready", text: t("已配置") });
const resolution_options = computed(() => [...new Set([...VIDEO_SIZES, ...(settings.limits.allowed_sizes || [])])]);
const SAVED_MARK = "••••••••••••";
const editing = ref(false), api_key = ref(""), key_visible = ref(false), saving = ref(false), address = ref(settings.base_url);
let opened_with = null;
let opened_mode = props.mode;
const writes = create_latest_guard();

function snapshot() {
  const { base_url, model, api_key_ref, limits } = settings;
  return { base_url, model, api_key_ref, limits: { ...limits } };
}

async function refresh_settings() {
  const current_scope = scope.value;
  const ticket = writes.next();
  const original_address = address.value;
  try {
    const result = await read_media_settings(bridge, current_scope, service_mode);
    if (!result || !writes.is_current(ticket) || current_scope !== scope.value || address.value !== original_address || api_key.value) return;
    Object.assign(settings, result);
    confirmed = snapshot();
    address.value = settings.base_url;
    if (editing.value) opened_with = snapshot();
    unavailable.value = "";
  } catch (error) { if (writes.is_current(ticket) && !cached_media_settings(current_scope, service_mode)) unavailable.value = error.message; }
}
onMounted(refresh_settings);
watch(scope, current_scope => {
  editing.value = false;
  api_key.value = "";
  key_visible.value = false;
  unavailable.value = "";
  Object.assign(settings, empty_settings(), cached_media_settings(current_scope, service_mode));
  confirmed = snapshot();
  address.value = settings.base_url;
  refresh_settings();
});

/** Save the address, model and key reference as they stand; they are this computer's, shared by every room. */
async function save() {
  const current_scope = scope.value;
  const input = snapshot();
  const ticket = writes.next();
  try {
    const result = await write_media_settings(bridge, current_scope, service_mode, input);
    if (result && writes.is_current(ticket) && current_scope === scope.value) {
      Object.assign(settings, result);
      confirmed = snapshot();
    }
  } catch (error) {
    if (!writes.is_current(ticket) || current_scope !== scope.value) return;
    if (confirmed) Object.assign(settings, confirmed);
    if (address.value === input.base_url) address.value = settings.base_url;
    bridge.notify("error", error.message);
  }
}
function open_settings() {
  opened_with = snapshot();
  opened_mode = props.mode;
  address.value = settings.base_url;
  editing.value = true;
}
/** Put back what the card held when its editor opened. */
async function cancel_settings() {
  if (opened_with && JSON.stringify(opened_with) !== JSON.stringify(snapshot())) {
    Object.assign(settings, opened_with);
    await save();
  }
  if (!props.video && props.mode !== opened_mode) emit("update:mode", opened_mode);
  api_key.value = "";
  close_settings();
}
function close_settings() {
  opened_with = null;
  if (!saving.value) api_key.value = "";
  key_visible.value = false;
  editing.value = false;
}
async function finish_settings() {
  if (saving.value) return;
  if (!subscription_only.value && api_key.value.trim() && !(await save_key())) return;
  close_settings();
}
/** A key belongs to one address, so a new address asks for its key again. */
function set_address() {
  const value = address.value.trim();
  if (!value || value === settings.base_url) return;
  settings.base_url = value;
  settings.api_key_ref = "";
  save();
}
function set_model(value) {
  settings.model = String(value || "").trim();
  if (settings.model) save();
  else writes.invalidate();
}
function set_limit(field, value) {
  settings.limits = { ...settings.limits, [field]: value };
  if (settings.base_url && settings.model) save();
}
function set_numeric_limit(field, event, min, max) {
  const input = event.target;
  const value = input.valueAsNumber;
  input.value = Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : settings.limits[field];
  set_limit(field, Number(input.value));
}
function toggle_resolution(size) {
  const sizes = settings.limits.allowed_sizes || VIDEO_SIZES;
  const active = sizes.includes(size);
  if (active && sizes.length <= 1) return;
  const next = active ? sizes.filter(value => value !== size) : [...sizes, size];
  if (next.length) set_limit("allowed_sizes", next);
}
/** Store a newly entered key privately, then keep only its reference. */
async function save_key() {
  const entered = api_key.value;
  const key = entered.trim();
  if (!key || saving.value) return;
  saving.value = true;
  try {
    const { base_url } = settings;
    const scope_at_start = scope.value;
    const { api_key_ref } = await bridge.local_request("api-key", { base_url, api_key: key });
    if (scope.value !== scope_at_start || settings.base_url !== base_url || address.value.trim() !== base_url || api_key.value !== entered) return;
    settings.api_key_ref = api_key_ref;
    await save();
    if (api_key.value === entered && settings.api_key_ref === api_key_ref) api_key.value = "";
    return true;
  } catch (error) { bridge.notify("error", error.message); }
  finally {
    saving.value = false;
    if (!editing.value) api_key.value = "";
  }
}
const check = ref({ state: "" });
watch(() => [settings.base_url, settings.model, settings.api_key_ref], () => { check.value = { state: "" }; });
/** Check the saved settings by listing the key's models (no media is generated, nothing is billed). */
async function check_config() {
  check.value = { state: "loading" };
  const checking = check.value;
  try {
    await bridge.local_request(props.video ? "video-check" : "image-check", {});
    if (checking !== check.value) return;
    check.value = { state: "ok" };
    bridge.notify("info", t("检查通过：地址与密钥可用，模型列表里有 {value1}", { value1: settings.model }));
  } catch (failure) {
    if (checking !== check.value) return;
    check.value = { state: "error" };
    bridge.notify("error", failure.message);
  }
}
function add() {
  if (props.enabled) return;
  emit("update:enabled", true);
  if (status.value.tone !== "ready") open_settings();
}
const active_label = computed(() => props.modelService || props.video ? LABEL : mode_labels.value[props.mode] || mode_labels.value.api);
const card_detail = computed(() => {
  if (props.modelService) {
    const region = cached_media_settings(scope.value, "model")?.region;
    const specialist = props.specialistOptions.find(item => item.value === props.specialist);
    return [region === "cn" ? t("中国大陆") : t("国际（默认）"), specialist?.label].filter(Boolean).join(" · ");
  }
  if (subscription_only.value) return t("由房间内的 Codex 成员使用订阅代画");
  const model_text = settings.model || t("未选择");
  const cap_text = props.video
    ? t("最长 {seconds} 秒", { seconds: settings.limits.max_seconds ?? 12 })
    : t("最多 {count} 张 · 最高画质 {quality}", { count: settings.limits.max_n ?? 10, quality: settings.limits.max_quality ?? "max" });
  return `${model_text} · ${cap_text}`;
});
const remove_label = computed(() => props.modelService ? t("移出 Tripo") : props.video ? t("移出视频服务") : t("移出生图服务 {value1}", { value1: LABEL }));
function remove() {
  close_settings();
  emit("update:enabled", false);
  nextTick(() => add_row.value?.focus_first());
}
</script>

<template>
  <div class="image-service" :class="{ 'is-compact': compact }">
    <div v-if="!compact && !enabled">
      <p class="image-description">{{ modelService ? t('使用 Tripo 根据描述或参考图生成三维模型。') : video ? t('通过兼容 OpenAI /v1/videos 的接口生成视频。') : t('管理 API 生图。订阅生图由主持人安排，不受此开关限制。') }}</p>
    </div>

    <RosterAdd v-if="!disabled && !enabled" ref="add_row" :label="modelService ? t('添加 Tripo') : video ? t('添加视频服务') : t('添加生图服务')" :items="add_items" @add="add" />
    <p v-if="!enabled" class="image-empty">{{ modelService ? t('未添加。房间里的成员不能生成三维模型。') : video ? t('未添加。房间里的成员不能生成视频。') : t('未添加。此房间不能调用 API 生图。') }}</p>
    <CapabilitySlot v-else-if="!editing" :name="active_label" :status="status" :detail="card_detail"
      :icon="modelService ? '/icons/tripo.svg' : '/icons/openai.svg'" avatar-style="codex"
      :disabled="disabled" :settings-label="action_label" removable :remove-label="remove_label"
      @settings="open_settings" @remove="remove" />
    <ModelSettings v-else-if="modelService" :status="status" :disabled="disabled" @close="close_settings" @remove="remove">
      <label class="model-specialist-row">
        <span>{{ t('建模专家') }}</span>
        <select :aria-label="t('建模专家')" :disabled="disabled" :value="specialist || ''" @change="$emit('update:specialist', $event.target.value)">
          <option value="">{{ t('未指定') }}</option>
          <option v-for="item in specialistOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
        </select>
      </label>
    </ModelSettings>

    <CapabilitySlot v-else editing :name="active_label" :status="status" icon="/icons/openai.svg" avatar-style="codex"
      :disabled="disabled" :saving="saving" removable :remove-label="remove_label"
      @remove="remove" @cancel="cancel_settings" @done="finish_settings">
      <template #tools>
        <UButton v-if="!subscription_only" type="button" icon="i-lucide-zap" :label="t('测试连接')"
          :aria-label="video ? t('检查视频配置') : t('检查生图配置')" size="xs" variant="soft"
          :color="check.state === 'ok' ? 'success' : check.state === 'error' ? 'error' : 'neutral'"
          :loading="check.state === 'loading'" :disabled="!settings.api_key_ref || !settings.model || saving" @click="check_config" />
      </template>
        <div v-if="!video" class="service-field is-full">
          <span class="service-label">{{ t('生图方式') }}</span>
          <div class="expert-card-modes service-mode-tabs" role="radiogroup" :aria-label="t('生图方式')">
            <button v-for="(label, value) in mode_labels" :key="value" type="button" role="radio" :aria-checked="mode === value" @click="emit('update:mode', value)">{{ label }}</button>
          </div>
        </div>

        <p v-if="subscription_only" class="service-sub-note">
          {{ t('此房间未开启 API 生图。要开启，请选择“API 生图”或“两者都开”。') }}
        </p>

        <div v-else class="service-grid">
          <div class="service-field">
            <span class="service-label">{{ t('地址') }}</span>
            <UInput v-model="address" :aria-label="video ? t('视频接口 Base URL') : t('图片接口 Base URL')" placeholder="https://api.openai.com/v1" size="xs" class="w-full" @change="set_address" />
          </div>

          <div class="service-field">
            <span class="service-label">{{ t('密钥') }}</span>
            <!-- A text field masked by CSS keeps browsers from offering to generate or save a password. -->
            <UInput
              v-model="api_key"
              type="text"
              autocomplete="off"
              spellcheck="false"
              data-1p-ignore
              data-lpignore="true"
              :placeholder="settings.api_key_ref ? SAVED_MARK : video ? t('填写视频接口的 API Key') : t('填写图片接口的 API Key')"
              :title="settings.api_key_ref && !api_key ? t('已保存；本机不回传密钥，输入新 Key 可更换') : undefined"
              :aria-label="video ? t('视频 API Key') : t('生图 API Key')"
              size="xs"
              class="w-full"
              :loading="saving"
              :ui="{ base: key_visible ? '' : 'image-key-masked', trailing: 'pe-0.5' }"
              @keydown.enter.prevent="finish_settings"
            >
              <template #trailing>
                <UButton :icon="key_visible ? 'i-lucide-eye' : 'i-lucide-eye-off'" :disabled="!api_key" :aria-label="key_visible ? t('隐藏密钥') : t('显示密钥')" :aria-pressed="key_visible" size="xs" color="neutral" variant="link" @click="key_visible = !key_visible" />
              </template>
            </UInput>
          </div>

          <div class="service-field" :class="{ 'is-full': !video }">
            <span class="service-label">{{ t('模型') }}</span>
            <UInputMenu
              mode="autocomplete"
              ignore-filter
              :model-value="settings.model"
              :items="model_items"
              value-key="value"
              :aria-label="video ? t('视频模型 ID') : t('图片模型 ID')"
              :placeholder="video ? t('选择或填写视频模型') : t('选择或填写图片模型')"
              :ui="{ content: 'channel-select-menu model-select-menu' }"
              size="xs"
              class="w-full min-w-0"
              @input="search_models"
              @update:open="reset_model_search"
              @update:model-value="set_model"
            />
          </div>

          <template v-if="video">
            <label class="service-field">
              <span class="service-label">{{ t('最大时长（秒）') }}</span>
              <span class="service-number-box">
                <input type="number" min="1" :value="settings.limits.max_seconds" @change="set_numeric_limit('max_seconds', $event, 1, Number.MAX_SAFE_INTEGER)">
                <small>s</small>
              </span>
            </label>

            <fieldset class="service-field is-full resolution-fieldset">
              <legend class="service-label">{{ t('允许的分辨率') }}</legend>
              <div class="resolution-chips">
                <button
                  v-for="size in resolution_options"
                  :key="size"
                  type="button"
                  class="resolution-chip"
                  :aria-pressed="Boolean(settings.limits.allowed_sizes?.includes(size))"
                  :disabled="settings.limits.allowed_sizes?.length === 1 && settings.limits.allowed_sizes.includes(size)"
                  @click="toggle_resolution(size)"
                >
                  <UIcon v-if="settings.limits.allowed_sizes?.includes(size)" name="i-lucide-check" class="resolution-check" aria-hidden="true" />
                  <span>{{ size.replace('x', '×') }}</span>
                </button>
              </div>
            </fieldset>
          </template>

          <template v-else>
            <label class="service-field">
              <span class="service-label">{{ t('最大张数') }}</span>
              <span class="service-number-box">
                <input type="number" min="1" max="10" :value="settings.limits.max_n" @change="set_numeric_limit('max_n', $event, 1, 10)">
              </span>
            </label>

            <div class="service-field">
              <span class="service-label">{{ t('最高画质') }}</span>
              <div class="expert-card-modes service-quality-tabs" role="radiogroup" :aria-label="t('最高画质')">
                <button v-for="quality in QUALITIES" :key="quality" type="button" role="radio" :aria-checked="settings.limits.max_quality === quality" @click="set_limit('max_quality', quality)">{{ quality }}</button>
              </div>
            </div>
          </template>
        </div>

      <p v-if="!subscription_only" class="image-note">{{ video ? t('地址、密钥、模型和限额存于这台电脑，所有房间共用。兼容 OpenAI /v1/videos。') : t('地址、密钥和模型存在这台电脑，所有房间共用；每张图按所配账号计费。') }}</p>
    </CapabilitySlot>
  </div>
</template>

<style scoped>
.image-service {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 14px;
  border-top: 1px solid var(--ui-border-muted);
  min-width: 0;
}

.image-service.is-compact {
  padding-top: 0;
  border-top: 0;
}

.image-description {
  margin: 2px 0 0;
  color: var(--ui-text-muted);
  font-size: 13px;
}

.image-empty {
  margin: 0;
  padding: 18px 12px;
  border: 1px dashed var(--ui-border);
  border-radius: 8px;
  text-align: center;
  color: var(--ui-text-muted);
  font-size: 12px;
}

.model-specialist-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 12px;
  font-size: 12px;
}
.model-specialist-row select {
  flex: 1;
  min-width: 0;
  padding: 4px;
  background: var(--ui-bg);
  border: 1px solid var(--ui-border);
  border-radius: 5px;
}
.service-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 12px;
}

.service-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.service-field.is-full {
  grid-column: 1 / -1;
}

.service-label {
  color: var(--ui-text-muted);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.3;
}

.service-mode-tabs button,
.service-quality-tabs button {
  padding: 0 8px;
  min-height: 24px;
  white-space: nowrap;
}

.service-sub-note {
  margin: 0;
  padding: 9px 11px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--channel-accent) 8%, transparent);
  color: var(--ui-text-toned);
  font-size: 12px;
  line-height: 1.55;
}

.service-number-box {
  display: flex;
  align-items: center;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: var(--ui-bg);
}

.service-number-box:focus-within {
  border-color: var(--ui-border-accented);
}

.service-number-box input {
  width: 100%;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--ui-text);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  appearance: textfield;
}

.service-number-box input::-webkit-inner-spin-button,
.service-number-box input::-webkit-outer-spin-button {
  -webkit-appearance: none;
  margin: 0;
}

.service-number-box small {
  flex-shrink: 0;
  margin-left: 4px;
  color: var(--ui-text-dimmed);
  font-size: 11px;
}

.resolution-fieldset {
  margin: 0;
  padding: 0;
  border: 0;
}

.resolution-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}

.resolution-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  border-radius: 6px;
  background: var(--ui-bg);
  color: var(--ui-text-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  transition: border-color .12s ease, background-color .12s ease, color .12s ease;
}

.resolution-chip:not(:disabled):hover {
  border-color: var(--ui-border-accented);
  color: var(--ui-text-highlighted);
}

.resolution-chip[aria-pressed="true"] {
  border-color: color-mix(in srgb, var(--channel-accent) 50%, transparent);
  background: color-mix(in srgb, var(--channel-accent) 13%, transparent);
  color: var(--ui-text-highlighted);
}

:global(:root[data-theme="channel-light"]) .resolution-chip[aria-pressed="true"] {
  color: var(--channel-accent);
  background: color-mix(in srgb, var(--channel-accent) 9%, #ffffff);
}

.resolution-chip:disabled {
  opacity: .6;
}

.resolution-check {
  width: 12.5px;
  height: 12.5px;
  color: var(--channel-accent);
}

.image-note {
  flex: 1 1 200px;
  margin: 0;
  color: var(--ui-text-muted);
  font-size: 11px;
  line-height: 1.5;
}

.image-service :deep(.image-key-masked) {
  -webkit-text-security: disc;
}

@media (max-width: 560px) {
  .service-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .service-mode-tabs {
    flex-wrap: wrap;
  }
  .service-mode-tabs button {
    flex: 1 1 auto;
  }
}
</style>
