<script setup>
/**
 * Opens setup from an unconfigured platform chip. Dedicated API cards take a key in a modal;
 * local CLI platforms cannot be configured in the browser and surface a toast notice instead.
 */
import { computed, inject, watch } from "vue";
import ApiSettings from "./ApiSettings.vue";
import { t } from "./i18n.js";

/** The platform being set up; empty while closed. */
const platform = defineModel({ type: String, default: "" });
const { view, bridge } = inject("discussion");
const has_api = computed(() => Boolean(platform.value) && Boolean(bridge.launch_clients[platform.value]?.some((item) => item.value === "api")));
let draft = {};
watch(platform, (name) => {
  if (!name) return;
  if (bridge.platform_disabled?.(name)) {
    bridge.notify("info", t("{value1} 已停用，可在「设置 → AI 软件」中重新启用。", { value1: bridge.default_name(name) }));
    platform.value = "";
    return;
  }
  if (!has_api.value) {
    bridge.notify("info", t("在这台电脑安装 {value1} 后运行 codiscuss setup。", { value1: bridge.default_name(name) }));
    platform.value = "";
    return;
  }
  // A copy: choosing the API below changes the profile in place.
  draft = JSON.parse(JSON.stringify(view.value.launch.profiles[name] || {}));
  bridge.write_launch(name, "adapter", "api");
}, { immediate: true });
function finish() {
  if (!platform.value) return;
  if (has_api.value && !bridge.platform_configured(platform.value)) bridge.restore_launch_profile(platform.value, draft);
  platform.value = "";
}
</script>

<template>
  <UModal :open="has_api" :title="t('配置 {value1}', { value1: platform ? bridge.default_name(platform) : '' })" :description="t('填写 API Key 后即可添加。')"
    :content="{ onInteractOutside: (event) => event.preventDefault() }" :ui="{ content: 'glass-panel studio-modal', body: 'dialog-body' }" @update:open="$event || finish()">
    <template #body>
      <ApiSettings v-if="has_api" :name="platform" />
    </template>
    <template #footer><UButton :label="t('完成')" class="ml-auto" @click="finish" /></template>
  </UModal>
</template>
