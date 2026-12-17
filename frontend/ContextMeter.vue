<script setup>
/**
 * How full one member's session context is, and nothing else: the context belongs to the member's session, while
 * usage limits belong to an account and are shown once per account (AccountQuotas; the design language of #15754).
 * Drawn as a thin bar (Fable #16956): rings mean account limits, a bar means context; it fills from the left as the
 * context is used, like a disk-usage bar. Grey while all is well (green is the status dot's colour in the same rows),
 * amber from 80%, red from 95%, since software compacts before 100%; bar and figure turn together. The figure sits to the
 * bar's right. Where the window is unknown nothing is drawn (#22305): `row` and `alert` show nothing, `full` only the
 * figures in words; never read yet or unknown, an empty slot of the same width keeps the right column's rows aligned. Pressing it opens the details. Three places: `alert` (a name or a working card) only
 * once it needs attention, `row` (the right column) and `full` (a member card's end, the private chat) always.
 */
import { computed, h, onUnmounted, watch } from "vue";
import { cache_health, clock, save_settings, set_family_ttl, settings, use_clock } from "./cache-health.js";
import { use_detail_popover } from "./detail-popover.js";
import { t } from "./i18n.js";
import { context_fraction, tokens } from "./quota.js";

const props = defineProps({
  // The member's usage report from the room view (`free.members[].usage`).
  usage: { type: Object, default: null },
  // `alert` | `row` | `full`, see above.
  mode: { type: String, default: "alert" },
  // In `full` mode, name the reading with “上下文” where no label sits beside it.
  labelled: Boolean,
  // The member (`free.members[]`: `adapter`, `execution`), for how warm its prompt cache probably is; none, no hint.
  member: { type: Object, default: null },
});
const { open, content: popover_content, remember_trigger } = use_detail_popover();
const CONTEXT_WARN = 0.8, CONTEXT_ERROR = 0.95;
const BAR = computed(() => ({ width: props.mode === "full" ? 48 : 28, height: 3 }));
const fraction = computed(() => context_fraction(props.usage));
const percent = computed(() => fraction.value === null ? "" : `${Math.round(fraction.value * 100)}%`);
const level = computed(() => (fraction.value || 0) >= CONTEXT_ERROR ? "error" : (fraction.value || 0) >= CONTEXT_WARN ? "warn" : "");
const shown = computed(() => Boolean(props.usage?.context_used) && (props.mode === "full" || fraction.value !== null)
  && (props.mode !== "alert" || Boolean(level.value)));
// The summary spells out the figures; an unknown window says so.
const summary = computed(() => props.usage?.context_window ? `${tokens(props.usage.context_used)} / ${tokens(props.usage.context_window)}`
  : t('已用 {used}，窗口大小未知', { used: tokens(props.usage?.context_used || 0) }));
// Prompt cache freshness (cache-health.js) as a tomato going off (owner #37213): fresh red while warm or in use, turning
// orange when about to expire, brown and spotted once expired. In the right column it stands alone, set apart before the
// context's bar and figure, so no percentage reads as its freshness (owner #37154, #37227); in `full` it sits after the
// figures with the time left. Sentences go to the
// hover text, details to the panel. No dot or ring: those mean working and quota used up (Design_UI 状态灯统一设计).
const health = computed(() => props.member ? cache_health(props.usage, { model: props.member.execution?.model, software: props.member.adapter,
  execution: props.member.execution, overrides: settings.value.ttl }, clock.value) : null);
const fresh = computed(() => settings.value.enabled && health.value && health.value.state !== "disabled" ? health.value : null);
const fresh_text = computed(() => {
  const state = fresh.value?.state, remaining = fresh.value?.remaining || 0;
  if (state === "running") return t('缓存使用中');
  if (state === "cold") return t('缓存已过期');
  return remaining >= 60 ? t('缓存剩 {minutes} 分', { minutes: Math.ceil(remaining / 60) }) : t('缓存剩 {seconds} 秒', { seconds: remaining });
});
// Beside the tomato in `full`: the time left; while a turn runs the cache keeps renewing, so the full TTL; expired, none.
const fresh_short = computed(() => {
  const state = fresh.value?.state, remaining = state === "running" ? fresh.value.ttl.seconds : fresh.value?.remaining || 0;
  if (!state || state === "cold") return "";
  return remaining >= 60 ? t('{minutes}分', { minutes: Math.ceil(remaining / 60) }) : t('{seconds}秒', { seconds: remaining });
});
const TOMATO_CALYX = "M8 5.4 4.7 4l2.1 1.9-1.3 1.6L8 6.6l2.5.9-1.3-1.6L11.3 4z";
/** The tomato: body, calyx and stem; spots once it has gone off. Colours by state in the stylesheet. */
function Tomato({ state }) {
  const spots = state === "cold" ? [h("circle", { class: "cache-tomato-spot", cx: 5.9, cy: 10.6, r: 1.2 }),
    h("circle", { class: "cache-tomato-spot", cx: 10.3, cy: 9, r: 0.9 })] : [];
  return h("svg", { class: ["cache-tomato", `is-${state}`], viewBox: "0 0 16 16", width: 14, height: 14, "aria-hidden": "true" }, [
    h("ellipse", { class: "cache-tomato-body", cx: 8, cy: 9.8, rx: 6.2, ry: 5.4 }), ...spots,
    h("path", { class: "cache-tomato-calyx", d: TOMATO_CALYX }), h("path", { class: "cache-tomato-stem", d: "M8 5.6V2.4" })]);
}
Tomato.props = ["state"];
const fresh_state = computed(() => ({ running: t('执行中，缓存在用'), warm: t('保鲜中'), expiring: t('即将过期'), cold: t('已过期') })[fresh.value?.state] || "");
const countdown = computed(() => fresh.value?.remaining ? `${Math.floor(fresh.value.remaining / 60)}:${String(fresh.value.remaining % 60).padStart(2, "0")}` : "");
const TTL_CHOICES = [5, 10, 30, 60];
const usd = (value) => value < 0.01 ? "<$0.01" : `$${value.toFixed(2)}`;
const fresh_cost = computed(() => fresh.value?.price ? {
  hit: usd(fresh.value.tokens * fresh.value.price.cache_read / 1e6), miss: usd(fresh.value.tokens * fresh.value.price.input / 1e6),
  extra: usd(fresh.value.extra_usd) } : null);
function choose_ttl(event) {
  const minutes = Number(event.target.value);
  set_family_ttl(health.value.ttl.family, minutes * 60 === health.value.ttl.auto_seconds ? null : minutes);
}
// Tick each second only while a countdown can show.
let release = null;
watch(() => Boolean(props.member && settings.value.enabled && props.usage?.context_used), (on) => {
  if (on && !release) release = use_clock();
  else if (!on && release) { release(); release = null; }
}, { immediate: true });
onUnmounted(() => release?.());
const label = computed(() => fraction.value === null ? t('上下文已用 {used}，窗口大小未知', { used: tokens(props.usage?.context_used || 0) }) : t('上下文已用 {value1}', { value1: percent.value }));
</script>

<template>
  <UPopover v-if="shown" v-model:open="open" :content="popover_content">
    <button type="button" class="context-meter" :class="level && `is-${level}`" :data-mode="mode" :aria-label="mode === 'row' && fresh ? `${fresh_text}\n${label}` : label" :title="mode === 'row' ? label : undefined" @pointerdown="remember_trigger" @focus="remember_trigger" @click.stop="remember_trigger">
      <!-- Right column: the tomato alone in a slot that keeps its width without a cache hint, so the bar stays put; its own
           hover text tells it apart from the context reading after it. -->
      <span v-if="mode === 'row'" class="cache-slot" :title="fresh ? fresh_text : undefined"><Tomato v-if="fresh" :state="fresh.state" /></span>
      <span v-if="mode === 'full' && labelled" class="context-meter-label">{{ t('上下文') }}</span>
      <svg v-if="fraction !== null" :viewBox="`0 0 ${BAR.width} ${BAR.height}`" :width="BAR.width" :height="BAR.height" aria-hidden="true">
        <rect class="context-meter-track" x="0" y="0" :width="BAR.width" :height="BAR.height" :rx="BAR.height / 2" />
        <rect class="context-meter-fill" x="0" y="0" :width="Math.max(BAR.width * fraction, BAR.height)" :height="BAR.height" :rx="BAR.height / 2" />
      </svg>
      <span v-if="percent" class="context-meter-figure">{{ percent }}</span>
      <span v-if="mode === 'full'" class="context-meter-muted">{{ summary }}</span>
      <!-- Last, so its changing width never moves the bar or the figures. -->
      <span v-if="fresh && mode === 'full'" class="cache-fresh" :class="`is-${fresh.state}`" :title="fresh_text"><Tomato :state="fresh.state" />{{ fresh_short }}</span>
    </button>
    <template #content>
      <div class="context-meter-panel">
        <div class="context-meter-head">
          <span class="context-meter-muted">{{ t('上下文已用') }}</span>
          <strong v-if="percent">{{ percent }}</strong>
          <span class="context-meter-figures">{{ usage.context_window ? `~${tokens(usage.context_used)} / ${tokens(usage.context_window)}` : `~${tokens(usage.context_used)}` }}</span>
        </div>
        <div v-if="fraction !== null" class="context-meter-bar" :class="level && `is-${level}`"><div :style="{ width: `${fraction * 100}%` }" /></div>
        <p v-else class="context-meter-muted">{{ t('这款软件不报告上下文窗口大小') }}</p>
        <dl v-if="fresh" class="context-meter-rows">
          <div><dt>{{ t('缓存') }}</dt><dd class="cache-fresh" :class="`is-${fresh.state}`">{{ countdown ? t('{state} · 剩 {time}', { state: fresh_state, time: countdown }) : fresh_state }}</dd></div>
          <div><dt>{{ t('保鲜时长') }}</dt><dd><select class="cache-ttl" :value="fresh.ttl.seconds / 60" :aria-label="t('保鲜时长')" @change="choose_ttl">
            <option v-for="minutes in [...new Set([fresh.ttl.auto_seconds / 60, ...TTL_CHOICES])].sort((a, b) => a - b)" :key="minutes" :value="minutes">{{ minutes * 60 === fresh.ttl.auto_seconds ? t('自动 {minutes} 分钟', { minutes }) : t('{minutes} 分钟', { minutes }) }}</option>
          </select></dd></div>
          <div><dt>{{ t('续聊重算') }}</dt><dd>~{{ tokens(fresh.tokens) }} tok</dd></div>
          <div v-if="fresh_cost"><dt>{{ t('命中 / 过期') }}</dt><dd>{{ fresh_cost.hit }} / {{ fresh_cost.miss }}</dd><small>{{ t('过期后续聊约多花 {value}', { value: fresh_cost.extra }) }}</small></div>
          <small v-if="fresh.large && ['expiring', 'cold'].includes(fresh.state)" class="cache-large">{{ t('上下文较大，换新话题可考虑压缩或新开会话以省额度') }}</small>
          <small>{{ t('按厂商典型保鲜时长估算，服务端可能提前清除缓存') }}</small>
        </dl>
        <USwitch v-if="health && health.state !== 'disabled'" class="cache-toggle" size="xs" :model-value="settings.enabled" :label="t('显示缓存保鲜')" @update:model-value="save_settings({ enabled: $event })" />
        <slot name="actions" />
      </div>
    </template>
  </UPopover>
  <!-- Never read yet or the window unknown: an invisible copy keeps the slot's width, so the other rows stay where they are. -->
  <span v-else-if="mode === 'row'" class="context-meter is-placeholder" data-mode="row" aria-hidden="true"><span class="cache-slot" /><svg :width="BAR.width" :height="BAR.height" /><span class="context-meter-figure" /></span>
</template>

<style>
/* Laid out after dsh's composer meter: a quiet ring and tabular figures that brighten on hover. It takes the size and
   line of the row it sits in, and its hover background reaches past its text, so its figures line up with the text
   above and below (#15466). Only the ring and a small dot carry colour; the figures stay grey, never louder than the
   names beside them. */
.context-meter { display: inline-flex; flex: none; align-items: center; gap: 5px; margin: 0 -4px; padding: 0 4px; border: 0; border-radius: 5px; background: none; color: var(--ui-text-dimmed); font: inherit; font-weight: 400; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer; }
.context-meter[data-mode="alert"], .context-meter[data-mode="row"] { margin: 0; font-size: 11px; line-height: 16px; }
.context-meter[data-mode="row"] { margin: 0 -2px; padding: 0 2px; }
/* 8px more than the reading's own gap keeps the tomato and the context bar from reading as one. */
.cache-slot { display: inline-flex; flex: none; width: 14px; height: 14px; margin-right: 8px; }
.context-meter[data-mode="row"] .context-meter-figure { margin-left: 2px; }
/* The tomato: fresh red, turning orange, gone-off brown with dark spots; fixed colours read the same in both themes. */
.cache-tomato { flex: none; }
.cache-tomato-body { fill: #e5484d; }
.cache-tomato-calyx { fill: #3e9b4f; }
.cache-tomato-stem { stroke: #3e9b4f; stroke-width: 1.3; stroke-linecap: round; }
.cache-tomato.is-expiring .cache-tomato-body { fill: #e8892f; }
.cache-tomato.is-expiring .cache-tomato-calyx { fill: #8a9a3c; }
.cache-tomato.is-expiring .cache-tomato-stem { stroke: #8a9a3c; }
.cache-tomato.is-cold .cache-tomato-body { fill: #8c6b52; }
.cache-tomato.is-cold .cache-tomato-calyx { fill: #6e6452; }
.cache-tomato.is-cold .cache-tomato-stem { stroke: #6e6452; }
.cache-tomato-spot { fill: #4f3a2c; }
.cache-fresh { gap: 2px; }
/* The right column stacks one per member: "上下文" and a fixed-width figure, so every row's reading lines up whatever the
   percentage (#16194, #37115). */
.context-meter[data-mode="row"] { justify-content: flex-start; gap: 2px; }
/* 2em holds "99%" in 11px tabular figures; a full "100%" takes 5px more to the left. */
.context-meter[data-mode="row"] .context-meter-figure { min-width: 2em; text-align: right; }
.context-meter.is-placeholder { visibility: hidden; cursor: default; }
.context-meter:hover, .context-meter[aria-expanded="true"] { background: var(--ui-bg-elevated); color: var(--ui-text-muted); }
/* The bar: a faint track filled as far as the context is used; grey, amber from 80%, red from 95% (#16956). */
.context-meter svg { flex: none; }
.context-meter-track { fill: var(--ui-border); }
.context-meter-fill { fill: var(--ui-text-dimmed); }
.context-meter.is-warn { color: var(--ui-warning); }
.context-meter.is-warn .context-meter-fill { fill: var(--ui-warning); }
.context-meter.is-error { color: var(--ui-error); }
.context-meter.is-error .context-meter-fill { fill: var(--ui-error); }
.context-meter-peak { display: inline-flex; align-items: center; gap: 4px; }
.context-meter-rows dd.is-warn { color: var(--ui-warning); }
.context-meter-rows dd.is-error { color: var(--ui-error); }
.context-meter-panel { display: flex; flex-direction: column; width: min(264px, var(--reka-popover-content-available-width, calc(100vw - 24px))); max-height: calc(var(--reka-popover-content-available-height, 70vh) - 2px); padding: 12px; overflow-y: auto; overscroll-behavior: contain; font-size: 12px; line-height: 20px; color: var(--ui-text-muted); }
.context-meter-head { flex: none; display: flex; align-items: center; gap: 6px; }
.context-meter-head strong { color: var(--ui-text-highlighted); font-weight: 500; }
.context-meter-figures { margin-left: auto; color: var(--ui-text-highlighted); font-weight: 500; font-variant-numeric: tabular-nums; }
.context-meter-muted { color: var(--ui-text-dimmed); }
.context-meter-bar { flex: none; height: 4px; margin: 8px 0 4px; overflow: hidden; border-radius: 2px; background: var(--ui-border); }
.context-meter-bar > div { height: 100%; border-radius: 2px; background: var(--ui-text-muted); }
.context-meter-bar.is-warn > div { background: var(--ui-warning); }
.context-meter-bar.is-error > div { background: var(--ui-error); }
.context-meter-rows { display: grid; gap: 4px; margin: 8px 0 0; padding-top: 8px; border-top: 1px solid var(--ui-border); }
.context-meter-rows > div { display: grid; grid-template-columns: 1fr auto; column-gap: 8px; }
.context-meter-rows dt { color: var(--ui-text-dimmed); }
.context-meter-rows dd { margin: 0; color: var(--ui-text-highlighted); font-variant-numeric: tabular-nums; }
.context-meter-rows small { grid-column: 1 / -1; color: var(--ui-text-dimmed); font-size: 11px; line-height: 16px; }
.context-meter-label { color: var(--ui-text-dimmed); }
/* Prompt cache freshness in words after the figures; only "expiring" takes a colour. No dot or ring: those already
   mean working and quota used up (#37115). Expired is grey, not red: red in these rows means a failure. */
.cache-fresh { display: inline-flex; align-items: center; color: var(--ui-text-dimmed); }
.context-meter[data-mode="full"] .cache-fresh { margin-left: 6px; }
.cache-fresh.is-expiring { color: var(--ui-warning); }
dd.cache-fresh { justify-content: flex-end; }
.cache-ttl { border: 0; background: none; color: inherit; font: inherit; text-align: right; cursor: pointer; }
.context-meter-rows small.cache-large { color: var(--ui-warning); }
.cache-toggle { margin-top: 8px; }
/* Fingers need a bigger target than the 18px line; the reading itself stays small. */
@media (pointer: coarse) { .context-meter, .token-usage { min-height: 32px; } }
</style>
