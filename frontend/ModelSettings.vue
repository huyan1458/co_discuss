<script setup>
import { icon_url } from "./icon-url.js";
import { computed, inject, onMounted, ref } from "vue";
import { cached_media_settings, read_media_settings, write_media_settings } from "./ImageService.vue";
import CapabilitySlot from "./CapabilitySlot.vue";
import { t } from "./i18n.js";

defineProps({ status: Object, disabled: Boolean });
const emit = defineEmits(["close", "remove"]);
const { bridge, view } = inject("discussion");
const scope = computed(() => view.value.file_cache_scope);
const settings = computed(() => cached_media_settings(scope.value, "model"));
const region = ref(settings.value?.region || "global");
const entered = ref("");
const saving = ref(false);
onMounted(async () => {
  const current = scope.value;
  const original = region.value;
  try {
    const latest = await read_media_settings(bridge, current, "model");
    if (current === scope.value && region.value === original) region.value = latest?.region || "global";
  } catch (error) { bridge.notify("error", error.message); }
});
async function save(clear = false) {
  if (saving.value || !settings.value) return;
  if (clear && !window.confirm(t('密钥保存在本机，添加 Tripo 的房间可以使用。'))) return;
  const current = scope.value;
  const input = { region: region.value };
  saving.value = true;
  try {
    if (clear) input.clear = true;
    else if (entered.value.trim()) {
      const algorithm = { name: "RSA-OAEP", hash: "SHA-256" };
      const publicKey = await crypto.subtle.importKey("jwk", settings.value.public_key, algorithm, false, ["encrypt"]);
      const bytes = await crypto.subtle.encrypt(algorithm, publicKey, new TextEncoder().encode(entered.value.trim()));
      input.sealed_key = btoa(String.fromCharCode(...new Uint8Array(bytes)));
    }
    if (scope.value !== current) return;
    await write_media_settings(bridge, current, "model", input);
    if (scope.value === current) emit("close");
  } catch (error) { bridge.notify("error", error.message); }
  finally { saving.value = false; }
}
</script>

<template>
  <CapabilitySlot editing name="Tripo" :icon="icon_url('/icons/tripo.svg')" avatar-style="codex" :status="status" :disabled="disabled"
    :saving="saving" removable :remove-label="t('移出 Tripo')" @remove="$emit('remove')" @cancel="$emit('close')" @done="save()">
    <template #tools>
      <UButton type="button" variant="ghost" color="error" size="xs" :disabled="disabled || saving || !settings?.configured" @click="save(true)">{{ t('清除密钥') }}</UButton>
    </template>
    <label class="grid gap-1">Tripo API Key
      <UInput v-model="entered" type="password" autocomplete="new-password" aria-label="Tripo API Key" @keydown.enter.prevent="save()" />
    </label>
    <label class="grid gap-1">{{ t('地区') }}
      <USelect v-model="region" :aria-label="t('地区')" :items="[{ value: 'global', label: t('国际（默认）') }, { value: 'cn', label: t('中国大陆') }]" />
    </label>
    <slot />
    <p class="text-xs text-muted">{{ t('密钥保存在本机，添加 Tripo 的房间可以使用。') }}</p>
  </CapabilitySlot>
</template>
