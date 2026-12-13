<script setup>
/**
 * The visitor page's entry page (B2 §0.6a item 3), the whole page until a code is accepted: the service's name and
 * description, who works in it, how it is billed, how to reach the owner, and the access code; or why the link cannot
 * be used. No room shell around it and no walkthrough.
 */
import { computed, ref } from "vue";
import LoadingOrb from "../loading/LoadingOrb.vue";
import { t } from "../i18n.js";
import { normal_code } from "./order-session.js";
import OrderLocale from "./OrderLocale.vue";

const props = defineProps({ session: { type: Object, required: true }, started: Boolean });
const { link, job, code_error, redeeming, remember } = props.session;
const code_input = ref("");

const members = computed(() => job.value?.members || []);
const billing = computed(() => link.mode === "time" ? t("按时间计费") : link.mode === "count" ? t("按条数计费") : "");
// Only what stops the code from going through is said under the box; nothing is said while all is well.
const note = computed(() => code_error.value || (link.online === false ? t("这台电脑现在不在线，暂时不能提交。请稍后再打开这个链接。")
  : link.unlisted ? t("这项服务已下架，只能查看已有记录")
  : link.paused ? t("房主暂停了这项服务，暂时不能提交、追问或继续，请稍后再来。") : ""));

/** The first character of a member's name, for its avatar. */
const initial = (label) => (Array.from(label.trim())[0] || "?").toUpperCase();

async function redeem() {
  const value = normal_code(code_input.value);
  if (!value) return;
  code_input.value = value;
  await props.session.redeem(value);
}
</script>

<template>
  <main class="order-gate">
    <OrderLocale :session="session" class="order-gate-locale" />
    <div v-if="link.invalid" class="order-gate-card">
      <h1>{{ t("这个链接已失效") }}</h1>
      <p>{{ t("服务可能已下架，或链接不完整。请向发给你链接的人确认。") }}</p>
    </div>
    <div v-else-if="!started" class="order-gate-card order-gate-loading"><LoadingOrb state="connecting" :size="64" :label="t('正在读取…')" /></div>
    <form v-else class="order-gate-card" @submit.prevent="redeem">
      <h1>{{ job?.title || t("服务") }}</h1>
      <p v-if="job?.intro" class="order-gate-intro">{{ job.intro }}</p>
      <ul v-if="members.length" class="order-gate-members" :aria-label="t('成员')">
        <li v-for="(member, index) in members" :key="index" class="order-gate-member">
          <UAvatar :text="initial(member.label)" :alt="member.label" size="lg" />
          <span class="order-gate-member-name">{{ member.label }}</span>
          <span v-if="member.host" class="order-gate-member-role">{{ t("主持人") }}</span>
        </li>
      </ul>
      <dl v-if="billing || job?.contact" class="order-gate-facts">
        <div v-if="billing"><dt>{{ t("计费方式") }}</dt><dd>{{ billing }}</dd></div>
        <div v-if="job?.contact"><dt>{{ t("联系方式") }}</dt><dd class="order-gate-contact">{{ job.contact }}</dd></div>
      </dl>
      <label class="order-gate-field">
        <span>{{ t("你的使用码") }}</span>
        <span class="order-gate-row">
          <UInput v-model="code_input" class="flex-1" size="lg" autocomplete="off" spellcheck="false" :maxlength="24" placeholder="XXXX-XXXX-XXXX-XXXX" :aria-label="t('输入房主发给你的使用码')" />
          <UButton type="submit" size="lg" :label="t('进入')" :loading="redeeming" :disabled="!code_input.trim() || link.online === false" />
        </span>
      </label>
      <UCheckbox :model-value="remember" :label="t('在这个浏览器记住使用码和记录')" @update:model-value="session.set_remember" />
      <p class="order-gate-note" :class="{ 'is-warning': note }" role="status">{{ note }}</p>
    </form>
  </main>
</template>

<style scoped>
.order-gate { position: relative; box-sizing: border-box; display: flex; height: var(--keyboard-viewport-height, 100dvh); overflow-y: auto; padding: 0 20px; }
.order-gate-card { box-sizing: border-box; display: flex; flex-direction: column; gap: 16px; width: 100%; max-width: 480px; margin: auto; padding: 48px 0; }
.order-gate-card h1 { margin: 0; color: var(--ui-text-highlighted); font-size: 24px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.order-gate-card p { margin: 0; }
.order-gate-locale { position: absolute; top: 12px; right: 12px; }
.order-gate-loading { align-items: center; }
.order-gate-intro { color: var(--ui-text-muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.order-gate-members { display: flex; flex-wrap: wrap; gap: 12px 16px; margin: 0; padding: 0; list-style: none; }
.order-gate-member { display: flex; flex-direction: column; align-items: center; gap: 4px; width: 64px; }
.order-gate-member-name { max-width: 100%; overflow: hidden; color: var(--ui-text); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.order-gate-member-role { color: var(--ui-text-dimmed); font-size: 11px; line-height: 1; }
.order-gate-facts { display: flex; flex-direction: column; gap: 8px; margin: 0; font-size: 13px; }
.order-gate-facts > div { display: grid; grid-template-columns: max-content 1fr; gap: 12px; }
.order-gate-facts dt { color: var(--ui-text-dimmed); }
.order-gate-facts dd { margin: 0; color: var(--ui-text); }
.order-gate-contact { white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.order-gate-field { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; color: var(--ui-text-muted); font-size: 13px; }
.order-gate-row { display: flex; gap: 8px; }
.order-gate-row :deep(input) { font-family: ui-monospace, monospace; letter-spacing: .05em; text-transform: uppercase; }
.order-gate-note { min-height: 21px; color: var(--ui-text-muted); font-size: 13px; }
.order-gate-note.is-warning { color: var(--ui-warning); font-weight: 600; }
@media (max-width: 640px) { .order-gate-card { padding: 32px 0; } .order-gate-card h1 { font-size: 21px; } }
</style>
