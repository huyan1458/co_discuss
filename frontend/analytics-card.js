// Project labels are real folder names unless the preview requests ranked aliases.
/** Layout adapted from ai-wrapped (MIT, Copyright 2026 Albert-Lsk). See docs/THIRD_PARTY_NOTICES.md. */
import archivo from "./analytics-fonts/archivo-black.woff2?inline";
import jetbrains from "./analytics-fonts/jetbrains-mono.woff2?inline";
import { format_duration, format_report_range } from "./analytics-state.js";
import { t } from "./i18n.js";

const WIDTH = 1080;
const SCALE = 2;
const INK = "#0e0e0e",
  PAPER = "#f3ecdf",
  ORANGE = "#ff7a1a",
  BLUE = "#3b62b5";
const PANEL = "#262626",
  GREEN = "#9be36b",
  MUTED = "#8a8578",
  CREAM = "#efe4cf";
const SANS = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';
const NUM = '"Archivo Black",' + SANS,
  MONO = '"JetBrains Mono",' + SANS;
let fonts;

/** Resolve only after both bundled faces are usable, and allow retry after a load error. */
export function load_analytics_fonts() {
  return (fonts ||= Promise.all(
    [
      ["Archivo Black", archivo, "400"],
      ["JetBrains Mono", jetbrains, "700"],
    ].map(async ([family, url, weight]) => {
      const face = await new FontFace(family, `url("${url}")`, { weight }).load();
      document.fonts.add(face);
    }),
  ).catch(() => {
    fonts = null;
    throw new Error(t("分享图字体加载失败"));
  }));
}

function painter(ctx) {
  function rect(x, y, w, h, color, r = 30) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  }
  function text(value, x, y, width, size, color = INK, family = SANS, weight = 700, spacing = 0) {
    ctx.fillStyle = color;
    ctx.font = `${family === NUM ? 400 : weight} ${size}px ${family}`;
    ctx.letterSpacing = spacing + "px";
    ctx.fillText(String(value), x, y, width);
  }
  const label = (value, x, y, width, color = INK) => text(value, x, y, width, 22, color, MONO, 700, 1.76);
  const number = (value, x, y, width, size, color = INK) =>
    text(value, x, y, width, size, color, NUM, 400, -0.02 * size);
  function pill(value, [x, y, width, height], size, background, foreground) {
    rect(x, y, width, height, background, height / 2);
    ctx.save();
    ctx.font = `700 ${size}px ${SANS}`;
    ctx.letterSpacing = "0px";
    ctx.textBaseline = "alphabetic";
    const metrics = ctx.measureText(value);
    const baseline = y + (height + metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2;
    text(value, x + 18, baseline, width - 36, size, foreground);
    ctx.restore();
  }
  function rank_name(value, y) {
    ctx.font = `400 27px ${SANS}`;
    ctx.letterSpacing = "0px";
    const width = 640;
    if (ctx.measureText(value).width > width) {
      const chars = Array.from(value);
      let low = 0, high = chars.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (ctx.measureText(chars.slice(0, mid).join("") + "…").width <= width) low = mid;
        else high = mid - 1;
      }
      value = chars.slice(0, low).join("") + "…";
    }
    text(value, 120, y, width, 27, PAPER, SANS, 400);
  }
  function rank_value(value, y) {
    ctx.textAlign = "right";
    text(value, 1004, y, 235, 22, PAPER, MONO);
    ctx.textAlign = "left";
  }
  return { rect, text, label, number, pill, rank_name, rank_value };
}

function max_bins(values, limit) {
  const bins = Array(Math.min(values.length, limit)).fill(0);
  values.forEach((v, i) => {
    const b = Math.floor((i * bins.length) / values.length);
    bins[b] = Math.max(bins[b], v);
  });
  return bins;
}

function bars(p, values, rect, colors, gap) {
  if (!values.length) return;
  const [x, y, width, height] = rect;
  const step = (width + gap) / values.length,
    max = Math.max(1, ...values);
  values.forEach((n, i) => {
    const h = (n / max) * height;
    if (h) p.rect(x + i * step, y + height - h, step - gap, h, n === max ? colors[1] : colors[0], [5, 5, 0, 0]);
  });
  p.rect(x, y + height, width, 1, colors[0], 0);
}

function header(p, heading, range) {
  p.rect(44, 44, 200, 200, ORANGE, 28);
  [62, 112, 84].forEach((h, i) => p.rect(86 + i * 43, 201 - h, 24, h, INK, 9));
  p.text(heading, 272, 44, 760, 92, PAPER, SANS, 900);
  p.text("CoDiscuss", 272, 157, 190, 28, PAPER);
  p.pill(t("AI 协作报告"), [453, 152, 260, 43], 22, PAPER, INK);
  p.label(format_report_range(range), 272, 214, 760, MUTED);
}

function main_cards(p, report, days) {
  const tm = report.time || {},
    peak = tm.peak || {},
    totals = report.share_totals;
  p.rect(44, 272, 574, 486, ORANGE);
  p.rect(640, 272, 396, 486, BLUE);
  p.label(t("累计工作（小时）"), 76, 304, 510);
  const hours = (tm.execution_seconds || 0) / 3600;
  p.number(hours >= 10 ? Math.round(hours).toLocaleString() : hours.toFixed(1), 76, 345, 510, 150);
  if (tm.active_seconds != null)
    p.text(t("实际运行 {duration}", { duration: format_duration(tm.active_seconds) }), 76, 512, 510, 24);
  const groups = new Map();
  for (const day of days) {
    const key = days.length > 12 ? day.date.slice(0, 7) : day.date;
    groups.set(key, (groups.get(key) || 0) + day.initiated);
  }
  const groupsList = [...groups];
  const stride = Math.max(1, Math.ceil(groupsList.length / 12));
  const sums = [];
  groupsList.forEach(([, count], i) => {
    const b = Math.floor(i / stride);
    sums[b] = (sums[b] || 0) + count;
  });
  p.text(t("发起任务"), 76, 548, 510, 19);
  bars(p, sums, [76, 581, 510, 120], ["#b45911", INK], 8);
  if (days.length) {
    p.text(days[0].date, 76, 710, 230, 16, INK, MONO);
    p.text(days.at(-1).date, 400, 710, 185, 16, INK, MONO);
  }
  p.label(t("并发专家峰值"), 672, 304, 332, PAPER);
  p.number(peak.members || 0, 672, 345, 332, 170, PAPER);
  p.text(t("同时在跑的专家"), 672, 533, 332, 34, PAPER);
  p.text(t("房间并发峰值 {count}", { count: peak.rooms || 0 }), 672, 595, 332, 24, PAPER);
  const overview = report.overview || {};
  const brakes = { stops: 0, withdrawals: 0, rewinds: 0, ...report.time?.corrections };
  const cards = [
    [t("发起任务"), overview.initiated || 0, t("所选时段内"), CREAM],
    [t("刹车"), brakes.stops + brakes.withdrawals + brakes.rewinds, t("停止 {stops} · 撤回 {withdrawals} · 回退 {rewinds}", brakes), GREEN],
    [t("交付文件与站点"), totals?.files_and_sites ?? "—", t("现存房间（含归档）"), PAPER],
  ];
  cards.forEach(([label, v, note, color], i) => {
    const x = 44 + i * 338;
    p.rect(x, 780, 316, 256, color);
    p.label(label, x + 32, 812, 252);
    p.number(v.toLocaleString(), x + 32, 855, 252, i === 2 ? 80 : 96);
    p.text(note, x + 32, 977, 252, 24);
  });
}

function distribution(p, report) {
  const values = max_bins(report.time?.concurrency?.points || [], 24);
  p.rect(44, 1058, 992, 367, PANEL);
  p.label(t("同时在运行的专家数"), 76, 1092, 928, MUTED);
  p.number(report.time?.peak?.members || 0, 76, 1135, 485, 110, PAPER);
  p.text(t("并发专家峰值"), 560, 1186, 444, 26, PAPER);
  bars(p, values, [76, 1255, 928, 110], ["#707070", PAPER], 5);
  p.text(t("时段开始"), 76, 1374, 360, 16, MUTED, MONO);
  p.text(t("时段结束"), 823, 1374, 181, 16, MUTED, MONO);
}

function summary_cards(p, report) {
  const o = report.overview || {},
    totals = report.share_totals;
  p.rect(44, 1447, 539, 553, PAPER);
  p.label(t("已结束任务"), 76, 1482, 475);
  p.text(t("{count} 个任务已结束", { count: (o.ended || 0).toLocaleString() }), 76, 1544, 475, 64, INK, SANS, 900);
  p.text(t("所选时段内"), 76, 1640, 475, 24);
  p.label(t("任务跟进"), 76, 1738, 475, MUTED);
  const notes = [
    t("失败 {count} 次", { count: report.failures?.failures || 0 }),
    t("没人处理 {count} 次", { count: report.failures?.unhandled || 0 }),
  ];
  notes.forEach((note, i) => {
    p.pill(note, [76, 1790 + 62 * i, 380, 48], 24, INK, PAPER);
  });
  [
    [1447, 253, ORANGE, INK, t("调度运行次数"), totals?.executions],
    [1722, 278, BLUE, PAPER, t("参战专家席位"), totals?.seats],
  ].forEach(([y, h, bg, fg, title, n]) => {
    p.rect(605, y, 431, h, bg);
    p.label(title, 635, y + 25, 371, fg);
    p.number(n?.toLocaleString() ?? "—", 635, y + 79, 371, 72, fg);
    p.text(t("现存房间（含归档）"), 635, y + 183, 371, 24, fg);
  });
}

function rank(p, rows, y, title, color) {
  const height = rows.length ? 96 + rows.length * 67.4 : 164;
  p.rect(44, y, 992, height, PANEL);
  p.label(title, 76, y + 32, 928, MUTED);
  if (!rows.length) p.text(t("暂无样本"), 120, y + 88, 800, 27, PAPER);
  rows.forEach(([name, count, display], i) => {
    const top = y + 75 + i * 67.4;
    p.text(String(i + 1).padStart(2, "0"), 76, top + 8, 40, 22, MUTED, MONO);
    p.rank_name(name, top);
    p.rect(120, top + 43, (800 * count) / rows[0][1], 14, color, 7);
    p.rank_value(display ?? count.toLocaleString(), top + 6);
  });
  return y + height;
}

function heat(p, report, y) {
  const days = report.overview?.daily || [];
  const short = days.length <= 42;
  p.label(short ? t("分时并发热力图") : t("每日发起任务"), 44, y, 992, MUTED);
  const stride = Math.max(1, Math.ceil(days.length / 301));
  const values = [];
  days.forEach((day, i) => {
    const b = Math.floor(i / stride);
    values[b] = (values[b] || 0) + day.initiated;
  });
  const cells = short ? max_bins(report.time?.concurrency?.points || [], 301) : values;
  const peak = Math.max(1, ...cells);
  const colors = ["#1d241a", "#31572a", "#4d8739", "#77bd50", GREEN];
  for (let i = 0; i < 301; i++) {
    const v = cells[i];
    p.rect(
      44 + Math.floor(i / 7) * 23.1,
      y + 40 + (i % 7) * 23.1,
      19.1,
      19.1,
      v == null ? "#171717" : colors[Math.ceil((v / peak) * 4)],
      4,
    );
  }
  p.text(
    short ? t("按时间排列，颜色越亮并发越高") : t("每格 {days} 天，颜色越亮任务越多", { days: stride }),
    44,
    y + 211,
    992,
    19,
    MUTED,
  );
  return y + 249;
}

function render(ctx, report, heading, scope, projects) {
  const p = painter(ctx),
    days = report.overview?.daily || [];
  ctx.textBaseline = "top";
  header(p, heading, report.range);
  main_cards(p, report, days);
  distribution(p, report);
  summary_cards(p, report);
  const models = new Map();
  for (const row of report.models || [])
    if (row.model && row.executions > 0) models.set(row.model, (models.get(row.model) || 0) + row.executions);
  let y = rank(p, projects, 2022, t("项目 · 按累计工时"), ORANGE);
  y = rank(p, [...models].sort((a, b) => b[1] - a[1]).slice(0, 5), y + 22, t("运行最多的模型"), BLUE);
  y = heat(p, report, y + 28);
  p.text(scope, 44, y, 690, 22, MUTED);
  p.text("CoDiscuss", 790, y, 245, 28, PAPER, MONO);
  return Math.ceil(y + 56);
}

/** Render a 1080 logical pixel poster after load_analytics_fonts resolves. */
export function draw_analytics_card(canvas, report, heading, scope, projects = []) {
  const height = render(canvas.getContext("2d"), report, heading, scope, projects);
  canvas.width = WIDTH * SCALE;
  canvas.height = height * SCALE;
  const ctx = canvas.getContext("2d");
  ctx.scale(SCALE, SCALE);
  ctx.fillStyle = INK;
  ctx.fillRect(0, 0, WIDTH, height);
  render(ctx, report, heading, scope, projects);
  return canvas;
}

/** Encode the finished local card. */
export function analytics_card_blob(canvas) {
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error(t("生成分享图失败")))), "image/png"),
  );
}
