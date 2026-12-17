<script setup>
import { computed, ref, watch } from "vue";
import { adapter_display_label, format_timestamp } from "./analytics-state.js";
import { locale, t } from "./i18n.js";

/**
 * The range report's usage section: tokens and the API list-price equivalent of the executions in this site's rooms,
 * from `report.usage_statistics` (only executions inside current rooms; other windows on this computer are not read).
 * Filters by software and model, a stacked trend (cost or tokens, by day, week or month) and one table that switches
 * between software, model and room. Every state shares one skeleton so switching never moves the controls.
 * A token-only view (kept in this browser) hides every price for subscription users; `overhead` sets the host's
 * exact usage beside the estimated cost of CoDiscuss's own prompts and skills.
 */
const props = defineProps({ report: Object, tz: String });
const emit = defineEmits(["open-room"]);

const SLOT_COUNT = 6;
const ROW_PREVIEW = 10;
// A week view needs at least two weeks of days, a month view at least two calendar months.
const MIN_WEEK_DAYS = 8;
const AXIS_LABELS = 6;
const VIEW_STORAGE = "codiscuss.analytics-usage-view";
// Below this many runs a ratio shows counts only, as elsewhere on the analytics page.
const MIN_RATIO_SAMPLES = 10;

const usage = computed(() => props.report?.usage_statistics || null);
const adapter_filter = ref("");
const model_filter = ref("");
const metric = ref("cost");
const grain = ref("day");
const dimension = ref("adapter");
const sort_key = ref("cost_usd");
const sort_dir = ref(-1);
const show_all = ref(false);
const hovered = ref(-1);
const token_only = ref(read_view() === "tokens");
const shown_metric = computed(() => (token_only.value ? "tokens" : metric.value));

function read_view() {
  try { return localStorage.getItem(VIEW_STORAGE) || ""; } catch { return ""; }
}
function set_token_only(value) {
  token_only.value = value;
  try { localStorage.setItem(VIEW_STORAGE, value ? "tokens" : "cost"); } catch { /* storage unavailable: this page only */ }
}

const currency = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
const plain = new Intl.NumberFormat(locale);
const money = (value) => (value == null ? "—" : value > 0 && value < 0.01 ? `<${currency.format(0.01)}` : currency.format(value));
const tokens = (value) => (value == null ? "—" : compact.format(value));
const percent = (value) => (value == null ? "—" : `${(value * 100).toFixed(1)}%`);
const metric_value = (row) => Number((shown_metric.value === "cost" ? row?.cost_usd : row?.total_tokens) || 0);
const metric_text = (value) => (shown_metric.value === "cost" ? money(value) : tokens(value));
/** `part / whole` as a whole percent that never reads 100% while anything is missing; counts only for small samples. */
function coverage(part, whole) {
  const num = Number(part || 0), den = Number(whole || 0);
  if (den <= 0) return "—";
  if (den < MIN_RATIO_SAMPLES) return `${num} / ${den}`;
  const rounded = Math.round((num / den) * 100);
  return `${num < den ? Math.min(rounded, 99) : rounded}%`;
}
const model_key = (row) => `${row.adapter || ""}\0${row.model || ""}`;

// Each software keeps one color across chart, legend and table, ordered by its share of the whole period.
const adapters = computed(() => [...(usage.value?.by_adapter || [])].sort((a, b) => (b.cost_usd || 0) - (a.cost_usd || 0) || (b.total_tokens || 0) - (a.total_tokens || 0)));
const slot_of = computed(() => new Map(adapters.value.map((row, index) => [row.adapter, index < SLOT_COUNT ? `slot-${index + 1}` : "slot-other"])));
const model_options = computed(() => (usage.value?.by_model || [])
  .filter((row) => !adapter_filter.value || row.adapter === adapter_filter.value)
  .map((row) => ({ key: model_key(row), label: adapter_filter.value ? row.model || t("未知模型") : `${row.model || t("未知模型")} · ${adapter_display_label(row.adapter)}` })));
watch(adapter_filter, () => { if (!model_options.value.some((item) => item.key === model_filter.value)) model_filter.value = ""; });
const chosen_model = computed(() => (usage.value?.by_model || []).find((row) => model_key(row) === model_filter.value) || null);
const filtered = computed(() => Boolean(adapter_filter.value || model_filter.value));

/** The totals the cards show: the whole period, or the chosen software's or model's row. */
const totals = computed(() => {
  if (chosen_model.value) return chosen_model.value;
  if (adapter_filter.value) return adapters.value.find((row) => row.adapter === adapter_filter.value) || null;
  return usage.value?.summary || null;
});

const cards = computed(() => {
  const row = totals.value;
  // Without data the feet keep their two rows (fixed height) but say nothing that reads like a measurement.
  if (!row) return [
    token_only.value ? { key: "coverage", label: t("用量覆盖率"), value: "—", foot: ["", ""] } : { key: "cost", label: t("等价费用"), value: "—", foot: [t("按 API 刊例价折算"), ""] },
    { key: "tokens", label: t("总 token"), value: "—", foot: ["", ""] },
    { key: "cache", label: t("缓存命中率"), value: "—", foot: [t("缓存读 ÷ 全部输入"), ""] },
  ];
  const unpriced = row.unpriced_requests || 0;
  const covered = row.covered_requests || 0;
  const first = token_only.value
    ? { key: "coverage", label: t("用量覆盖率"), value: coverage(covered, row.requests),
      foot: [t("已记录用量 {covered} / {total} 次执行", { covered, total: row.requests || 0 }), t("缺记录的执行不计入 token")] }
    : { key: "cost", label: t("等价费用"), value: money(row.cost_usd),
      foot: [t("按 API 刊例价折算"), unpriced ? t("{count} 次执行未定价，未计入（已定价 {share}）", { count: unpriced, share: coverage(covered - unpriced, covered) }) : t("全部已定价")], warn: unpriced > 0 };
  return [
    first,
    { key: "tokens", label: t("总 token"), value: tokens(row.total_tokens), title: plain.format(row.total_tokens || 0),
      foot: [t("输入 {input} · 输出 {output}", { input: tokens(row.input || 0), output: tokens(row.output || 0) }),
        t("缓存读 {read} · 缓存写 {write}", { read: tokens(row.cache_read || 0), write: tokens(row.cache_write || 0) })] },
    { key: "cache", label: t("缓存命中率"), value: percent(row.cache_hit_rate),
      foot: [t("缓存读 ÷ 全部输入"), t("已记录用量 {covered} / {total} 次执行（{share}）", { covered, total: row.requests || 0, share: coverage(covered, row.requests) })] },
  ];
});

/**
 * The two overhead cells: the host's runs (exact, from recorded usage) and CoDiscuss's own prompts and skills
 * (estimated from their length, only for runs that recorded it). Both cover every room and ignore the filters.
 */
const overhead = computed(() => {
  const data = usage.value?.overhead;
  const host = data?.host;
  const protocol = data?.protocol_estimated;
  const share = (row) => (token_only.value ? row?.token_share : row?.cost_share);
  const share_text = (row) => (token_only.value
    ? t("占总 token {share}", { share: percent(row?.token_share) })
    : t("占总花费 {cost} · 占总 token {tokens}", { cost: percent(row?.cost_share), tokens: percent(row?.token_share) }));
  const host_cell = { key: "host", label: t("主持编排开销（精确）"), share: host ? share(host) : null,
    value: host ? (token_only.value ? tokens(host.total_tokens) : money(host.cost_usd)) : "—",
    foot: host ? [share_text(host), token_only.value ? t("{count} 次主持人执行", { count: host.requests || 0 })
      : t("{tokens} token · {count} 次主持人执行", { tokens: tokens(host.total_tokens), count: host.requests || 0 })] : [t("当前站点版本尚未提供"), ""] };
  const measured = protocol?.measured_requests || 0;
  const total = protocol?.covered_requests ?? usage.value?.summary?.covered_requests ?? 0;
  const protocol_cell = { key: "protocol", label: t("共议协议与 Skill 开销（估算）"), share: measured ? share(protocol) : null, estimate: true,
    value: measured ? `≈${token_only.value ? tokens(protocol.estimated_replay_tokens) : money(protocol.estimated_cost_usd)}` : "—",
    foot: !protocol ? [t("当前站点版本尚未提供"), ""] : !measured ? [t("待新执行累积：升级前的执行没有记录提示词长度"), ""]
      : [token_only.value ? share_text(protocol) : t("≈{tokens} token 重放 · {share}", { tokens: tokens(protocol.estimated_replay_tokens), share: share_text(protocol) }),
        t("已统计 {measured} / {total} 次执行（{share}）", { measured, total, share: coverage(measured, total) })] };
  return [host_cell, protocol_cell];
});

/** Where the prices came from, shown next to the filters; an unreadable override file is reported, not hidden. */
const pricing = computed(() => {
  const source = usage.value?.summary?.pricing_source || usage.value?.pricing_source;
  if (!source) return null;
  const at = typeof source.cached_at === "number" ? source.cached_at : source.cached_at ? Date.parse(source.cached_at) / 1000 : null;
  const base = at ? t("在线价格表 {time} 更新", { time: format_timestamp(at, props.tz) }) : t("内置价格快照 {date}", { date: source.snapshot_date || "—" });
  const parts = [base, source.has_overrides && t("含本机覆盖"), source.auto_refresh === false && t("自动更新已关闭")].filter(Boolean);
  return { text: parts.join(" · "), error: source.override_error || "" };
});

const fmt_day = (iso, options) => {
  const [year, month, day] = String(iso).split("-").map(Number);
  return new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options }).format(new Date(Date.UTC(year, month - 1, day || 1)));
};
const week_start = (iso) => {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
};
const series = computed(() => usage.value?.series || []);
const grain_disabled = computed(() => ({
  day: "",
  week: series.value.length < MIN_WEEK_DAYS ? t("时间范围不足两周") : "",
  month: new Set(series.value.map((item) => item.day.slice(0, 7))).size < 2 ? t("时间范围不足两个月") : "",
}));
watch(grain_disabled, (reasons) => { if (reasons[grain.value]) grain.value = "day"; });

/** Value of one day's bucket for the current filter, split by software; null when the filter cannot split the trend. */
function day_parts(item) {
  if (chosen_model.value) {
    const row = item.by_model?.[chosen_model.value.model];
    return row ? { [chosen_model.value.adapter]: row } : null;
  }
  const entries = Object.entries(item.by_adapter || {});
  return Object.fromEntries(adapter_filter.value ? entries.filter(([key]) => key === adapter_filter.value) : entries);
}
const trend_supported = computed(() => !chosen_model.value || series.value.some((item) => item.by_model));

/** Buckets for the chart: `{ key, label, title, parts: [{ adapter, value }], total }`, oldest first. */
const buckets = computed(() => {
  if (!trend_supported.value) return [];
  const map = new Map();
  for (const item of series.value) {
    const key = grain.value === "week" ? week_start(item.day) : grain.value === "month" ? item.day.slice(0, 7) : item.day;
    const bucket = map.get(key) || map.set(key, { key, values: {} }).get(key);
    for (const [adapter, row] of Object.entries(day_parts(item) || {})) bucket.values[adapter] = (bucket.values[adapter] || 0) + metric_value(row);
  }
  return [...map.values()].map((bucket) => {
    const parts = adapters.value.map((row) => ({ adapter: row.adapter, value: bucket.values[row.adapter] || 0 })).filter((part) => part.value > 0);
    return { key: bucket.key, label: bucket_label(bucket.key), parts, total: parts.reduce((sum, part) => sum + part.value, 0) };
  });
});
function bucket_label(key) {
  if (grain.value === "month") return fmt_day(key, { year: "numeric", month: "short" });
  const day = fmt_day(key, { month: "numeric", day: "numeric" });
  return grain.value === "week" ? t("{date} 起一周", { date: day }) : day;
}
const peak = computed(() => Math.max(0, ...buckets.value.map((bucket) => bucket.total)));
const axis = computed(() => {
  const count = buckets.value.length;
  if (!count) return [];
  const step = Math.max(1, Math.ceil(count / AXIS_LABELS));
  return buckets.value.map((bucket, index) => ({ index, text: bucket.label })).filter((item) => item.index % step === 0)
    .map((item) => ({ ...item, left: ((item.index + 0.5) / count) * 100 }));
});
const readout = computed(() => {
  const bucket = buckets.value[hovered.value];
  if (!bucket) return "";
  const parts = bucket.parts.map((part) => `${adapter_display_label(part.adapter)} ${metric_text(part.value)}`);
  return t("{when}：合计 {total}", { when: bucket.label, total: metric_text(bucket.total) }) + (parts.length > 1 ? ` · ${parts.join(" · ")}` : "");
});
const chart_empty = computed(() => {
  if (!usage.value) return t("当前站点版本尚未提供用量统计");
  if (!trend_supported.value) return t("按模型筛选时暂不能拆出趋势，可改按软件筛选");
  return peak.value ? "" : t("这段时间没有记录到用量");
});

const DIMENSIONS = computed(() => [
  { value: "adapter", label: t("按软件") }, { value: "model", label: t("按模型") }, { value: "room", label: t("按房间") },
]);
const COLUMNS = computed(() => [
  { key: "name", label: dimension.value === "room" ? t("房间") : dimension.value === "model" ? t("模型") : t("软件") },
  { key: "share", label: t("占比") },
  { key: "requests", label: t("执行"), extra: true },
  { key: "total_tokens", label: t("总 token"), narrow: true },
  { key: "cache_hit_rate", label: t("缓存命中"), extra: true },
  token_only.value ? { key: "output", label: t("输出 token") } : { key: "cost_usd", label: t("等价费用") },
]);
// In the token-only view the cost column shows output tokens and a cost sort falls back to total tokens.
const shown_sort = computed(() => (token_only.value && sort_key.value === "cost_usd" ? "total_tokens" : sort_key.value));
const PRICE_SOURCES = { override: t("本机覆盖"), cache: t("在线价格表"), snapshot: t("内置快照"), unpriced: t("未定价") };

/** Rows of the active table, narrowed by the filters where the row carries the filtered field. */
const table_rows = computed(() => {
  const source = usage.value?.[`by_${dimension.value}`] || [];
  const rows = source.filter((row) => dimension.value === "room"
    || ((!adapter_filter.value || row.adapter === adapter_filter.value) && (!chosen_model.value || dimension.value !== "model" || model_key(row) === model_filter.value)));
  const key = sort_key.value === "share" ? (shown_metric.value === "cost" ? "cost_share" : "token_share") : shown_sort.value;
  return [...rows].sort((a, b) => {
    if (key === "name") return sort_dir.value * row_name(a).localeCompare(row_name(b));
    if (a[key] == null || b[key] == null) return Number(a[key] == null) - Number(b[key] == null);
    return sort_dir.value * (a[key] - b[key]);
  });
});
const visible_rows = computed(() => (show_all.value ? table_rows.value : table_rows.value.slice(0, ROW_PREVIEW)));
watch([dimension, adapter_filter, model_filter], () => { show_all.value = false; });
const table_note = computed(() => {
  if (dimension.value === "room" && filtered.value) return t("按房间的明细不随软件和模型筛选变化。");
  return t("共 {count} 行，点表头排序。", { count: table_rows.value.length });
});

function row_name(row) {
  if (dimension.value === "room") return row.title || row.room_id || "";
  if (dimension.value === "model") return row.model || t("未知模型");
  return adapter_display_label(row.adapter);
}
function row_sub(row) {
  if (dimension.value === "room") return row.folder || t("未分组");
  if (dimension.value === "model") return adapter_display_label(row.adapter);
  return "";
}
const row_share = (row) => (shown_metric.value === "cost" ? row.cost_share : row.token_share);
function row_title(row) {
  const lines = [t("输入 {input} · 缓存读 {read} · 缓存写 {write} · 输出 {output}", {
    input: plain.format(row.input || 0), read: plain.format(row.cache_read || 0), write: plain.format(row.cache_write || 0), output: plain.format(row.output || 0) })];
  if (row.price_source && !token_only.value) lines.push(t("价格来源：{source}", { source: PRICE_SOURCES[row.price_source] || row.price_source }));
  if (row.unpriced_requests && !token_only.value) lines.push(t("{count} 次执行未定价，未计入", { count: row.unpriced_requests }));
  return lines.join("\n");
}
function change_sort(key) {
  sort_dir.value = sort_key.value === key ? -sort_dir.value : key === "name" ? 1 : -1;
  sort_key.value = key;
}
function open_row(row) {
  if (dimension.value === "room" && row.room_id) emit("open-room", row.room_id);
}
</script>

<template>
  <div class="usage">
    <p class="usage-note">{{ t("只统计共议房间里的执行（仅现存房间），不含本机其他窗口的使用；费用按模型 API 刊例价折算，仅供参考，订阅的实际支出以套餐为准。") }}</p>

    <div class="usage-bar">
      <label class="usage-select">
        <span class="sr-only">{{ t("按软件筛选") }}</span>
        <select v-model="adapter_filter" :disabled="!usage">
          <option value="">{{ t("全部软件") }}</option>
          <option v-for="row in adapters" :key="row.adapter" :value="row.adapter">{{ adapter_display_label(row.adapter) }}</option>
        </select>
      </label>
      <label class="usage-select is-wide">
        <span class="sr-only">{{ t("按模型筛选") }}</span>
        <select v-model="model_filter" :disabled="!usage || !model_options.length">
          <option value="">{{ t("全部模型") }}</option>
          <option v-for="item in model_options" :key="item.key" :value="item.key">{{ item.label }}</option>
        </select>
      </label>
      <span class="usage-segmented" role="group" :aria-label="t('费用显示')">
        <button type="button" :aria-pressed="!token_only" @click="set_token_only(false)">{{ t("显示费用") }}</button>
        <button type="button" :aria-pressed="token_only" @click="set_token_only(true)">{{ t("仅看 Token") }}</button>
      </span>
      <span class="usage-pricing" :class="{ 'is-error': pricing?.error && !token_only, 'is-off': token_only }" :title="pricing?.error ? t('本机价格覆盖文件有误，已忽略：{error}', { error: pricing.error }) : pricing?.text">
        <UIcon :name="pricing?.error ? 'i-lucide-triangle-alert' : 'i-lucide-tag'" />
        <span>{{ pricing ? (pricing.error ? t("本机价格覆盖文件有误，已忽略") : pricing.text) : t("价格表未知") }}</span>
      </span>
    </div>

    <div class="usage-cards">
      <article v-for="card in cards" :key="card.key" class="usage-card">
        <span class="usage-card-label">{{ card.label }}</span>
        <strong class="usage-card-value" :title="card.title">{{ card.value }}</strong>
        <span class="usage-card-foot">
          <span v-for="(line, index) in card.foot" :key="index" :class="{ 'is-warn': card.warn && index === 1 }">{{ line }}</span>
        </span>
      </article>
    </div>

    <div class="usage-overhead">
      <div class="usage-overhead-head">
        <strong>{{ t("共议机制开销") }}</strong>
        <span class="usage-dim">{{ filtered ? t("全部房间合计，不随筛选变化") : t("精确项来自记录的用量，估算项按提示词长度折算") }}</span>
      </div>
      <div class="usage-overhead-cells">
        <article v-for="cell in overhead" :key="cell.key" class="usage-overhead-cell" :class="{ 'is-estimate': cell.estimate }">
          <span class="usage-card-label">{{ cell.label }}</span>
          <span class="usage-overhead-value">
            <strong>{{ cell.value }}</strong>
            <span class="usage-meter" aria-hidden="true"><i :style="{ width: `${Math.min(1, cell.share || 0) * 100}%` }" /></span>
          </span>
          <span class="usage-card-foot"><span v-for="(line, index) in cell.foot" :key="index" :title="line || undefined">{{ line }}</span></span>
        </article>
      </div>
    </div>

    <div class="usage-chart">
      <div class="usage-chart-head">
        <span class="usage-legend">
          <span v-for="row in adapters" :key="row.adapter" :class="{ 'is-off': adapter_filter && adapter_filter !== row.adapter }">
            <i class="usage-swatch" :class="slot_of.get(row.adapter)" />{{ adapter_display_label(row.adapter) }}
          </span>
        </span>
        <span class="usage-switches">
          <span class="usage-segmented" role="group" :aria-label="t('趋势指标')">
            <button type="button" :aria-pressed="shown_metric === 'cost'" :disabled="token_only" :title="token_only ? t('已切换为仅看 Token') : undefined" @click="metric = 'cost'">{{ t("费用") }}</button>
            <button type="button" :aria-pressed="shown_metric === 'tokens'" @click="metric = 'tokens'">{{ t("Token") }}</button>
          </span>
          <span class="usage-segmented" role="group" :aria-label="t('趋势粒度')">
            <button v-for="item in [{ value: 'day', label: t('按日') }, { value: 'week', label: t('按周') }, { value: 'month', label: t('按月') }]" :key="item.value"
                    type="button" :aria-pressed="grain === item.value" :disabled="Boolean(grain_disabled[item.value])"
                    :title="grain_disabled[item.value] || undefined" @click="grain = item.value">{{ item.label }}</button>
          </span>
        </span>
      </div>
      <p class="usage-readout">{{ readout || (peak ? t("最高 {value}", { value: metric_text(peak) }) : "") }}</p>
      <div class="usage-plot" :class="{ 'is-empty': chart_empty }" @pointerleave="hovered = -1">
        <template v-if="!chart_empty">
          <div v-for="(bucket, index) in buckets" :key="bucket.key" class="usage-column" :class="{ 'is-hover': hovered === index }"
               :aria-label="bucket.label" @pointerenter="hovered = index" @click="hovered = index">
            <div class="usage-stack" :style="{ height: `${(bucket.total / peak) * 100}%` }">
              <i v-for="part in bucket.parts" :key="part.adapter" :class="slot_of.get(part.adapter)" :style="{ flexGrow: part.value }" />
            </div>
          </div>
          <span v-for="label in axis" :key="label.index" class="usage-axis-label" :style="{ left: `${label.left}%` }">{{ label.text }}</span>
        </template>
        <span v-else>{{ chart_empty }}</span>
      </div>
    </div>

    <div class="usage-table-head">
      <span class="usage-segmented" role="group" :aria-label="t('明细维度')">
        <button v-for="item in DIMENSIONS" :key="item.value" type="button" :aria-pressed="dimension === item.value" @click="dimension = item.value">{{ item.label }}</button>
      </span>
      <span class="usage-dim">{{ table_note }}</span>
    </div>
    <div class="usage-table">
      <div class="usage-grid usage-labels">
        <button v-for="column in COLUMNS" :key="column.key" type="button" :class="{ extra: column.extra, 'narrow-hide': column.narrow, num: !['name', 'share'].includes(column.key) }" @click="change_sort(column.key)">
          {{ column.label }}{{ shown_sort === column.key ? (sort_dir > 0 ? " ↑" : " ↓") : "" }}
        </button>
      </div>
      <p v-if="!visible_rows.length" class="usage-dim usage-empty">{{ usage ? t("这段时间没有记录到用量") : t("当前站点版本尚未提供用量统计") }}</p>
      <div v-for="row in visible_rows" :key="row.room_id || model_key(row)" class="usage-grid" :title="row_title(row)">
        <component :is="dimension === 'room' ? 'button' : 'span'" class="usage-name" :type="dimension === 'room' ? 'button' : undefined" @click="open_row(row)">
          <i v-if="dimension !== 'room'" class="usage-swatch" :class="slot_of.get(row.adapter)" />
          <span class="usage-name-text">{{ row_name(row) }}<small v-if="row_sub(row)">{{ row_sub(row) }}</small></span>
          <UIcon v-if="dimension === 'room'" name="i-lucide-arrow-up-right" class="usage-jump" />
        </component>
        <span class="usage-share"><span class="usage-meter"><i :style="{ width: `${(row_share(row) || 0) * 100}%` }" /></span><span class="num">{{ percent(row_share(row)) }}</span></span>
        <span class="num extra">{{ row.covered_requests ?? 0 }} / {{ row.requests ?? 0 }}</span>
        <span class="num narrow-hide">{{ tokens(row.total_tokens) }}</span>
        <span class="num extra">{{ percent(row.cache_hit_rate) }}</span>
        <span v-if="token_only" class="num">{{ tokens(row.output) }}</span>
        <span v-else class="num" :class="{ 'usage-dim': row.price_source === 'unpriced' }">
          {{ row.price_source === "unpriced" ? t("未定价") : money(row.cost_usd) }}<UIcon v-if="row.unpriced_requests && row.price_source !== 'unpriced'" name="i-lucide-circle-alert" class="usage-unpriced" />
        </span>
      </div>
      <button v-if="table_rows.length > ROW_PREVIEW" type="button" class="usage-more" @click="show_all = !show_all">
        {{ show_all ? t("收起") : t("其余 {count} 行", { count: table_rows.length - ROW_PREVIEW }) }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.usage { display: grid; gap: 12px; min-width: 0; container-type: inline-size; font-size: 12.5px; }
.usage .slot-1 { background: var(--viz-1); } .usage .slot-2 { background: var(--viz-2); } .usage .slot-3 { background: var(--viz-3); }
.usage .slot-4 { background: var(--viz-4); } .usage .slot-5 { background: var(--viz-5); } .usage .slot-6 { background: var(--viz-6); }
.usage .slot-other { background: var(--viz-other); }
.usage-note { margin: -4px 0 0 21px; font-size: 12px; line-height: 1.55; color: var(--ui-text-dimmed); }
.usage-dim { color: var(--ui-text-dimmed); }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.usage-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.usage-select select { inline-size: 150px; block-size: 30px; padding: 0 8px; border: 1px solid var(--ui-border-muted); border-radius: 8px; background: var(--ui-bg-elevated); color: var(--ui-text); font-size: 12.5px; text-overflow: ellipsis; }
.usage-select.is-wide select { inline-size: 220px; }
.usage-select select:disabled { opacity: .55; }
.usage-pricing { display: inline-flex; align-items: center; gap: 5px; min-width: 0; margin-left: auto; color: var(--ui-text-dimmed); font-size: 12px; }
.usage-pricing > span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.usage-pricing.is-error { color: var(--ui-warning); }
.usage-pricing.is-off { opacity: .5; }
.usage-overhead { display: grid; gap: 8px; border: 1px solid var(--ui-border-muted); border-radius: 12px; background: var(--ui-bg-elevated); padding: 12px 16px; }
.usage-overhead-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; font-size: 12px; }
.usage-overhead-head strong { font-size: 13px; font-weight: 600; color: var(--ui-text-highlighted); }
.usage-overhead-cells { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.usage-overhead-cell { display: grid; align-content: start; gap: 4px; min-width: 0; }
.usage-overhead-cell + .usage-overhead-cell { padding-left: 16px; border-left: 1px solid var(--ui-border-muted); }
.usage-overhead-value { display: flex; align-items: center; gap: 10px; min-width: 0; }
.usage-overhead-value strong { flex: none; font-size: 20px; line-height: 1.2; font-weight: 700; color: var(--ui-text-highlighted); font-variant-numeric: tabular-nums; }
.usage-overhead-value .usage-meter { max-width: 160px; }
.usage-overhead-cell.is-estimate .usage-meter > i { background: repeating-linear-gradient(135deg, var(--viz-other) 0 4px, transparent 4px 7px); }
.usage-cards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); border: 1px solid var(--ui-border-muted); border-radius: 14px; background: var(--ui-bg-elevated); overflow: hidden; }
.usage-card { display: grid; align-content: start; gap: 4px; padding: 14px 18px 12px; min-width: 0; }
.usage-card + .usage-card { border-left: 1px solid var(--ui-border-muted); }
.usage-card-label { font-size: 12px; font-weight: 500; color: var(--ui-text-muted); }
.usage-card-value { font-size: 26px; line-height: 1.1; font-weight: 700; letter-spacing: -.02em; color: var(--ui-text-highlighted); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.usage-card-foot { display: grid; grid-auto-rows: 16px; gap: 2px; block-size: 34px; font-size: 12px; line-height: 16px; color: var(--ui-text-dimmed); font-variant-numeric: tabular-nums; }
.usage-card-foot > span { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.usage-card-foot .is-warn { color: var(--ui-warning); }
.usage-chart { border: 1px solid var(--ui-border-muted); border-radius: 12px; background: var(--ui-bg-elevated); padding: 14px 16px 26px; }
.usage-chart-head, .usage-table-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
.usage-legend { display: flex; flex-wrap: wrap; gap: 4px 12px; min-width: 0; color: var(--ui-text-muted); font-size: 12px; }
.usage-legend > span { display: inline-flex; align-items: center; gap: 5px; }
.usage-legend .is-off { opacity: .4; }
.usage-swatch { display: inline-block; flex: none; width: 9px; height: 9px; border-radius: 3px; }
.usage-switches { display: inline-flex; flex-wrap: wrap; gap: 6px; }
.usage-segmented { display: inline-flex; padding: 2px; border: 1px solid var(--ui-border-muted); border-radius: 8px; background: var(--ui-bg-muted); }
.usage-segmented button { padding: 3px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--ui-text-muted); font-size: 12px; line-height: 20px; white-space: nowrap; cursor: pointer; }
.usage-segmented button:hover:not(:disabled) { color: var(--ui-text-highlighted); }
.usage-segmented button:disabled { opacity: .45; cursor: not-allowed; }
.usage-segmented button[aria-pressed="true"] { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); box-shadow: 0 1px 2px #0000001f, 0 0 0 1px var(--ui-border-muted); }
.usage-readout { block-size: 18px; margin: 8px 0 4px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--ui-text-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.usage-plot { position: relative; display: flex; align-items: flex-end; gap: 2px; block-size: 160px; border-bottom: 1px solid var(--ui-border-muted); }
.usage-plot.is-empty { align-items: center; justify-content: center; color: var(--ui-text-dimmed); }
.usage-column { display: flex; flex: 1 1 0; min-width: 1px; height: 100%; align-items: flex-end; cursor: default; }
.usage-column.is-hover { background: var(--ui-bg-muted); }
.usage-stack { display: flex; flex-direction: column-reverse; width: 100%; min-height: 1px; border-radius: 3px 3px 0 0; overflow: hidden; }
.usage-stack > i { display: block; min-height: 1px; flex-basis: 0; }
.usage-axis-label { position: absolute; top: calc(100% + 5px); transform: translateX(-50%); color: var(--ui-text-dimmed); font-size: 11px; white-space: nowrap; pointer-events: none; }
.usage-table { min-width: 0; border-top: 1px solid var(--ui-border-muted); }
.usage-grid { display: grid; grid-template-columns: minmax(120px, 1.8fr) minmax(90px, 1.1fr) minmax(64px, .7fr) minmax(64px, .7fr) minmax(56px, .6fr) minmax(72px, .8fr); align-items: center; gap: 8px; padding: 6px 3px; border-bottom: 1px solid var(--ui-border-muted); }
.usage-labels { color: var(--ui-text-muted); font-size: 12px; }
.usage-labels button { min-width: 0; text-align: left; cursor: pointer; overflow-wrap: anywhere; }
.usage-labels button.num { text-align: right; }
.usage-name { display: flex; align-items: center; gap: 6px; min-width: 0; text-align: left; }
button.usage-name { cursor: pointer; text-decoration: none; }
button.usage-name:hover .usage-name-text { text-decoration: underline; }
.usage-name-text { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.usage-name-text small { display: block; overflow: hidden; text-overflow: ellipsis; color: var(--ui-text-dimmed); font-size: 11px; }
.usage-jump { flex: none; width: 13px; height: 13px; color: var(--ui-text-dimmed); }
.usage-share { display: flex; align-items: center; gap: 6px; min-width: 0; }
.usage-meter { flex: 1; height: 6px; border-radius: 3px; background: var(--ui-bg-accented); overflow: hidden; }
.usage-meter > i { display: block; height: 100%; background: var(--channel-accent, var(--viz-1)); }
.usage-share .num { flex: none; min-width: 44px; }
.usage-unpriced { display: inline-block; width: 12px; height: 12px; margin-left: 3px; vertical-align: -1px; color: var(--ui-warning); }
.usage-empty { margin: 10px 3px; }
.usage-more { margin-top: 6px; padding: 4px 3px; color: var(--ui-text-muted); font-size: 12px; cursor: pointer; }
.usage-more:hover { color: var(--ui-text-highlighted); }
@container (max-width: 620px) {
  .usage-cards { grid-template-columns: 1fr; }
  .usage-card + .usage-card { border-left: 0; border-top: 1px solid var(--ui-border-muted); }
  .usage-pricing { flex: 1 1 0; margin-left: 0; }
  .usage-overhead-cells { grid-template-columns: 1fr; gap: 10px; }
  /* The filtered and unfiltered notes differ in length; two reserved lines keep the cells below in place. */
  .usage-overhead-head > span { min-block-size: 32px; line-height: 16px; }
  .usage-overhead-cell + .usage-overhead-cell { padding: 10px 0 0; border-left: 0; border-top: 1px solid var(--ui-border-muted); }
  .usage-select, .usage-select.is-wide { flex: 1 1 calc(50% - 4px); min-width: 0; }
  .usage-select select, .usage-select.is-wide select { inline-size: 100%; }
  .usage-grid { grid-template-columns: minmax(0, 1.6fr) minmax(70px, 1fr) minmax(54px, .7fr) minmax(64px, .8fr); }
  .usage .extra { display: none; }
}
@container (max-width: 440px) {
  .usage-grid { grid-template-columns: minmax(0, 1.6fr) minmax(80px, 1fr) minmax(64px, .8fr); }
  .usage .narrow-hide { display: none; }
}
</style>
