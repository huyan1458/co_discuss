<script setup>
import { icon_url } from "./icon-url.js";
/**
 * Juice design service of this computer: the key used by the built-in "Senior Designer" preset. Not a room switch —
 * the key belongs to the computer and is handed only to Senior Designer members' room tasks.
 * Prop: `disabled` makes the card read-only.
 * Reads and writes `design-settings` ({ configured, public_key }; the key is sealed with RSA-OAEP like Tripo) and checks
 * with `design-check` ({ ok, error? }), which reads the account and bills nothing.
 */
import { computed, inject, onMounted, ref, watch } from "vue";
import { cached_media_settings, read_media_settings, write_media_settings } from "./ImageService.vue";
import CapabilitySlot from "./CapabilitySlot.vue";
import CapabilitySection from "./CapabilitySection.vue";
import { t } from "./i18n.js";

const props = defineProps({ disabled: Boolean });
const emit = defineEmits(["configured"]);
const { bridge, view } = inject("discussion");
const scope = computed(() => view.value.file_cache_scope || "");
const settings = computed(() => cached_media_settings(scope.value, "design"));
const open = ref(false), entered = ref(""), saving = ref(false), check = ref("");
const configured = computed(() => Boolean(settings.value?.configured));
const status = computed(() => configured.value ? { tone: "ready", text: t("已配置") } : { tone: "warn", text: t("未配置") });
const options = computed(() => [{ value: "design", name: "Juice", icon: icon_url("/icons/juice.svg"), initials: "J", style: "codex",
  selected: configured.value, disabled: props.disabled, aria_label: t("添加 Juice") }]);
watch(() => Boolean(settings.value?.configured), configured => emit("configured", configured), { immediate: true });

async function refresh() {
  try { await read_media_settings(bridge, scope.value, "design"); }
  catch (error) { if (open.value) bridge.notify("error", error.message); }
}
onMounted(refresh);
watch(scope, () => { open.value = false; check.value = ""; refresh(); });
watch(open, visible => { entered.value = ""; if (visible) refresh(); });

/** Seal the entered key with this computer's public key, or clear the saved one. */
async function save(clear = false) {
  if (saving.value) return;
  if (clear && !window.confirm(t('清除会影响这台电脑上的所有房间。每次生成按 Juice 账号计费。'))) return;
  if (!clear && !entered.value.trim()) { open.value = false; return; }
  if (!clear && !settings.value?.public_key) return;
  const current = scope.value;
  const input = {};
  saving.value = true;
  try {
    if (clear) input.clear = true;
    else {
      const algorithm = { name: "RSA-OAEP", hash: "SHA-256" };
      const public_key = await crypto.subtle.importKey("jwk", settings.value.public_key, algorithm, false, ["encrypt"]);
      const bytes = await crypto.subtle.encrypt(algorithm, public_key, new TextEncoder().encode(entered.value.trim()));
      input.sealed_key = btoa(String.fromCharCode(...new Uint8Array(bytes)));
    }
    if (scope.value !== current) return;
    await write_media_settings(bridge, current, "design", input);
    check.value = "";
    if (scope.value === current) open.value = false;
  } catch (error) { bridge.notify("error", error.message); }
  finally { saving.value = false; }
}

/** Check the saved key against the Juice account endpoint; nothing is generated or billed. */
async function check_key() {
  check.value = "loading";
  try {
    const result = await bridge.local_request("design-check", {});
    if (!result?.ok) throw new Error(result?.error || t("Juice 检查未通过"));
    check.value = "ok";
    bridge.notify("info", t("检查通过：Juice 密钥可用"));
  } catch (error) {
    check.value = "error";
    bridge.notify("error", error.message);
  }
}
</script>

<template>
  <CapabilitySection :description="t('用 Juice 为网站、文档和幻灯片定风格。')" :label="t('添加 Juice')" :items="options" @add="!configured && (open = true)">
    <CapabilitySlot v-if="!configured && !open" empty>{{ t('未添加。请配置 Juice 密钥。') }}</CapabilitySlot>
    <CapabilitySlot v-else name="Juice" :icon="icon_url('/icons/juice.svg')" initials="J" avatar-style="codex" :detail="t('本机共用')"
      :status="status" :editing="open" :disabled="disabled" :saving="saving" :removable="Boolean(settings?.configured)"
      :settings-label="t('设置品味模型')" :remove-label="t('清除密钥')"
      @settings="open = true" @cancel="open = false" @done="save()" @remove="save(true)">
      <template #tools>
        <UButton icon="i-lucide-zap" :label="t('检查')" :title="t('读取 Juice 账号，不生成设计、不计费')" size="xs" variant="soft"
          :color="check === 'ok' ? 'success' : check === 'error' ? 'error' : 'neutral'" :loading="check === 'loading'"
          :disabled="!settings?.configured || saving" @click="check_key" />
      </template>
      <label class="grid gap-1">Juice API Key
        <UInput v-model="entered" type="password" autocomplete="new-password" aria-label="Juice API Key" @keydown.enter.prevent="save()" />
      </label>
      <p class="design-note">{{ t('密钥保存在本机，只交给“高级设计师”成员的房间任务。') }}</p>
    </CapabilitySlot>
  </CapabilitySection>
</template>

<style scoped>
.design-note { margin: 0; color: var(--ui-text-muted); font-size: 12px; }
</style>
