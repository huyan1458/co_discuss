<script setup>
/**
 * One record on the order page as a room with two speakers: the person (每条需求、追问、继续各一条消息) and the service
 * (a card while it works, showing only the state and the time used; the delivered result as a Markdown message). Nothing
 * of the order room itself shows: no members, models, files or paths (B2 §0, 神 #31076).
 */
import { computed } from "vue";
import { render_markdown } from "../markdown.mjs";
import { short_clock_time, format_datetime } from "../timezone.js";
import LoadingOrb from "../loading/LoadingOrb.vue";
import { t } from "../i18n.js";
import { ACTIVE } from "./order-session.js";

const props = defineProps({
  thread: { type: Object, default: null },
  // The request on its way (`{ action, input | text }`), shown at the end until the computer confirms it.
  sending: { type: Object, default: null },
  service: { type: String, default: "" },
  intro: { type: String, default: "" },
  notice: { type: String, default: "" },
  now: { type: Number, default: 0 },
});
const emit = defineEmits(["copy", "download"]);

const STATE_LABELS = { received: t("已收到"), working: t("在做"), checking: t("在复核"), held: t("在复核"), done: t("完成"), declined: t("没有接"), failed: t("没做成") };
const STATE_COLORS = { done: "success", declined: "neutral", failed: "error" };
const PROGRESS = {
  received: t("已收到，等待确认后开始做。"),
  working: t("正在做，通常需要几分钟。这个页面可以关掉，回来再看。"),
  checking: t("结果在人工复核，复核后会出现在这里。"),
  held: t("结果在人工复核，复核后会出现在这里。"),
};

/** A field table as Markdown: one field reads as its value alone, several under their names. */
function as_markdown(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const names = Object.keys(value);
    if (names.length === 1) return as_markdown(value[names[0]]);
    return names.map((name) => `**${name}**\n\n${as_markdown(value[name])}`).join("\n\n");
  }
  if (Array.isArray(value)) return value.map((item) => `- ${typeof item === "object" ? JSON.stringify(item) : item}`).join("\n");
  return value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value, null, 2) : String(value);
}
const turn_tag = (turn) => turn.seq > 0 ? t("追问 {n}", { n: turn.seq }) : turn.kind === "continue" ? t("继续") : "";

/** The thread as messages, oldest first: each turn's input, then the service's card or answer. */
const entries = computed(() => {
  const list = [];
  for (const order of props.thread?.orders || []) {
    for (const turn of order.turns || []) {
      const key = `${order.order_id}.${turn.seq}`;
      list.push({ key: `${key}.in`, mine: true, tag: turn_tag(turn), at: turn.created_at, text: as_markdown(turn.input) });
      const state = turn.state === "held" ? "checking" : turn.state;
      if (ACTIVE.has(state)) list.push({ key: `${key}.live`, live: true, state, at: turn.created_at });
      else if (state === "done") list.push({ key: `${key}.out`, state, at: turn.finished_at || turn.created_at, text: as_markdown(turn.result), result: turn.result });
      else list.push({ key: `${key}.out`, state, at: turn.finished_at || turn.created_at,
        plain: state === "declined" ? (turn.seq > 0 ? t("这次追问和原需求不是同一件事，没有接；不占追问次数。") : t("这份需求没有接，不扣次数。")) : t("没有做成，不扣次数。") });
    }
  }
  return list;
});
const sending_text = computed(() => props.sending ? props.sending.input?.request ?? props.sending.text ?? "" : "");
const sending_tag = computed(() => props.sending?.action === "followup" ? t("追问") : props.sending?.action === "continue" ? t("继续") : "");

/** Time used so far: minutes and seconds, hours once past the hour. */
function elapsed(from) {
  const total = Math.max(0, Math.floor((props.now - from) / 1000));
  const hours = Math.floor(total / 3600), minutes = Math.floor(total % 3600 / 60), seconds = total % 60;
  const pad = (value) => String(value).padStart(2, "0");
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}
const html = (text) => render_markdown(text || "");
const full = (value) => value ? format_datetime(value) : "";
const CARD_UI = { header: "channel-message-header", container: "channel-message-container", body: "channel-message-body" };
</script>

<template>
  <div class="channel-message-group order-thread">
    <!-- A new request starts from the service's own introduction, so the empty room says what this service does. -->
    <UChatMessage v-if="!thread && !sending" :parts="[]" role="assistant" side="left" variant="naked" color="neutral" class="channel-message order-intro" :ui="CARD_UI">
      <template #body>
        <div class="channel-message-byline">
          <UAvatar icon="i-lucide-briefcase-business" size="md" class="channel-avatar order-service-avatar" :alt="service" />
          <div class="channel-message-meta"><div class="channel-message-author"><strong>{{ service }}</strong></div></div>
        </div>
        <!-- eslint-disable-next-line vue/no-v-html -- markdown rendered with raw HTML disabled (markdown.mjs) -->
        <div v-if="intro" class="channel-message-text markdown-body" v-html="html(intro)" />
        <p class="channel-message-text order-muted">{{ t("在下面写下你的需求，提交后这里会显示进度和结果。") }}</p>
      </template>
    </UChatMessage>

    <UChatMessage v-for="entry in entries" :key="entry.key" :parts="[]" :role="entry.mine ? 'user' : 'assistant'" side="left" variant="naked" color="neutral"
      class="channel-message" :class="{ 'order-mine': entry.mine, 'order-live': entry.live }" :data-author="entry.mine ? 'user' : undefined" :ui="CARD_UI">
      <template #body>
        <div class="channel-message-byline">
          <UAvatar v-if="entry.mine" src="/icons/user.svg" size="md" class="channel-avatar user" :alt="t('我')" />
          <UAvatar v-else icon="i-lucide-briefcase-business" size="md" class="channel-avatar order-service-avatar" :alt="service" />
          <div class="channel-message-meta">
            <div class="channel-message-author"><strong>{{ entry.mine ? t("我") : service }}</strong>
              <UBadge v-if="entry.tag" size="xs" color="neutral" variant="soft" class="channel-source">{{ entry.tag }}</UBadge>
            </div>
          </div>
          <div class="channel-message-provenance channel-message-facts">
            <UBadge v-if="!entry.mine" size="xs" :color="STATE_COLORS[entry.state] || 'primary'" variant="soft" class="channel-source">{{ STATE_LABELS[entry.state] }}</UBadge>
            <span v-if="entry.live" class="order-elapsed">{{ t("已用 {time}", { time: elapsed(entry.at) }) }}</span>
            <time v-else-if="entry.at" :title="full(entry.at)">{{ short_clock_time(entry.at) }}</time>
          </div>
        </div>
        <div v-if="entry.live" class="order-progress">
          <LoadingOrb :state="entry.state === 'working' ? 'working' : 'connecting'" :size="20" inline />
          <span>{{ PROGRESS[entry.state] }}</span>
        </div>
        <!-- eslint-disable-next-line vue/no-v-html -- markdown rendered with raw HTML disabled (markdown.mjs) -->
        <div v-else-if="entry.text" class="channel-message-text markdown-body" v-html="html(entry.text)" />
        <p v-else-if="entry.plain" class="channel-message-text order-muted">{{ entry.plain }}</p>
        <div v-if="entry.result" class="order-result-actions">
          <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-copy" :label="t('复制')" @click="emit('copy', entry.text)" />
          <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-download" :label="t('下载')" @click="emit('download', entry.text)" />
        </div>
      </template>
    </UChatMessage>

    <UChatMessage v-if="sending" :parts="[]" role="user" side="left" variant="naked" color="neutral" class="channel-message order-mine is-sending" data-author="user" :ui="CARD_UI">
      <template #body>
        <div class="channel-message-byline">
          <UAvatar src="/icons/user.svg" size="md" class="channel-avatar user" :alt="t('我')" />
          <div class="channel-message-meta">
            <div class="channel-message-author"><strong>{{ t("我") }}</strong>
              <UBadge v-if="sending_tag" size="xs" color="neutral" variant="soft" class="channel-source">{{ sending_tag }}</UBadge>
            </div>
          </div>
          <div class="channel-message-provenance channel-message-facts"><span>{{ notice || t("发送中…") }}</span></div>
        </div>
        <!-- eslint-disable-next-line vue/no-v-html -- markdown rendered with raw HTML disabled (markdown.mjs) -->
        <div class="channel-message-text markdown-body" v-html="html(sending_text)" />
      </template>
    </UChatMessage>
  </div>
</template>

<style scoped>
.order-thread { padding: 16px 0 8px; }
.order-muted { margin: 0; color: var(--ui-text-muted); }
.order-intro .order-muted { margin-top: 10px; }
.channel-message.order-mine { box-shadow: inset 2px 0 0 color-mix(in srgb, var(--ui-primary) 55%, transparent); }
.channel-message.is-sending { opacity: .75; }
.order-service-avatar { background: var(--ui-bg-accented) !important; color: var(--ui-text-toned) !important; box-shadow: none !important; }
.order-service-avatar :deep([class*="icon"]) { width: 16px; height: 16px; }
.order-progress { display: flex; align-items: center; gap: 10px; color: var(--ui-text-muted); }
.order-progress > :first-child { flex: none; }
.order-elapsed { font-variant-numeric: tabular-nums; white-space: nowrap; }
.order-result-actions { display: flex; gap: 4px; margin: 12px 0 0 -8px; }
</style>
