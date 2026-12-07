<script setup>
/**
 * Juice design service of this computer: the key used by the built-in "Senior Designer" preset. Not a room switch —
 * the key belongs to the computer and is handed only to Senior Designer members' room tasks.
 * Props: `compact` (room settings row without the title block), `disabled` (read-only viewers).
 * Reads and writes `design-settings` ({ configured, public_key }; the key is sealed with RSA-OAEP like Tripo) and checks
 * with `design-check` ({ ok, error? }), which reads the account and bills nothing.
 */
import { computed, inject, onMounted, ref, watch } from "vue";
import { cached_media_settings, read_media_settings, write_media_settings } from "./ImageService.vue";
import { t } from "./i18n.js";

defineProps({ compact: Boolean, disabled: Boolean });
const { bridge, view } = inject("discussion");
const scope = computed(() => view.value.file_cache_scope || "");
const settings = computed(() => cached_media_settings(scope.value, "design"));
const open = ref(false), entered = ref(""), saving = ref(false), check = ref("");
const status = computed(() => settings.value?.configured ? { tone: "ready", text: t("已配置") } : { tone: "warn", text: t("未配置") });

async function refresh() {
  try { await read_media_settings(bridge, scope.value, "design"); }
  catch (error) { if (open.value) bridge.notify("error", error.message); }
}
onMounted(refresh);
watch(scope, () => { open.value = false; check.value = ""; refresh(); });
watch(open, visible => { entered.value = ""; if (visible) refresh(); });

/** Seal the entered key with this computer's public key, or clear the saved one. */
async function save(clear = false) {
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
  <div class="design-service" :class="{ 'is-compact': compact }">
    <div v-if="!compact">
      <p class="design-title">{{ t('网页设计') }}<UBadge size="xs" variant="soft" class="design-badge">Juice</UBadge><small>{{ t('可选') }}</small></p>
      <p class="design-description">{{ t('“高级设计师”成员用 Juice 为网站、文档和幻灯片定风格。不需要在房间里开启。') }}</p>
    </div>
    <div class="design-row">
      <UAvatar text="J" alt="Juice" size="2xs" class="channel-avatar codex" />
      <span class="design-summary">Juice</span>
      <span class="service-status-pill" :class="`is-${status.tone}`"><i aria-hidden="true" />{{ status.text }}</span>
      <span class="design-tools">
        <UButton icon="i-lucide-zap" :label="t('检查')" :title="t('读取 Juice 账号，不生成设计、不计费')" size="xs" variant="soft"
          :color="check === 'ok' ? 'success' : check === 'error' ? 'error' : 'neutral'" :loading="check === 'loading'"
          :disabled="!settings?.configured || saving" @click="check_key" />
        <UButton icon="i-lucide-settings-2" :label="t('设置')" :aria-label="t('设置 Juice')" size="xs" color="neutral" variant="ghost" :disabled="disabled" @click="open = true" />
      </span>
    </div>
    <UModal v-model:open="open" :title="t('设置 Juice')" :description="t('密钥保存在本机，只交给“高级设计师”成员的房间任务。')" :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal', body: 'dialog-body' }">
      <template #body>
        <form class="grid gap-4" @submit.prevent="save()">
          <label class="grid gap-1">Juice API Key · {{ settings?.configured ? t('已配置') : t('未配置') }}
            <UInput v-model="entered" type="password" autocomplete="new-password" aria-label="Juice API Key" />
          </label>
          <p class="design-note">{{ t('清除会影响这台电脑上的所有房间。每次生成按 Juice 账号计费。') }}</p>
          <div class="flex items-center justify-between gap-2">
            <UButton type="button" variant="ghost" color="error" :disabled="saving || !settings?.configured" @click="save(true)">{{ t('清除密钥') }}</UButton>
            <UButton type="submit" :disabled="saving || !settings?.public_key || !entered.trim()">{{ t('保存') }}</UButton>
          </div>
        </form>
      </template>
    </UModal>
  </div>
</template>

<style scoped>
.design-service { display: flex; flex-direction: column; gap: 10px; padding-top: 14px; border-top: 1px solid var(--ui-border-muted); min-width: 0; }
.design-service.is-compact { padding-top: 0; border-top: 0; }
.design-title { display: flex; align-items: center; gap: 6px; margin: 0; color: var(--ui-text-highlighted); font-size: 13px; font-weight: 500; }
.design-title small { color: var(--ui-text-dimmed); font-size: 11px; font-weight: 400; }
.design-badge { color: var(--channel-accent); }
.design-description { margin: 2px 0 0; color: var(--ui-text-muted); font-size: 13px; }
.design-row { display: flex; align-items: center; gap: 8px; min-width: 0; min-height: 28px; }
.design-summary { color: var(--ui-text-highlighted); font-size: 12.5px; font-weight: 600; }
.design-tools { display: inline-flex; align-items: center; gap: 4px; margin-left: auto; }
.design-note { margin: 0; color: var(--ui-text-muted); font-size: 12px; }
.service-status-pill { display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 7px; border-radius: 999px; background: color-mix(in srgb, var(--ui-text) 7%, transparent); color: var(--ui-text-toned); font-size: 11px; font-weight: 500; white-space: nowrap; }
.service-status-pill > i { width: 5.5px; height: 5.5px; border-radius: 50%; background: var(--ui-text-dimmed); }
.service-status-pill.is-ready > i { background: var(--ui-success, #3fb27f); }
.service-status-pill.is-warn > i { background: var(--ui-warning, #e0a33a); }
</style>
