<script setup>
/**
 * The order page before a code is entered, in the room's middle column: the service's title and introduction and the
 * access code the owner gave; or why the link cannot be used.
 */
import { ref } from "vue";
import LoadingOrb from "../loading/LoadingOrb.vue";
import { t } from "../i18n.js";
import { normal_code } from "./order-session.js";

const props = defineProps({ session: { type: Object, required: true }, started: Boolean });
const { link, job, code_error, redeeming, remember } = props.session;
const code_input = ref("");

async function redeem() {
  const value = normal_code(code_input.value);
  if (!value) return;
  code_input.value = value;
  await props.session.redeem(value);
}
</script>

<template>
  <div class="order-gate">
    <div v-if="link.invalid" class="order-gate-card">
      <h1>{{ t("这个链接已失效") }}</h1>
      <p>{{ t("服务可能已下架，或链接不完整。请向发给你链接的人确认。") }}</p>
    </div>
    <div v-else-if="!started" class="order-gate-card order-gate-loading"><LoadingOrb state="connecting" :size="64" :label="t('正在读取…')" /></div>
    <form v-else class="order-gate-card" @submit.prevent="redeem">
      <h1>{{ job?.title || "CoDiscuss" }}</h1>
      <p v-if="job?.intro" class="order-gate-intro">{{ job.intro }}</p>
      <label class="order-gate-field">
        <span>{{ t("使用码") }}</span>
        <span class="order-gate-row">
          <UInput v-model="code_input" class="flex-1" size="lg" autocomplete="off" spellcheck="false" :maxlength="24" placeholder="XXXX-XXXX-XXXX-XXXX" :aria-label="t('输入房主发给你的使用码')" />
          <UButton type="submit" size="lg" :label="t('确定')" :loading="redeeming" :disabled="!code_input.trim() || link.online === false" />
        </span>
      </label>
      <UCheckbox :model-value="remember" :label="t('在这个浏览器记住使用码和记录')" @update:model-value="session.set_remember" />
      <p class="order-gate-note" :class="{ 'is-warning': code_error || link.online === false || link.paused || link.unlisted }" role="status">
        {{ code_error || (link.online === false ? t("这台电脑现在不在线，暂时不能提交。请稍后再打开这个链接。")
          : link.unlisted ? t("这项服务已下架，只能查看已有记录")
          : link.paused ? t("房主暂停了这项服务，暂时不能提交、追问或继续，请稍后再来。") : t("输入房主发给你的使用码")) }}
      </p>
    </form>
  </div>
</template>

<style scoped>
.order-gate { display: flex; flex: 1; justify-content: center; min-height: 0; overflow-y: auto; padding: 0 16px; }
.order-gate-card { box-sizing: border-box; display: flex; flex-direction: column; gap: 14px; width: 100%; max-width: 520px; padding: 72px 0 48px; }
.order-gate-card h1 { margin: 0; color: var(--ui-text-highlighted); font-size: 20px; font-weight: 600; line-height: 1.4; }
.order-gate-card p { margin: 0; }
.order-gate-loading { align-items: center; }
.order-gate-intro { color: var(--ui-text-muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.order-gate-field { display: flex; flex-direction: column; gap: 6px; color: var(--ui-text-muted); font-size: 13px; }
.order-gate-row { display: flex; gap: 8px; }
.order-gate-row :deep(input) { font-family: ui-monospace, monospace; letter-spacing: .05em; text-transform: uppercase; }
.order-gate-note { min-height: 21px; color: var(--ui-text-muted); font-size: 13px; }
.order-gate-note.is-warning { color: var(--ui-warning); font-weight: 600; }
@media (max-width: 640px) { .order-gate-card { padding-top: 32px; } }
</style>
