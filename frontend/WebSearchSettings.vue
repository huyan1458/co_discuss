<script>
export function search_key_configured(keys = {}) {
  return Object.keys(keys).some(root => {
    try { return new URL(root).hostname === "api.deepseek.com"; } catch { return false; }
  });
}
</script>
<script setup>
import { icon_url } from "./icon-url.js";
import { computed, inject, ref } from "vue";
import CapabilitySlot from "./CapabilitySlot.vue";
import CapabilitySection from "./CapabilitySection.vue";
import { t } from "./i18n.js";

const props = defineProps({ disabled: Boolean });
const { bridge, view } = inject("discussion");
const editing = ref(false), key = ref(""), key_visible = ref(false), saving = ref(false);
const configured = computed(() => search_key_configured(view.value.launch.api_keys));
const options = computed(() => [{ value: "search", name: "DeepSeek", icon: icon_url("/icons/deepseek.svg"), initials: "DS",
  selected: configured.value, disabled: props.disabled, aria_label: t("添加 DeepSeek 搜索") }]);
const status = computed(() => configured.value ? { tone: "ready", text: t("已配置") } : { tone: "warn", text: t("未配置") });
function close() {
  editing.value = false;
  key.value = "";
  key_visible.value = false;
}
async function save() {
  if (saving.value) return;
  if (!key.value.trim()) { close(); return; }
  saving.value = true;
  try {
    await bridge.save_search_api_key(key.value.trim());
    close();
    bridge.notify("info", t("联网搜索的密钥已保存"));
  } catch (error) { bridge.notify("error", error.message); }
  finally { saving.value = false; }
}
</script>

<template>
  <CapabilitySection class="search-service" :description="t('用 DeepSeek 搜索网页，必要时辅助抓取。')"
    :label="t('添加 DeepSeek 搜索')" :items="options" @add="!configured && (editing = true)">
    <CapabilitySlot v-if="!configured && !editing" empty>{{ t('未添加。请配置 DeepSeek 密钥。') }}</CapabilitySlot>
    <CapabilitySlot v-else name="DeepSeek" :icon="icon_url('/icons/deepseek.svg')" initials="DS" :status="status" :detail="t('本机共用')"
      :editing="editing" :disabled="disabled" :saving="saving" :settings-label="t('设置联网搜索')"
      :removable="configured" remove-disabled :remove-label="t('共享 API Key 请在管理面板移除')"
      @settings="editing = true" @cancel="close" @done="save">
      <label class="grid gap-1">DeepSeek API Key
        <UInput v-model="key" type="text" autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true"
          :placeholder="configured ? '••••••••••••' : t('填写 DeepSeek API Key')" :aria-label="t('联网搜索 API Key')"
          :ui="{ base: key_visible ? '' : 'search-key-masked' }" size="xs" @keydown.enter.prevent="save">
          <template #trailing><UButton :icon="key_visible ? 'i-lucide-eye-off' : 'i-lucide-eye'" :disabled="!key" :aria-label="key_visible ? t('隐藏密钥') : t('显示密钥')" :aria-pressed="key_visible" size="xs" color="neutral" variant="link" @click="key_visible = !key_visible" /></template>
        </UInput>
      </label>
      <p>{{ t('密钥存在这台电脑，所有房间共用。DeepSeek 成员优先使用自己的 Key。') }}</p>
      <p v-if="configured">{{ t('共享 API Key 请在管理面板移除') }}</p>
    </CapabilitySlot>
  </CapabilitySection>
</template>

<style scoped>
.search-service p { margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.search-service :deep(.search-key-masked) { -webkit-text-security: disc; }
</style>
