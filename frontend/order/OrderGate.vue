<script setup>
/**
 * The visitor page's entry page (B2 §0.6a item 3), the whole page until a code is accepted: the service's name and
 * description, who works in it, how it is billed, how to reach the owner, and the access code; or why the link cannot
 * be used. No room shell around it and no walkthrough.
 */
import { computed, ref } from "vue";
import { t } from "../i18n.js";
import { normal_code } from "./order-session.js";
import OrderLocale from "./OrderLocale.vue";

const props = defineProps({ session: { type: Object, required: true }, started: Boolean });
const { link, job, code_error, redeeming, remember } = props.session;
// A code from the link waits here; nothing is sent until "开始".
const code_input = ref(props.session.prefill || "");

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
      <div class="order-gate-head">
        <h1>{{ t("这个链接已失效") }}</h1>
        <p class="order-gate-intro">{{ t("服务可能已下架，或链接不完整。请向发给你链接的人确认。") }}</p>
      </div>
    </div>
    <!-- While the service is first read the panel is already laid out as it will be: the service kept in this browser,
         else placeholders sized like a short service, so the title, the box and the button never move when it arrives. -->
    <form v-else class="order-gate-card" :aria-busy="!started" @submit.prevent="redeem">
      <div v-if="!started && !job" class="order-gate-head" :aria-label="t('正在读取…')">
        <USkeleton class="order-gate-skeleton-title" />
        <USkeleton class="order-gate-skeleton-line" />
        <USkeleton class="order-gate-skeleton-billing" />
      </div>
      <div v-else class="order-gate-head">
        <h1>{{ job?.title || t("服务") }}</h1>
        <p v-if="job?.intro" class="order-gate-intro">{{ job.intro }}</p>
        <ul v-if="members.length" class="order-gate-members" :aria-label="t('成员')">
          <li v-for="(member, index) in members" :key="index" class="order-gate-member">
            <UAvatar :text="initial(member.label)" :alt="member.label" size="md" />
            <span class="order-gate-member-text"><span class="order-gate-member-name">{{ member.label }}</span><span v-if="member.host" class="order-gate-member-role">{{ t("主持人") }}</span></span>
          </li>
        </ul>
        <p v-if="billing" class="order-gate-billing"><UIcon name="i-lucide-receipt-text" />{{ billing }}</p>
        <USkeleton v-else-if="!started" class="order-gate-skeleton-billing" />
      </div>
      <div class="order-gate-action">
        <label class="order-gate-field">
          <span>{{ t("你的使用码") }}</span>
          <span class="order-gate-row">
            <UInput v-model="code_input" class="flex-1" size="lg" autocomplete="off" spellcheck="false" :maxlength="24" placeholder="XXXX-XXXX-XXXX-XXXX" :aria-label="t('输入房主发给你的使用码')" />
            <UButton type="submit" size="lg" :label="t('开始')" :loading="redeeming" :disabled="!started || !code_input.trim() || link.online === false" class="order-gate-start" />
          </span>
        </label>
        <UCheckbox :model-value="remember" :label="t('在这个浏览器记住使用码和记录')" @update:model-value="session.set_remember" />
        <!-- Said only when something stops the code; it comes below the box, so the box and the button stay put. -->
        <p v-if="started && note" class="order-gate-note" role="status">{{ note }}</p>
      </div>
      <div v-if="job?.contact" class="order-gate-contact-block">
        <span>{{ t("联系方式") }}</span>
        <p class="order-gate-contact">{{ job.contact }}</p>
      </div>
    </form>
  </main>
</template>

<style scoped>
.order-gate { position: relative; box-sizing: border-box; display: flex; height: var(--keyboard-viewport-height, 100dvh); overflow-y: auto; padding: 56px 20px 32px;
  background: radial-gradient(ellipse 70% 50% at 50% 0%, color-mix(in srgb, var(--channel-accent, #7c83ff) 9%, transparent), transparent 70%); }
/* One panel holds the service, then the code as a single group, then how to reach the owner; loading and a broken link
   use the same panel, so nothing moves when the service is read. */
.order-gate-card { box-sizing: border-box; display: flex; flex-direction: column; width: 100%; max-width: 520px; margin: auto;
  border: 1px solid color-mix(in srgb, var(--ui-border) 80%, transparent); border-radius: 14px; background: var(--ui-bg-elevated); margin-block: max(0px, 8vh) auto;
  box-shadow: 0 18px 48px #0000002e; overflow: hidden; }
.order-gate-card p { margin: 0; }
.order-gate-locale { position: absolute; top: 12px; right: 12px; }
/* Each placeholder is one line of what replaces it: the title, the description and the billing line. */
.order-gate-skeleton-title { width: 46%; height: calc(26px * 1.3); border-radius: 6px; }
.order-gate-skeleton-line { width: 72%; height: calc(15px * 1.65); border-radius: 6px; }
.order-gate-skeleton-billing { width: 96px; height: 18px; border-radius: 6px; }
.order-gate-head { display: flex; flex-direction: column; gap: 12px; padding: 28px 28px 22px; }
.order-gate-head h1 { margin: 0; color: var(--ui-text-highlighted); font-size: 26px; font-weight: 650; line-height: 1.3; overflow-wrap: anywhere; }
.order-gate-intro { color: var(--ui-text); font-size: 15px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 40vh; overflow-y: auto; }
.order-gate-members { display: flex; flex-wrap: wrap; gap: 8px; margin: 4px 0 0; padding: 0; list-style: none; }
.order-gate-member { display: flex; align-items: center; gap: 8px; max-width: 100%; padding: 4px 12px 4px 4px; border-radius: 999px; background: color-mix(in srgb, var(--ui-bg-accented) 55%, transparent); }
.order-gate-member-text { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.order-gate-member-name { min-width: 0; overflow: hidden; color: var(--ui-text); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.order-gate-member-role { flex-shrink: 0; color: var(--ui-text-dimmed); font-size: 11px; }
.order-gate-billing { display: inline-flex; align-items: center; gap: 6px; height: 18px; color: var(--ui-text-dimmed); font-size: 12px; }
.order-gate-billing [class*="icon"] { width: 14px; height: 14px; }
.order-gate-action { display: flex; flex-direction: column; gap: 12px; padding: 20px 28px; border-top: 1px solid color-mix(in srgb, var(--ui-border) 60%, transparent);
  background: color-mix(in srgb, var(--ui-bg) 45%, var(--ui-bg-elevated)); }
.order-gate-field { display: flex; flex-direction: column; gap: 8px; color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; }
.order-gate-row { display: flex; gap: 8px; }
.order-gate-row :deep(input) { font-family: ui-monospace, monospace; letter-spacing: .05em; text-transform: uppercase; }
.order-gate-start { min-width: 88px; justify-content: center; }
.order-gate-note { color: var(--ui-warning); font-size: 13px; font-weight: 600; line-height: 20px; overflow-wrap: anywhere; }
.order-gate-contact-block { display: grid; gap: 4px; padding: 14px 28px 18px; border-top: 1px solid color-mix(in srgb, var(--ui-border) 60%, transparent);
  background: color-mix(in srgb, var(--ui-bg) 45%, var(--ui-bg-elevated)); color: var(--ui-text-dimmed); font-size: 12px; }
.order-gate-contact { color: var(--ui-text-muted); font-size: 13px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
@media (max-width: 640px) {
  .order-gate { padding: 52px 12px 20px; }
  .order-gate-card { margin: 0 auto auto; border-radius: 12px; }
  .order-gate-head { padding: 22px 18px 18px; }
  .order-gate-head h1 { font-size: 22px; }
  .order-gate-skeleton-title { height: calc(22px * 1.3); }
  .order-gate-action { padding: 16px 18px; }
  .order-gate-contact-block { padding: 12px 18px 16px; }
}
</style>
