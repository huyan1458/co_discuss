<script setup>
/**
 * The visitor's side panel (B2 §0.6a): the code's balance, the room's members and the service, with no controls.
 * A member's name puts “@name” in the message box; nothing here changes the room.
 */
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import { t } from "../i18n.js";
import { format_duration } from "../LimitPicker.vue";
import { format_datetime } from "../timezone.js";
import { quota_low, quota_rows } from "./order-session.js";

const props = defineProps({ session: { type: Object, required: true }, roomId: { type: String, default: "" } });
// Said after a name went into the message box, so the phone drawer can close over it.
const emit = defineEmits(["mentioned"]);
const LIVE = new Set(["dispatched", "started"]);
// The balance counts down on the computer's clock; half a minute is fine enough for it.
const tick = ref(0);
const timer = setInterval(() => { tick.value += 1; }, 30_000);
onBeforeUnmount(() => clearInterval(timer));

const detail = computed(() => props.session.details.value.get(props.roomId));
const listed = computed(() => props.session.rooms.value.find((room) => room.id === props.roomId));
const rows = computed(() => {
  tick.value;
  return quota_rows(props.session, listed.value, (minutes) => format_duration(minutes, { days: true }),
    (ms) => format_datetime(ms, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }));
});
const low = computed(() => { tick.value; return quota_low(props.session); });
const job = computed(() => props.session.job.value || {});
// Three states only (B2 §0.6a): working while it has a live run, away when it stepped out, idle otherwise.
const members = computed(() => (detail.value?.room?.members || []).map((member) => {
  const working = (detail.value?.executions || []).some((item) => item.member_id === member.id && LIVE.has(item.status));
  const state = working ? "working" : member.status !== "active" ? "away" : "idle";
  return { ...member, state, text: { working: t("工作中"), away: t("暂离"), idle: t("空闲") }[state] };
}));

/** Put “@name ” at the end of the message box and move the caret there. */
async function mention(member) {
  const draft = props.session.drafts[props.roomId] || "";
  const tag = `@${member.label} `;
  props.session.set_draft(props.roomId, draft && !/\s$/.test(draft) ? `${draft} ${tag}` : `${draft}${tag}`);
  emit("mentioned");
  await nextTick();
  const box = document.querySelector(".order-composer textarea");
  if (box && !box.disabled) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
}
</script>

<template>
  <div class="progress-board is-docked free-board order-rail">
    <header class="pb-header"><strong>{{ t("房间概览") }}</strong></header>
    <section class="pb-section" :aria-label="t('额度')"><h4>{{ t("额度") }}</h4>
      <p class="order-rail-balance" :class="{ 'is-low': low }" role="status">{{ rows.first || "—" }}</p>
      <p class="order-rail-note">{{ rows.second || "&nbsp;" }}</p>
    </section>
    <section class="pb-section" :aria-label="t('成员')"><h4>{{ t("成员") }}</h4>
      <ul class="pb-members">
        <li v-for="member in members" :key="member.id" class="pb-member order-rail-member" :class="`is-${member.state}`">
          <div class="pb-member-body">
            <div class="pb-member-name"><button type="button" class="order-rail-name" :title="t('在输入框里点名 {name}', { name: member.label })" @click="mention(member)">{{ member.label }}</button><UIcon v-if="member.role === 'host'" name="i-lucide-crown" :title="t('主持人')" /></div>
            <div class="pb-member-status"><span class="pb-dot"></span><span class="pb-member-status-text">{{ member.text }}</span></div>
          </div>
        </li>
      </ul>
    </section>
    <section class="pb-section" :aria-label="t('服务')"><h4>{{ t("服务") }}</h4>
      <p class="order-rail-title">{{ job.title || "—" }}</p>
      <p v-if="job.intro" class="order-rail-text">{{ job.intro }}</p>
      <template v-if="job.contact"><h4 class="order-rail-subhead">{{ t("联系方式") }}</h4><p class="order-rail-text order-rail-contact">{{ job.contact }}</p></template>
    </section>
  </div>
</template>

<style scoped>
.order-rail-balance { margin: 0; color: var(--ui-text-highlighted); font-size: 15px; font-weight: 600; line-height: 22px; }
.order-rail-balance.is-low { color: var(--status-waiting, #e5a50a); }
.order-rail-note { margin: 2px 0 0; color: var(--ui-text-dimmed); font-size: 12px; line-height: 18px; min-height: 18px; }
.order-rail-member { grid-template-columns: minmax(0, 1fr); min-height: 40px; }
.order-rail-name { min-width: 0; overflow: hidden; padding: 0; color: inherit; font: inherit; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.order-rail-name:hover { color: var(--channel-accent); text-decoration: underline; }
.order-rail-member.is-working .pb-dot { --lamp: var(--status-running); }
.order-rail-member.is-away { opacity: .6; }
.order-rail-title { margin: 0; color: var(--ui-text-highlighted); font-weight: 500; overflow-wrap: anywhere; }
.order-rail-text { margin: 4px 0 0; color: var(--ui-text-muted); font-size: 12px; line-height: 19px; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
.order-rail-subhead { margin-top: 12px; }
</style>
