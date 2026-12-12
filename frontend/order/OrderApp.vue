<script setup>
/**
 * The order page, `<online site>/o/<computer>/<token>` (B2 §0 “对方页面与域名”): drawn like a room of the site, with
 * “我的记录” on the left as its room list and the chosen record in the middle. The person enters the access code the
 * owner gave them, then sends a request, follows up on a delivered one or continues from it.
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { compact_datetime, format_date, format_datetime } from "../timezone.js";
import LoadingOrb from "../loading/LoadingOrb.vue";
import { ENTER_SENDS } from "../enter-sends.js";
import { t } from "../i18n.js";
import { create_order_session, normal_code, read_address } from "./order-session.js";
import OrderThread from "./OrderThread.vue";

const session = create_order_session(read_address());
const { link, job, account, threads, pending, code, drafts } = session;
const started = ref(false);
const NEW = "new", SENDING = "sending";
const selected = ref(NEW);
const list_open = ref(false);
const code_input = ref("");
const copied = ref("");
const now = ref(Date.now());
const scroller = ref(null);
const TICK_MS = 1000, COPIED_MS = 2000;

const thread = computed(() => threads.value.find((item) => item.id === selected.value) || null);
const service = computed(() => job.value?.title || "CoDiscuss");
const entered = computed(() => Boolean(code.value));
watch(service, (value) => { document.title = value; }, { immediate: true });

session.start().finally(() => {
  started.value = true;
  if (threads.value.length) selected.value = threads.value[0].id;
});

// ---- The code ----
async function redeem() {
  const value = normal_code(code_input.value);
  if (!value) return;
  code_input.value = value;
  if (await session.redeem(value)) selected.value = threads.value[0]?.id || NEW;
}
function forget() { session.forget(); code_input.value = ""; selected.value = NEW; list_open.value = false; }

// ---- Time and balance ----
function span(minutes) {
  const total = Math.max(0, Math.ceil(Number(minutes) || 0)), days = Math.floor(total / 1440), hours = Math.floor(total % 1440 / 60), rest = total % 60;
  return [days && t("{count} 天", { count: days }), hours && t("{count} 小时", { count: hours }), !days && rest && t("{count} 分钟", { count: rest })]
    .filter(Boolean).join(" ") || t("0 分钟");
}
const day = (value) => value ? format_date(value) : "";
const moment = (value) => value ? format_datetime(value, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
const balance = computed(() => {
  const value = account.value;
  if (!value) return "";
  if (value.mode !== "time") return value.expired ? t("已于 {date} 过期。", { date: day(value.expires_at) })
    : t("剩余 {n} 次，{date} 到期。每次可追问 {f} 次。", { n: value.remaining, date: day(value.expires_at), f: session.followups.value });
  const limit = span(value.timeout_minutes || link.delivery?.timeout_minutes);
  if (value.expired) return value.started_at ? t("使用时间已于 {date} 结束。", { date: moment(value.expires_at) }) : t("已于 {date} 过期。", { date: day(value.expires_at) });
  if (!value.started_at) return t("使用时间 {span}，第一单运行起算，须在 {date} 前开始用。单个任务最长 {limit}。", { span: span(value.minutes), date: day(value.expires_at), limit });
  return t("剩余使用时间 {span}，{date} 结束。单个任务最长 {limit}。", { span: span((value.expires_at - now.value) / 60000), date: moment(value.expires_at), limit });
});

// ---- What the composer may do now ----
const live = computed(() => thread.value && ["received", "working", "checking", "held"].includes(thread.value.state));
const follow_reason = computed(() => {
  const order = thread.value?.latest;
  if (!order) return "";
  if (live.value && !link.invalid && link.online !== false) return t("这一单做完后才能追问。");
  const blocked = session.blocked_reason(false);
  if (blocked) return blocked;
  if (order.can_followup) return "";
  if (!session.by_time.value && !(order.followups_left > 0)) return t("这一次的追问用完了；要接着做，点“继续”。");
  return thread.value.state !== "done" ? t("这一单没有交付，不能追问；可以点“继续”重新做。") : t("房主暂停了这项服务，暂时不能提交、追问或继续，请稍后再来。");
});
const continue_reason = computed(() => session.blocked_reason(true) || (thread.value?.latest.can_continue ? "" : t("这一单不能再继续了。")));
const submit_reason = computed(() => session.blocked_reason(true));
const draft_key = computed(() => selected.value === NEW ? NEW : thread.value?.latest.order_id || "");
const draft = computed({ get: () => drafts[draft_key.value] || "", set: (value) => session.set_draft(draft_key.value, value) });
const composer_locked = computed(() => selected.value === SENDING || (thread.value ? Boolean(follow_reason.value) && Boolean(continue_reason.value) : Boolean(submit_reason.value)));
const hint = computed(() => {
  if (copied.value) return copied.value;
  if (session.notice.value) return session.notice.value;
  if (selected.value === SENDING) return t("发送中…");
  if (link.blocked) return link.blocked;
  if (!thread.value) return submit_reason.value || (session.by_time.value ? t("使用时间内生成和追问不限次数，一次只做一单。") : t("交付成功才扣 1 次；没做成或没接不扣。"));
  if (!follow_reason.value) return session.by_time.value ? t("使用时间内追问和继续都不另外计次。")
    : t("追问还剩 {n} 次，不扣次数；“继续”在原来的基础上接着做，交付成功扣 1 次。", { n: thread.value.latest.followups_left || 0 });
  return continue_reason.value && follow_reason.value !== continue_reason.value && !live.value ? continue_reason.value : follow_reason.value;
});
const sending_here = computed(() => {
  const value = pending.value;
  if (!value) return null;
  if (value.action === "submit") return selected.value === SENDING ? value : null;
  return thread.value?.orders.some((order) => order.order_id === value.order_id) ? value : null;
});

// ---- Sending ----
let known = new Set();
function send(action) {
  const order_id = thread.value?.latest.order_id;
  if (action === "submit") known = new Set(threads.value.map((item) => item.id));
  if (!session.send(action, draft.value, order_id)) return;
  if (action === "submit") selected.value = SENDING;
  to_bottom();
}
// A new request lands in its own record once taken; refused, it goes back to the empty request with its text.
watch(pending, (value) => {
  if (value || selected.value !== SENDING) return;
  selected.value = threads.value.find((item) => !known.has(item.id))?.id || NEW;
  to_bottom();
});
function on_key(event) {
  if (!ENTER_SENDS || event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  if (!thread.value && !submit_reason.value) send("submit");
  else if (thread.value && !follow_reason.value) send("followup");
}
async function to_bottom() { await nextTick(); if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight; }
watch(selected, () => { list_open.value = false; to_bottom(); });

// ---- Results ----
let copied_timer = 0;
async function copy(text) {
  try { await navigator.clipboard.writeText(text); copied.value = t("已复制。"); } catch { copied.value = t("复制失败，请手动选中后复制"); }
  clearTimeout(copied_timer);
  copied_timer = setTimeout(() => { copied.value = ""; }, COPIED_MS);
}
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = name; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const download_all = () => download("records.json", JSON.stringify(session.orders.value, null, 2), "application/json");

// A ticking clock for the time used, only while something is in progress.
const timer = setInterval(() => { if (session.running.value || account.value?.started_at) now.value = Date.now(); }, TICK_MS);
onBeforeUnmount(() => { clearInterval(timer); clearTimeout(copied_timer); });

const STATE_LABELS = { received: t("已收到"), working: t("在做"), checking: t("在复核"), held: t("在复核"), done: t("完成"), declined: t("没有接"), failed: t("没做成") };
const first_line = (item) => {
  const input = item.orders[0]?.turns?.[0]?.input || {};
  return String(input.request ?? input.text ?? Object.values(input)[0] ?? "").split(/\r?\n/).find((line) => line.trim())?.trim() || t("需求");
};
const code_tail = computed(() => code.value ? t("使用码尾号 {tail}", { tail: code.value.slice(-4) }) : "");
const title = computed(() => selected.value === SENDING ? t("新需求") : thread.value ? first_line(thread.value) : t("新需求"));
</script>

<template>
  <div class="order-page">
    <main v-if="link.invalid" class="order-card">
      <h1>{{ t("这个链接已失效") }}</h1>
      <p>{{ t("服务可能已下架，或链接不完整。请向发给你链接的人确认。") }}</p>
    </main>

    <main v-else-if="!started" class="order-card order-loading">
      <LoadingOrb state="connecting" :size="64" :label="t('正在读取…')" />
    </main>

    <div v-else class="order-shell" :class="{ 'is-list-open': list_open }">
      <aside class="order-side" :aria-label="t('我的记录')">
        <div class="order-side-head">
          <span class="order-brand">CoDiscuss</span>
          <strong :title="service">{{ service }}</strong>
        </div>
        <UButton class="order-new" icon="i-lucide-square-pen" color="neutral" variant="ghost" block :label="t('新需求')" :disabled="!entered" @click="selected = NEW" />
        <p class="order-side-label">{{ t("我的记录") }}</p>
        <nav class="order-records">
          <button v-for="item in threads" :key="item.id" type="button" class="order-record" :class="{ 'is-active': item.id === selected }" @click="selected = item.id">
            <span class="order-record-title">{{ first_line(item) }}</span>
            <span class="order-record-meta"><i :data-state="item.state" />{{ STATE_LABELS[item.state] }} · {{ compact_datetime(item.updated || item.started) }}</span>
          </button>
          <p v-if="!threads.length" class="order-records-empty">{{ entered ? t("还没有记录。") : t("输入使用码后，这里显示你提交过的需求和结果。") }}</p>
        </nav>
        <div v-if="entered" class="order-side-foot">
          <div class="order-code"><UIcon name="i-lucide-key-round" /><span>{{ code_tail }}</span>
            <UButton size="xs" color="neutral" variant="ghost" :label="t('换一个码')" @click="forget" />
          </div>
          <UButton v-if="threads.length" size="xs" color="neutral" variant="link" icon="i-lucide-download" :label="t('下载全部记录')" @click="download_all" />
        </div>
      </aside>
      <button v-if="list_open" type="button" class="order-scrim" :aria-label="t('关闭')" @click="list_open = false" />

      <section class="order-main">
        <header class="order-top">
          <UButton class="order-list-button" icon="i-lucide-panel-left" color="neutral" variant="ghost" :aria-label="t('我的记录')" @click="list_open = true" />
          <div class="order-top-text">
            <strong :title="entered ? title : service">{{ entered ? title : service }}</strong>
            <small>{{ entered ? balance || " " : t("凭使用码下单") }}</small>
          </div>
        </header>

        <div v-if="!entered" class="order-entry-wrap">
          <form class="order-card order-entry" @submit.prevent="redeem">
            <h1>{{ service }}</h1>
            <p v-if="job?.intro" class="order-intro-text">{{ job.intro }}</p>
            <label class="order-field">
              <span>{{ t("使用码") }}</span>
              <div class="order-code-row">
                <UInput v-model="code_input" class="flex-1" size="lg" autocomplete="off" spellcheck="false" :maxlength="24" placeholder="XXXX-XXXX-XXXX-XXXX" :aria-label="t('输入房主发给你的使用码')" />
                <UButton type="submit" size="lg" :label="t('确定')" :loading="session.redeeming.value" :disabled="!code_input.trim() || link.online === false" />
              </div>
            </label>
            <UCheckbox :model-value="session.remember.value" :label="t('在这个浏览器记住使用码和记录')" @update:model-value="session.set_remember" />
            <p class="order-entry-note" :class="{ 'is-warning': session.code_error.value || link.online === false || link.paused }" role="status">
              {{ session.code_error.value || (link.online === false ? t("这台电脑现在不在线，暂时不能提交。请稍后再打开这个链接。")
                : link.paused ? t("房主暂停了这项服务，暂时不能提交、追问或继续，请稍后再来。") : t("输入房主发给你的使用码")) }}
            </p>
          </form>
        </div>

        <template v-else>
          <div ref="scroller" class="order-scroll">
            <OrderThread :thread="selected === SENDING ? null : thread" :sending="sending_here" :service="service" :intro="job?.intro || ''"
              :notice="session.notice.value" :now="now" @copy="copy" @download="(text) => download('result.md', text, 'text/markdown')" />
          </div>
          <form class="order-composer" @submit.prevent="send(thread ? 'followup' : 'submit')">
            <UTextarea v-model="draft" :rows="2" autoresize :maxrows="8" class="order-input" :disabled="composer_locked"
              :placeholder="thread ? t('追问或补充要求') : t('写下你的需求')" @keydown="on_key" />
            <div class="order-composer-foot">
              <p class="order-hint" role="status">{{ hint }}</p>
              <template v-if="thread">
                <UButton color="neutral" variant="outline" :label="t('继续')" :disabled="Boolean(continue_reason) || live || !draft.trim()" :title="continue_reason" @click="send('continue')" />
                <UButton type="submit" icon="i-lucide-send" :label="t('追问')" :disabled="Boolean(follow_reason) || !draft.trim()" :title="follow_reason" />
              </template>
              <UButton v-else type="submit" icon="i-lucide-send" :label="t('提交')" :disabled="Boolean(submit_reason) || selected === SENDING || !draft.trim()" :title="submit_reason" />
            </div>
          </form>
        </template>
      </section>
    </div>
  </div>
</template>

<style scoped>
.order-page { height: 100dvh; background: var(--ui-bg); color: var(--ui-text); }
.order-card { box-sizing: border-box; display: flex; flex-direction: column; gap: 14px; width: 100%; max-width: 520px; margin: 0 auto; padding: 48px 20px; }
.order-card h1 { margin: 0; color: var(--ui-text-highlighted); font-size: 20px; font-weight: 600; line-height: 1.4; }
.order-card p { margin: 0; }
.order-loading { align-items: center; justify-content: center; height: 100%; }

.order-shell { display: flex; height: 100%; }
.order-side { box-sizing: border-box; display: flex; flex: none; flex-direction: column; width: 260px; height: 100%; padding: 12px 8px; border-right: 1px solid var(--ui-border-muted); background: var(--ui-bg-muted); }
.order-side-head { display: grid; gap: 2px; padding: 4px 8px 12px; }
.order-brand { color: var(--ui-text-dimmed); font-size: 11px; }
.order-side-head strong { overflow: hidden; color: var(--ui-text-highlighted); font-size: 16px; font-weight: 650; white-space: nowrap; text-overflow: ellipsis; }
.order-new { justify-content: flex-start; }
.order-side-label { margin: 14px 8px 4px; color: var(--ui-text-dimmed); font-size: 11px; font-weight: 600; }
.order-records { display: flex; flex: 1; flex-direction: column; gap: 1px; min-height: 0; overflow-y: auto; }
.order-record { display: grid; gap: 1px; padding: 6px 8px; border-radius: 6px; color: var(--ui-text-muted); text-align: left; }
.order-record:hover { background: var(--ui-bg-elevated); color: var(--ui-text); }
.order-record.is-active { background: var(--ui-bg-accented); color: var(--ui-text-highlighted); }
.order-record-title { overflow: hidden; font-size: 13px; white-space: nowrap; text-overflow: ellipsis; }
.order-record-meta { display: flex; align-items: center; gap: 6px; color: var(--ui-text-dimmed); font-size: 11px; font-variant-numeric: tabular-nums; }
.order-record-meta > i { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--status-idle, var(--ui-text-dimmed)); }
.order-record-meta > i:is([data-state="received"], [data-state="working"], [data-state="checking"], [data-state="held"]) { background: var(--status-running, #22c55e); }
.order-record-meta > i[data-state="done"] { background: var(--status-new, #1d4ed8); }
.order-record-meta > i[data-state="failed"] { background: var(--status-error, #f05252); }
.order-records-empty { margin: 4px 8px; color: var(--ui-text-dimmed); font-size: 12px; }
.order-side-foot { display: grid; justify-items: start; gap: 4px; padding: 10px 8px 0; border-top: 1px solid var(--ui-border-muted); }
.order-code { display: flex; align-items: center; gap: 6px; width: 100%; color: var(--ui-text-muted); font-size: 12px; }
.order-code > span:nth-child(2) { flex: 1; }
.order-scrim { display: none; }

.order-main { display: flex; flex: 1; flex-direction: column; min-width: 0; height: 100%; }
.order-top { box-sizing: border-box; display: flex; align-items: center; gap: 8px; height: 56px; padding: 0 24px; border-bottom: 1px solid var(--ui-border-muted); }
.order-list-button { display: none; }
.order-top-text { display: grid; min-width: 0; }
.order-top-text strong { overflow: hidden; color: var(--ui-text-highlighted); font-size: 15px; font-weight: 600; white-space: nowrap; text-overflow: ellipsis; }
.order-top-text small { overflow: hidden; color: var(--ui-text-muted); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.order-entry-wrap { flex: 1; min-height: 0; overflow-y: auto; }
.order-intro-text { color: var(--ui-text-muted); white-space: pre-wrap; overflow-wrap: anywhere; }
.order-field { display: flex; flex-direction: column; gap: 6px; color: var(--ui-text-muted); font-size: 13px; }
.order-code-row { display: flex; gap: 8px; }
.order-code-row :deep(input) { font-family: ui-monospace, monospace; letter-spacing: .05em; text-transform: uppercase; }
.order-entry-note { min-height: 21px; color: var(--ui-text-muted); font-size: 13px; }
.order-entry-note.is-warning { color: var(--ui-warning); font-weight: 600; }
.order-scroll { flex: 1; min-height: 0; overflow-y: auto; }
.order-composer { box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; width: 100%; max-width: var(--channel-reading-width, 960px); margin: 0 auto; padding: 8px 16px 14px; }
.order-input { width: 100%; }
.order-composer-foot { display: flex; align-items: center; gap: 8px; min-height: 32px; }
.order-hint { flex: 1; min-width: 0; margin: 0; color: var(--ui-text-muted); font-size: 12px; line-height: 16px; }

@media (max-width: 768px) {
  .order-side { position: fixed; z-index: 30; inset: 0 auto 0 0; width: min(300px, 86vw); transform: translateX(-100%); transition: transform .18s; }
  .order-shell.is-list-open .order-side { transform: none; }
  .order-shell.is-list-open .order-scrim { display: block; position: fixed; z-index: 20; inset: 0; background: #0006; }
  .order-list-button { display: inline-flex; flex: none; margin-left: -8px; }
  .order-top { padding: 0 12px; }
  .order-card { padding: 28px 16px; }
  .order-composer { padding: 8px 10px 12px; }
  /* Two lines kept for the hint on a phone, so a longer reason moves no button. */
  .order-hint { min-height: 32px; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
  .order-scroll :deep(.channel-message) { margin: 0 8px 14px !important; --message-padding-inline: 14px; padding: 14px var(--message-padding-inline) !important; }
}
:global(html[data-motion="off"]) .order-side { transition: none; }
</style>
