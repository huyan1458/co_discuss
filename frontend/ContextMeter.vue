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
const shown = computed(() => Boolean(props.usage?.context_used) && (props.mode === "full" || props.mode === "row" || fraction.value !== null)
  && (props.mode !== "alert" || Boolean(level.value)));
const short_figure = computed(() => percent.value || (props.usage?.context_used ? tokens(props.usage.context_used) : ""));
// The summary spells out the figures; an unknown window says so.
const summary = computed(() => props.usage?.context_window ? `${tokens(props.usage.context_used)} / ${tokens(props.usage.context_window)}`
  : t('已用 {used}，窗口大小未知', { used: tokens(props.usage?.context_used || 0) }));
// Prompt cache freshness (cache-health.js) as three ascending signal bars (owner #38106): calm teal-green while running or
// warm (3 bars above half TTL, 2 bars at or below half), 1 amber bar when about to expire, 3 muted solid grey bars once
// expired (`cold`), and 3 muted grey bars with a small corner × when context is unreported, missing a timestamp, or below 4k
// (`unknown`), matching the owner's choice (#41983) so every state is immediately legible.
// In the right column it stands apart before the context bar and figure (owner #37154, #37227); in `full` it sits after
// the figures with the time left. No dot or ring: those mean working and quota used up (Design_UI 状态灯统一设计).
const health = computed(() => props.member ? cache_health(props.usage, { model: props.member.execution?.model, software: props.member.adapter,
  execution: props.member.execution, overrides: settings.value.ttl }, clock.value) : null);
const fresh = computed(() => settings.value.enabled && health.value && health.value.state !== "disabled" ? health.value : null);
const show_unknown = computed(() => Boolean(settings.value.enabled && props.member && !fresh.value));
const unknown_text = computed(() => {
  const used = props.usage?.context_used || 0;
  if (used >= 4000) return t('缺少最近请求时间，无法估算保鲜度');
  if (used > 0) return t('上下文低于 4k，不估算保鲜度');
  return t('未上报上下文用量，无法估算保鲜度');
});
const slot_state = computed(() => fresh.value ? fresh.value.state : show_unknown.value ? "unknown" : "");
const slot_text = computed(() => fresh.value ? fresh_text.value : show_unknown.value ? unknown_text.value : "");
const fresh_bars = computed(() => {
  const value = fresh.value;
  if (!value || value.state === "cold") return 0;
  if (value.state === "running") return 3;
  if (value.state === "expiring") return 1;
  return value.ttl?.seconds && value.remaining <= value.ttl.seconds * 0.5 ? 2 : 3;
});
const fresh_text = computed(() => {
  const state = fresh.value?.state, remaining = fresh.value?.remaining || 0;
  if (state === "running") return t('缓存使用中');
  if (state === "cold") return t('缓存已过期');
  return remaining >= 60 ? t('缓存剩 {minutes} 分', { minutes: Math.ceil(remaining / 60) }) : t('缓存剩 {seconds} 秒', { seconds: remaining });
});
// Beside the signal in `full`: the time left; while a turn runs the cache keeps renewing, so the full TTL; expired, none.
const fresh_short = computed(() => {
  const state = fresh.value?.state, remaining = state === "running" ? fresh.value.ttl.seconds : fresh.value?.remaining || 0;
  if (!state || state === "cold") return "";
  return remaining >= 60 ? t('{minutes}分', { minutes: Math.ceil(remaining / 60) }) : t('{seconds}秒', { seconds: remaining });
});
const SIGNAL_BARS = [
  { x: 2, y: 8, height: 4 },
  { x: 6, y: 5, height: 7 },
  { x: 10, y: 2, height: 10 },
];
/** Three ascending signal bars for measured cache states, or bars with a small corner × when no estimate exists. */
function CacheSignal({ state, bars = 0 }) {
  if (state === "unknown") {
    return h("svg", { class: ["cache-signal", "is-unknown"], viewBox: "0 0 14 14", width: 14, height: 14, "aria-hidden": "true" }, [
      h("rect", { class: ["cache-signal-bar", "is-off"], x: 2, y: 8, width: 2, height: 4, rx: 0.8 }),
      h("rect", { class: ["cache-signal-bar", "is-off"], x: 6, y: 5, width: 2, height: 7, rx: 0.8 }),
      h("rect", { class: ["cache-signal-bar", "is-off"], x: 10, y: 2, width: 2, height: 6, rx: 0.8 }),
      h("line", { class: "cache-signal-x", x1: 9, y1: 9, x2: 12.5, y2: 12.5 }),
      h("line", { class: "cache-signal-x", x1: 12.5, y1: 9, x2: 9, y2: 12.5 }),
    ]);
  }
  return h("svg", { class: ["cache-signal", `is-${state}`], viewBox: "0 0 14 14", width: 14, height: 14, "aria-hidden": "true" },
    SIGNAL_BARS.map((bar, index) => h("rect", {
      class: ["cache-signal-bar", index < bars ? "is-on" : "is-off"],
      x: bar.x, y: bar.y, width: 2, height: bar.height, rx: 0.8,
    })));
}
CacheSignal.props = ["state", "bars"];
const fresh_state = computed(() => ({
  running: t('缓存使用中'),
  warm: t('缓存保鲜中'),
  expiring: t('缓存即将过期'),
  cold: t('缓存已过期'),
})[fresh.value?.state] || "");
const countdown = computed(() => fresh.value?.remaining ? `${Math.floor(fresh.value.remaining / 60)}:${String(fresh.value.remaining % 60).padStart(2, "0")}` : "");
const fresh_meta = computed(() => {
  const state = fresh.value?.state;
  if (state === "running") return t('实时续期');
  if (state === "cold") return t('下次重算');
  return countdown.value ? t('剩 {time}', { time: countdown.value }) : "";
});
const TTL_CHOICES = [5, 10, 30, 60];
const usd = (value) => value < 0.01 ? "<$0.01" : `$${value.toFixed(2)}`;
const fresh_cost = computed(() => fresh.value?.price ? {
  hit: usd(fresh.value.tokens * fresh.value.price.cache_read / 1e6),
  miss: usd(fresh.value.tokens * fresh.value.price.input / 1e6),
  extra: fresh.value.extra_usd >= 0.005 ? `+${usd(Math.max(0.01, fresh.value.extra_usd))}` : "",
} : null);
const ttl_options = computed(() => fresh.value
  ? [...new Set([fresh.value.ttl.auto_seconds / 60, ...TTL_CHOICES])].sort((a, b) => a - b)
  : []);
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
    <button type="button" class="context-meter" :class="level && `is-${level}`" :data-mode="mode" :aria-label="mode === 'row' && slot_text ? `${slot_text}\n${label}` : label" :title="mode === 'row' ? label : undefined" @pointerdown="remember_trigger" @focus="remember_trigger" @click.stop="remember_trigger">
      <!-- Right column: show warm / expiring / cold (3 muted bars) / unknown (3 faint hollow bars) in the fixed slot so rows stay aligned and state is never a mystery blank. -->
      <span v-if="mode === 'row'" class="cache-slot" :title="slot_text || undefined"><CacheSignal v-if="slot_state" :state="slot_state" :bars="fresh_bars" /></span>
      <span v-if="mode === 'full' && labelled" class="context-meter-label">{{ t('上下文') }}</span>
      <svg v-if="fraction !== null" :viewBox="`0 0 ${BAR.width} ${BAR.height}`" :width="BAR.width" :height="BAR.height" aria-hidden="true">
        <rect class="context-meter-track" x="0" y="0" :width="BAR.width" :height="BAR.height" :rx="BAR.height / 2" />
        <rect class="context-meter-fill" x="0" y="0" :width="Math.max(BAR.width * fraction, BAR.height)" :height="BAR.height" :rx="BAR.height / 2" />
      </svg>
      <template v-if="mode === 'row' && fraction === null">
        <span class="context-meter-figure is-in-bar-slot">{{ short_figure }}</span>
        <span class="context-meter-figure is-empty-slot" aria-hidden="true" />
      </template>
      <span v-else-if="mode === 'row' ? short_figure : percent" class="context-meter-figure">{{ mode === 'row' ? short_figure : percent }}</span>
      <span v-if="mode === 'full'" class="context-meter-muted">{{ summary }}</span>
      <!-- Last, so its changing width never moves the bar or the figures; keep muted bars when cold so expiry is explicit. -->
      <span v-if="fresh && mode === 'full'" class="cache-fresh" :class="`is-${fresh.state}`" :title="fresh_text"><CacheSignal :state="fresh.state" :bars="fresh_bars" />{{ fresh_short }}</span>
    </button>
    <template #content>
      <div class="context-meter-panel is-context">
        <div class="context-section">
          <div class="context-meter-head">
            <span class="context-meter-muted">{{ t('上下文') }}</span>
            <strong v-if="percent" class="context-percent" :class="level && `is-${level}`">{{ percent }}</strong>
            <span class="context-meter-figures is-sub">{{ usage.context_window ? `${tokens(usage.context_used)} / ${tokens(usage.context_window)}` : tokens(usage.context_used) }}</span>
          </div>
          <div v-if="fraction !== null" class="context-meter-bar" :class="level && `is-${level}`"><div :style="{ width: `${fraction * 100}%` }" /></div>
          <p v-else class="context-unknown">{{ t('这款软件不报告上下文窗口大小') }}</p>
        </div>

        <section v-if="fresh" class="cache-card" :class="`is-${fresh.state}`" :aria-label="t('缓存')">
          <div class="cache-card-head">
            <CacheSignal :state="fresh.state" :bars="fresh_bars" />
            <strong class="cache-card-state">{{ fresh_state }}</strong>
            <span v-if="fresh_meta" class="cache-card-meta">{{ fresh_meta }}</span>
          </div>
          <div v-if="fresh_cost" class="cache-cost-grid">
            <div class="cache-cost-cell" :class="{ 'is-current': fresh.state !== 'cold' }">
              <span class="cache-cost-label">{{ t('续聊命中') }}</span>
              <strong class="cache-cost-value">{{ fresh_cost.hit }}</strong>
            </div>
            <div class="cache-cost-cell" :class="{ 'is-current': fresh.state === 'cold' }">
              <span class="cache-cost-label">{{ t('过期重算') }}</span>
              <span class="cache-cost-line">
                <strong class="cache-cost-value">{{ fresh_cost.miss }}</strong>
                <small v-if="fresh_cost.extra" class="cache-cost-extra">{{ fresh_cost.extra }}</small>
              </span>
            </div>
          </div>
          <p v-if="fresh.large && ['expiring', 'cold'].includes(fresh.state)" class="cache-large-tip">{{ t('上下文较大，换话题建议压缩或新开会话') }}</p>
        </section>

        <div v-if="health && health.state !== 'disabled'" class="cache-controls" :class="{ 'is-compact': !fresh }">
          <div v-if="fresh" class="cache-control-row">
            <span>{{ t('保鲜时长') }}</span>
            <span class="cache-ttl-wrap">
              <select class="cache-ttl" :value="fresh.ttl.seconds / 60" :aria-label="t('保鲜时长')" @change="choose_ttl">
                <option v-for="minutes in ttl_options" :key="minutes" :value="minutes">{{ minutes * 60 === fresh.ttl.auto_seconds ? t('自动 {minutes} 分钟', { minutes }) : t('{minutes} 分钟', { minutes }) }}</option>
              </select>
              <svg class="cache-ttl-chevron" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M3 4.5 6 7.5l3-3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" /></svg>
            </span>
          </div>
          <div class="cache-control-row">
            <span class="cache-toggle-label" @click="save_settings({ enabled: !settings.enabled })">{{ t('显示缓存保鲜') }}</span>
            <USwitch class="cache-toggle" size="xs" :model-value="settings.enabled" :aria-label="t('显示缓存保鲜')" @update:model-value="save_settings({ enabled: $event })" />
          </div>
          <small v-if="fresh" class="cache-note">{{ t('按厂商典型时长估算，服务端可能提前回收') }}</small>
        </div>

        <div v-if="$slots.actions" class="context-meter-actions"><slot name="actions" /></div>
      </div>
    </template>
  </UPopover>
  <!-- Never read yet: show the cache signal and put the faint — left-aligned in the bar slot (never an empty track that could read as 0%), leaving the percentage column blank (#42005, #42213). -->
  <span v-else-if="mode === 'row'" class="context-meter is-placeholder" :class="{ 'has-cache-slot': Boolean(slot_state), 'has-empty-figure': Boolean(member) }" data-mode="row"><span class="cache-slot" :title="slot_text || undefined" :role="slot_state ? 'img' : undefined" :aria-label="slot_state ? slot_text : undefined" :aria-hidden="!slot_state || undefined"><CacheSignal v-if="slot_state" :state="slot_state" :bars="fresh_bars" /></span><span class="context-meter-figure is-in-bar-slot" :title="member ? t('未上报上下文用量') : undefined" :aria-label="member ? t('未上报上下文用量') : undefined" :aria-hidden="!member || undefined">{{ member ? '—' : '' }}</span><span class="context-meter-figure is-empty-slot" aria-hidden="true" /></span>
</template>

<style>
/* Laid out after dsh's composer meter: a quiet ring and tabular figures that brighten on hover. It takes the size and
   line of the row it sits in, and its hover background reaches past its text, so its figures line up with the text
   above and below (#15466). Only the ring and a small dot carry colour; the figures stay grey, never louder than the
   names beside them. */
.context-meter { display: inline-flex; flex: none; align-items: center; gap: 5px; margin: 0 -4px; padding: 0 4px; border: 0; border-radius: 5px; background: none; color: var(--ui-text-dimmed); font: inherit; font-weight: 400; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer; }
.context-meter[data-mode="alert"], .context-meter[data-mode="row"] { margin: 0; font-size: 11px; line-height: 16px; }
.context-meter[data-mode="row"] { margin: 0 -2px; padding: 0 2px; }
/* 8px more than the reading's own gap keeps the signal and the context bar from reading as one. */
.cache-slot { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 14px; height: 14px; margin-right: 8px; }
.context-meter[data-mode="row"] .context-meter-figure { margin-left: 2px; }
/* Three ascending signal bars (#38106): muted teal-green while warm, amber on the last bar when expiring, neutral solid
   for unlit/cold bars, and bars with a small corner × when no freshness estimate is available (#41983). */
.cache-signal { flex: none; }
.cache-signal-x { stroke: color-mix(in oklab, var(--ui-text-dimmed) 82%, var(--ui-text-muted)); stroke-width: 1.3; stroke-linecap: round; }
.cache-signal-bar.is-off { fill: color-mix(in oklab, var(--ui-text-dimmed) 38%, var(--ui-border)); }
.cache-signal-bar.is-on { fill: color-mix(in oklab, #36b3a8 72%, var(--ui-text-muted)); }
.cache-signal.is-expiring .cache-signal-bar.is-on { fill: var(--ui-warning); }
.cache-fresh { gap: 3px; }
/* The right column stacks one per member: "上下文" and a fixed-width figure, so every row's reading lines up whatever the
   percentage (#16194, #37115). */
.context-meter[data-mode="row"] { justify-content: flex-start; gap: 2px; }
/* 32px holds "100%" / "49%" in the percentage column; rows without a bar put "—" or "12K" left-aligned in the 28px bar slot right beside the signal icon. */
.context-meter[data-mode="row"] .context-meter-figure { flex: none; width: 32px; text-align: right; }
.context-meter[data-mode="row"] .context-meter-figure.is-in-bar-slot { width: 28px; margin-left: 0; text-align: left; }
.context-meter.is-placeholder { visibility: hidden; cursor: default; }
.context-meter.is-placeholder.has-cache-slot .cache-slot { visibility: visible; cursor: help; }
.context-meter.is-placeholder.has-empty-figure .context-meter-figure:not(.is-empty-slot) { visibility: visible; color: color-mix(in oklab, var(--ui-text-dimmed) 68%, var(--ui-border)); cursor: help; }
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
/* Context & cache freshness popover: three distinct zones (context reading, inset cache card, quiet settings). */
.context-meter-panel.is-context { width: min(272px, var(--reka-popover-content-available-width, calc(100vw - 24px))); gap: 10px; line-height: 18px; }
.context-section { display: flex; flex-direction: column; gap: 7px; }
.context-section .context-percent { color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }
.context-section .context-percent.is-warn { color: var(--ui-warning); }
.context-section .context-percent.is-error { color: var(--ui-error); }
.context-meter-figures.is-sub { color: var(--ui-text-muted); font-size: 11.5px; font-weight: 400; }
.context-section .context-meter-bar { height: 5px; margin: 0; border-radius: 999px; background: color-mix(in oklab, var(--ui-border-accented, var(--ui-border)) 72%, transparent); }
.context-section .context-meter-bar > div { border-radius: 999px; transition: width .2s ease; }
.context-unknown { margin: 0; color: var(--ui-text-dimmed); font-size: 11.5px; line-height: 16px; }
.cache-card { display: flex; flex-direction: column; gap: 8px; padding: 9px 10px; border: 1px solid color-mix(in oklab, var(--ui-border-accented, var(--ui-border)) 65%, transparent); border-radius: 8px; background: color-mix(in oklab, var(--ui-bg-elevated) 68%, transparent); }
.cache-card.is-expiring { border-color: color-mix(in oklab, var(--ui-warning) 35%, var(--ui-border)); background: color-mix(in oklab, var(--ui-warning) 6%, var(--ui-bg-elevated)); }
.cache-card-head { display: flex; align-items: center; gap: 6px; min-height: 18px; }
.cache-card-state { color: var(--ui-text-highlighted); font-weight: 600; }
.cache-card.is-expiring .cache-card-state { color: var(--ui-warning); }
.cache-card.is-cold .cache-card-state { color: var(--ui-text); font-weight: 500; }
.cache-card-meta { margin-left: auto; color: var(--ui-text-dimmed); font-size: 11.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.cache-card.is-warm .cache-card-meta { color: var(--ui-text-highlighted); font-weight: 500; }
.cache-card.is-expiring .cache-card-meta { color: var(--ui-warning); font-weight: 600; }
.cache-cost-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); padding-top: 7px; border-top: 1px solid color-mix(in oklab, var(--ui-border) 75%, transparent); }
.cache-cost-cell { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.cache-cost-cell + .cache-cost-cell { padding-left: 10px; border-left: 1px solid color-mix(in oklab, var(--ui-border) 75%, transparent); }
.cache-cost-label { color: var(--ui-text-dimmed); font-size: 11px; line-height: 15px; }
.cache-cost-line { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 5px; }
.cache-cost-value { color: var(--ui-text-muted); font-size: 12.5px; line-height: 18px; font-weight: 500; font-variant-numeric: tabular-nums; }
.cache-cost-cell.is-current .cache-cost-value { color: var(--ui-text-highlighted); font-weight: 600; }
.cache-cost-extra { color: var(--ui-text-dimmed); font-size: 11px; line-height: 15px; font-variant-numeric: tabular-nums; }
.cache-card.is-expiring .cache-cost-extra, .cache-card.is-cold .cache-cost-extra { color: var(--ui-warning); }
.cache-large-tip { margin: 0; padding-top: 7px; border-top: 1px solid color-mix(in oklab, var(--ui-border) 75%, transparent); color: var(--ui-warning); font-size: 11px; line-height: 16px; }
.cache-controls { display: flex; flex-direction: column; gap: 6px; }
.cache-controls.is-compact { padding-top: 8px; border-top: 1px solid var(--ui-border); }
.cache-control-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 22px; color: var(--ui-text-muted); font-size: 12px; line-height: 18px; }
.cache-ttl-wrap { position: relative; display: inline-flex; align-items: center; flex: none; }
.cache-ttl { appearance: none; height: 24px; padding: 0 20px 0 8px; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-bg); color: var(--ui-text); font: inherit; font-size: 11.5px; line-height: 22px; font-variant-numeric: tabular-nums; cursor: pointer; transition: border-color .15s, background-color .15s; }
.cache-ttl:hover, .cache-ttl:focus-visible { border-color: var(--ui-border-accented, var(--ui-text-dimmed)); background: var(--ui-bg-elevated); outline: none; }
.cache-ttl option { background: var(--ui-bg); color: var(--ui-text); }
.cache-ttl-chevron { position: absolute; right: 5px; color: var(--ui-text-dimmed); pointer-events: none; }
.cache-toggle-label { cursor: pointer; user-select: none; }
.cache-toggle { flex: none; }
.cache-note { color: var(--ui-text-dimmed); font-size: 11px; line-height: 15px; opacity: .88; }
.context-meter-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; padding-top: 8px; border-top: 1px solid var(--ui-border); color: var(--ui-text-dimmed); font-size: 11px; line-height: 16px; }
/* Fingers need a bigger target than the 18px line; the reading itself stays small. */
@media (pointer: coarse) {
  .context-meter, .token-usage { min-height: 32px; }
  .cache-control-row { min-height: 28px; }
  .cache-ttl { height: 28px; line-height: 26px; }
}
</style>
