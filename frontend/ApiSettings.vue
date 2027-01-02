<script setup>
import { use_model_search } from "./ModelEffortPicker.vue";
/** An entered key stays only in this component's memory; the local private store returns just an opaque reference. */
import { computed, inject, ref, watch } from "vue";
import { t } from "./i18n.js";
import SecretKeyInput from "./SecretKeyInput.vue";
import EffortSlider from "./EffortSlider.vue";

// `effort`: also offer the thinking strength, as an expert card's back does; key setup alone leaves it out.
const props = defineProps({ name: { type: String, required: true }, effort: Boolean });
const { view, bridge } = inject("discussion");
const stored = computed(() => view.value.launch.profiles[props.name] || {});
const provider = computed(() => view.value.launch.api_providers?.[bridge.platform_of(props.name)]);
const key_root = (url) => { try { return new URL(url).href.replace(/\/+$/, ""); } catch { return ""; } };
// A platform card not yet added has no API profile of its own: show the official address and the key saved for it,
// and fill the profile in only when something is changed here.
const profile = computed(() => {
  const saved = stored.value;
  if (saved.adapter === "api" || !provider.value) return saved;
  const base_url = saved.base_url || provider.value.base_url;
  return { ...saved, adapter: "api", base_url, api_protocol: saved.api_protocol || provider.value.api_protocol,
    model: saved.model || provider.value.models?.[0] || "", api_key_ref: saved.api_key_ref || view.value.launch.api_keys?.[key_root(base_url)] || "" };
});
const ensure = () => { if (stored.value.adapter !== "api") bridge.default_launch_entry(props.name); };
const models = computed(() => bridge.launch_model_state(props.name, view.value.launch, profile.value));
const { items: model_items, on_input: search_models, on_open: reset_model_search } = use_model_search(() => models.value.items);
const protocols = [{ value: "responses", label: "OpenAI Responses" }, { value: "chat", label: "OpenAI Chat Completions" },
  { value: "anthropic", label: "Anthropic Messages" }, { value: "gemini", label: "Gemini generateContent" }];
const write = (field, value) => { ensure(); bridge.write_launch(props.name, field, value); };
const save_key = async (key) => { ensure(); await bridge.save_launch_api_key(props.name, key); };
const load_models = () => { ensure(); bridge.load_launch_models(props.name, true); };
const api_check = ref({ state: "" });
// A previous check result no longer applies once any checked field or target changes.
watch([() => props.name, () => profile.value.base_url, () => profile.value.api_protocol, () => profile.value.model, () => profile.value.api_key_ref], () => { api_check.value = { state: "" }; });
/** Send one tiny request through the local service with the current address, key, protocol and model. */
async function check_api() {
  ensure();
  api_check.value = { state: "loading" };
  try { await bridge.check_launch_api(props.name); api_check.value = { state: "ok" }; bridge.notify("info", t("检查通过：模型已响应")); }
  catch (failure) { api_check.value = { state: "error" }; bridge.notify("error", failure.message); }
}
const EFFORT_LABELS = { low: "Low", medium: "Medium", high: "High" };
const effort_items = computed(() => props.effort && models.value.efforts?.length
  ? [{ label: t("默认强度"), value: "" }, ...models.value.efforts.map((level) => ({ label: EFFORT_LABELS[level] || level, value: level }))] : null);
// A key the computer owner provided to this hosted account is used as is; the account neither sees nor replaces it here.
const provided = computed(() => view.value.launch.projects_restricted && (view.value.launch.managed_api_keys || []).includes(profile.value.api_key_ref));
// The owner may read back a key they entered, on this computer's own page; elsewhere the eye only shows what was typed.
const can_reveal = computed(() => Boolean(view.value.admin?.local) && !view.value.launch.projects_restricted && Boolean(profile.value.api_key_ref));
const reveal_key = async () => (await bridge.local_request("api-key-reveal", { base_url: profile.value.base_url, api_key_ref: profile.value.api_key_ref }))?.api_key || "";
</script>

<template>
  <!-- Label-beside-field rows keep the API back within the same card height as every other face. -->
  <div class="api-settings">
    <label class="api-field" title="Base URL"><span>{{ t("地址") }}</span><UInput :model-value="profile.base_url || ''" :aria-label="`${name} Base URL`" placeholder="Base URL" class="w-full" size="xs" @update:model-value="write('base_url', $event)" /></label>
    <div class="api-field" :title="t('OpenRouter 等兼容服务可选 Chat Completions，并填写该服务的完整模型 ID。')"><span>{{ t("协议") }}</span><USelect :model-value="profile.api_protocol || ''" :items="protocols" :aria-label="t('{name} API 请求协议', { name })" class="w-full" size="xs" @update:model-value="write('api_protocol', $event)" /></div>
    <div v-if="provided" class="api-field"><span>{{ t("密钥") }}</span>
      <div class="api-inline"><span class="api-provided w-full min-w-0"><UIcon name="i-lucide-shield-check" />{{ t("管理员已提供") }}</span>
        <UButton icon="i-lucide-zap" :aria-label="t('检查 {value1} 的 API 配置', { value1: name })" :title="t('检查配置：发送一次极短请求，核对地址、密钥、协议与模型')" size="xs" :color="api_check.state === 'ok' ? 'success' : api_check.state === 'error' ? 'error' : 'neutral'" variant="ghost" :loading="api_check.state === 'loading'" :disabled="!profile.api_key_ref || !profile.model || !view.launch.available" @click="check_api" /></div>
    </div>
    <div v-else class="api-field"><span>{{ t("密钥") }}</span>
      <!-- A key entered for one address does not belong to another. -->
      <div class="api-inline"><SecretKeyInput :key="`${name}|${profile.base_url || ''}`" :save="save_key" :saved="Boolean(profile.api_key_ref)" :reveal="can_reveal ? reveal_key : null" :disabled="!view.launch.available" :label="`${name} API Key`" class="min-w-0" @error="(failure) => bridge.notify('error', failure.message)" />
        <UButton icon="i-lucide-zap" :aria-label="t('检查 {value1} 的 API 配置', { value1: name })" :title="t('检查配置：发送一次极短请求，核对地址、密钥、协议与模型')" size="xs" :color="api_check.state === 'ok' ? 'success' : api_check.state === 'error' ? 'error' : 'neutral'" variant="ghost" :loading="api_check.state === 'loading'" :disabled="!profile.api_key_ref || !profile.model || !view.launch.available" @click="check_api" /></div>
    </div>
    <div class="api-field"><span>{{ t("模型") }}</span>
      <div class="api-inline"><UInputMenu mode="autocomplete" ignore-filter :model-value="profile.model || ''" :items="model_items" value-key="value" @input="search_models" @update:open="reset_model_search" :aria-label="t('{name} API 模型 ID', { name })" :placeholder="t('推荐模型或完整 ID')" class="w-full min-w-0" size="xs" @update:model-value="write('model', $event)" />
        <UButton icon="i-lucide-refresh-cw" :aria-label="t('读取 {name} 的模型列表', { name })" :title="t('读取模型列表')" size="xs" color="neutral" variant="ghost" :loading="models.loading" :disabled="!profile.api_key_ref" @click="load_models" /></div>
    </div>
    <!-- A label-beside row like the fields above, without the slider's own caption line, so the back fits without scrolling. -->
    <div v-if="effort_items" class="api-field" :title="effort_items.find((item) => item.value === (profile.effort || ''))?.label"><span>{{ t("强度") }}</span>
      <EffortSlider :items="effort_items" :model-value="profile.effort || ''" :label="t('{value1} 的思考强度', { value1: name })" @update:model-value="write('effort', $event)" />
    </div>
    <p v-if="models.error" role="alert">{{ models.error }}</p>
  </div>
</template>

<style scoped>
.api-settings { display: grid; gap: 7px; min-width: 0; }
.api-field { display: grid; grid-template-columns: 26px minmax(0, 1fr); align-items: center; gap: 8px; color: var(--ui-text-dimmed); font-size: 11px; }
.api-field:lang(en) { grid-template-columns: 5em minmax(0, 1fr); }
.api-inline { display: flex; gap: 4px; min-width: 0; }
.api-inline > button { flex-shrink: 0; }
.api-hint { color: var(--ui-text-muted); font-size: 10px; align-self: center; }
.api-provided { display: inline-flex; align-items: center; gap: 5px; min-height: 24px; color: var(--ui-text-muted); }
.api-provided > [class*="icon"] { width: 13px; height: 13px; color: var(--ui-success, #3ec486); }
.api-settings p { margin: 0; color: var(--ui-text-muted); font-size: 10px; line-height: 1.5; overflow-wrap: anywhere; }
</style>
