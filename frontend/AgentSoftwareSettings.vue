<script>
// Last answer of the local service, kept for the whole page session so reopening Settings shows it at once.
let cached_snapshot = null;
// The update job whose result was already announced, so reopening Settings does not announce it again.
let announced_job = "";
</script>

<script setup>
/**
 * Settings → AI 软件: the AI software this computer supports, as the local service reports it (`agent-software`):
 * whether each is installed and runs, its version, the latest published one, and an update for command-line software
 * installed through npm. The same list works from a paired device, as the service answers through the relay.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref } from "vue";
import { create_latest_guard } from "./latest-guard.js";
import ConfirmDialog from "./ConfirmDialog.vue";
import { t } from "./i18n.js";

const { bridge } = inject("discussion");
const reads = create_latest_guard();
const snapshot = ref(cached_snapshot);
const selected_id = ref("");
const loading = ref(!cached_snapshot);
const unavailable = ref("");
// Per-action flags, so one running update does not block reading or another row.
const refreshing = ref(false);
const POLL_MS = 3000;
let poll_timer = 0;
let seen_running = false;
const confirm = ref({ open: false, ids: [], all: false });
const starting = ref(false);

// The ids an update job is working on (it runs in its own process, so it also shows after the page is reopened).
const updating = computed(() => new Set(snapshot.value?.job?.status === "running" ? snapshot.value.job.ids : []));
const items = computed(() => snapshot.value?.items || []);
const selected = computed(() => items.value.find((item) => item.id === selected_id.value) || items.value[0] || null);
// A phone has no room for a side panel: there the details open under the tapped row and a second tap closes them (#37283).
// The desktop always shows the selected one's details on the right and ignores this.
const expanded = ref(false);
const selected_index = computed(() => Math.max(0, items.value.indexOf(selected.value)));
function choose(item) {
  expanded.value = selected.value?.id === item.id ? !expanded.value : true;
  selected_id.value = item.id;
}
const can_update = computed(() => snapshot.value?.can_update !== false);

const SOURCE_LABELS = {
  npm_global: () => t("npm 全局安装"),
  standalone: () => t("独立安装"),
  custom: () => t("自定义路径"),
  desktop_app: () => t("桌面应用"),
  none: () => "",
};

const TIERS = {
  T0: { name: () => t("T0 旗舰"), summary: () => t("完整房间体验，插话、打断、终止、会话回退与分叉、四档权限都可用。") },
  T1: { name: () => t("T1 协作"), summary: () => t("可作主力日常成员，支持私聊、会话续接和分级项目权限。") },
  T2: { name: () => t("T2 基础"), summary: () => t("能进房干活、能停、能续接，权限与高级功能较少。") },
};
const tier_name = (item) => TIERS[item.tier]?.name() || "";
const tier_summary = (item) => TIERS[item.tier]?.summary() || "";

function source_text(item) {
  if (item.source === "desktop_bundled") {
    return item.desktop_label ? t("随 {name} 内置", { name: item.desktop_label }) : t("随桌面版内置");
  }
  return (SOURCE_LABELS[item.source] || SOURCE_LABELS.none)();
}
function status_text(item) {
  if (item.status === "not_installed") return t("未安装");
  if (item.status === "error") return t("无法运行");
  return t("正常");
}
/**
 * Why this computer cannot update the row now, or "" when it can. The one test behind the row's "可更新", the update
 * count and the update buttons: the local service only runs npm global installs, so a newer version of software that
 * updates itself (or comes with a desktop app) is shown in the versions but is not counted as updatable.
 */
function update_blocker(item) {
  if (!can_update.value) return t("托管账号不能更新本机软件");
  if (item.status === "not_installed") return t("尚未安装");
  if (item.source === "desktop_bundled") return t("随桌面版更新");
  if (item.kind === "app" || item.source === "desktop_app") return t("桌面应用请在软件内更新");
  if (!item.update_method) return t("不是 npm 全局安装，请用原安装方式更新");
  if (!item.has_update) return t("已是最新版本");
  return "";
}
const updatable = computed(() => items.value.filter((item) => item.status === "ok" && !update_blocker(item)));
/** The state column: an update in progress or available outranks the plain status. */
function row_state(item) {
  if (updating.value.has(item.id)) return { key: "update", text: t("更新中…") };
  if (item.status === "ok" && !update_blocker(item)) return { key: "update", text: t("可更新") };
  return { key: item.status, text: status_text(item) };
}

/** One short sentence per failure code; the installer's own output stays in the local log. */
const FAILURE_TEXTS = {
  busy: () => t("有成员正在执行，请稍后再更新"),
  desktop_bundled: () => t("随桌面版更新"),
  original_installer: () => t("请用原来的安装方式更新"),
  no_npm: () => t("找不到 npm"),
  version_unchanged: () => t("更新后版本没变"),
  failed: () => t("更新失败"),
};

/** Announce a finished update job once, and keep reading while one is running. */
function follow_job(job) {
  clearTimeout(poll_timer);
  if (job?.status === "running") {
    seen_running = true;
    poll_timer = setTimeout(() => load(), POLL_MS);
    return;
  }
  if (!job || job.id === announced_job) return;
  announced_job = job.id;
  if (!seen_running) return;
  seen_running = false;
  const failed = (job.updated || []).filter((entry) => !entry.ok);
  for (const entry of failed) bridge.notify("error", `${entry.label}: ${FAILURE_TEXTS[entry.reason]?.() || FAILURE_TEXTS.failed()}`);
  const done = (job.updated || []).filter((entry) => entry.ok);
  if (done.length) bridge.notify("info", done.map((entry) => t("{label} 已更新：{before} → {after}",
    { label: entry.label, before: entry.before_version || "?", after: entry.after_version || "?" })).join("；"));
  else if (!failed.length) bridge.notify("info", t("没有需要更新的软件"));
}

function apply(result) {
  snapshot.value = cached_snapshot = result;
  follow_job(result.job);
  if (!selected_id.value || !result.items.some((item) => item.id === selected_id.value)) selected_id.value = result.items[0]?.id || "";
}

async function load(action = "") {
  const ticket = reads.next();
  try {
    const result = await bridge.local_request("agent-software", action ? { action } : {});
    if (reads.is_current(ticket)) { apply(result); unavailable.value = ""; }
    return true;
  } catch (error) {
    // A shown list stays; only an empty page reports why.
    if (!snapshot.value) unavailable.value = error.message;
    else if (action) bridge.notify("error", error.message);
    return false;
  } finally { if (reads.is_current(ticket)) loading.value = false; }
}

async function recheck() {
  if (refreshing.value) return;
  refreshing.value = true;
  try { await load("refresh"); }
  finally { refreshing.value = false; }
}

function ask_update(ids, all = false) {
  if (!ids.length && !all) return;
  confirm.value = { open: true, ids, all };
}

async function run_update() {
  const { ids, all } = confirm.value;
  starting.value = true;
  try {
    reads.invalidate();
    seen_running = true;
    apply(await bridge.local_request("agent-software", all ? { action: "update", all: true } : { action: "update", id: ids[0] }));
  } catch (error) {
    seen_running = false;
    bridge.notify("error", error.message);
    load();
  } finally { starting.value = false; }
}

onMounted(() => { load(); });
onBeforeUnmount(() => clearTimeout(poll_timer));
</script>

<template>
  <section class="agent-software">
    <p v-if="unavailable" class="fine-print">{{ t("需连接本机服务") }}：{{ unavailable }}</p>
    <!-- On a phone the list and rows boxes dissolve (display: contents) so the details can sit, by flex order, right under
         the selected row. -->
    <div v-else class="agent-software-body">
      <div class="agent-software-list">
        <!-- Whole-list actions sit on the list's own header; the row's own action sits on its detail card. -->
        <div class="agent-software-head">
          <span>{{ t("名称") }}</span>
          <div class="agent-software-tools">
            <UButton icon="i-lucide-refresh-cw" color="neutral" variant="ghost" size="xs" :aria-label="t('重新检测')" :title="t('重新检测')" :loading="refreshing" @click="recheck" />
            <span :title="!can_update ? t('托管账号不能更新本机软件') : !updatable.length ? t('没有可更新的软件') : ''">
              <UButton icon="i-lucide-download" :label="updatable.length ? t('全部更新 ({count})', { count: updatable.length }) : t('全部更新')" color="neutral" variant="outline" size="xs"
                :disabled="!can_update || !updatable.length || updating.size > 0 || starting" @click="ask_update([], true)" />
            </span>
          </div>
        </div>
        <div role="listbox" :aria-label="t('AI 软件')" class="agent-software-rows">
          <div v-if="loading" v-for="index in 6" :key="index" class="agent-software-row is-skeleton" aria-hidden="true"></div>
          <button v-for="(item, index) in items" :key="item.id" type="button" role="option" class="agent-software-row" :style="{ order: index * 2 + 2 }"
            :class="{ 'is-selected': selected?.id === item.id, 'is-missing': item.status === 'not_installed', 'is-open': expanded && selected?.id === item.id }" :aria-selected="selected?.id === item.id" @click="choose(item)">
            <span class="agent-software-name">{{ item.label }}</span>
            <span><span v-if="item.tier" class="agent-software-tier" :data-tier="item.tier" :title="tier_summary(item)">{{ tier_name(item) }}</span></span>
            <span class="agent-software-state" :data-status="row_state(item).key">{{ row_state(item).text }}</span>
          </button>
        </div>
      </div>
      <div class="agent-software-detail" :class="{ 'is-collapsed': !expanded }" :style="{ order: selected_index * 2 + 3 }">
        <template v-if="selected">
          <div class="agent-software-detail-head">
            <h3>{{ selected.label }}</h3>
            <span :title="update_blocker(selected)">
              <!-- A disabled solid primary button still reads as clickable (#37183), so one that cannot run is drawn plain. -->
              <UButton :icon="selected.status === 'ok' && !selected.has_update ? 'i-lucide-check' : 'i-lucide-download'"
                :label="updating.has(selected.id) ? t('更新中…') : selected.status === 'ok' && !selected.has_update ? t('已最新') : t('更新')" size="xs" class="agent-software-update"
                :color="update_blocker(selected) ? 'neutral' : 'primary'" :variant="update_blocker(selected) ? 'outline' : 'solid'"
                :disabled="Boolean(update_blocker(selected)) || starting || updating.size > 0" @click="ask_update([selected.id])" />
            </span>
          </div>
          <dl>
            <dt>{{ t("档位") }}</dt><dd><span v-if="selected.tier" class="agent-software-tier" :data-tier="selected.tier" :title="tier_summary(selected)">{{ tier_name(selected) }}</span><template v-else>—</template></dd>
            <dt>{{ t("状态") }}</dt><dd>{{ status_text(selected) }}</dd>
            <dt>{{ t("版本") }}</dt><dd :title="selected.latest_version ? t('最新 {version}', { version: selected.latest_version }) : ''">{{ selected.current_version || "—" }}<span v-if="selected.has_update && selected.latest_version" class="agent-software-latest"> → {{ selected.latest_version }}</span></dd>
            <dt>{{ t("路径") }}</dt><dd class="is-path" :title="source_text(selected)">{{ selected.executable || "—" }}</dd>
          </dl>
        </template>
      </div>
    </div>
    <ConfirmDialog v-model:open="confirm.open" :title="confirm.all ? t('更新全部软件') : t('更新软件')"
      :description="t('更新会中断这些软件正在进行的成员执行，确认继续？')"
      :items="(confirm.all ? updatable : items.filter((item) => confirm.ids.includes(item.id))).map((item) => `${item.label}  ${item.current_version || '?'} → ${item.latest_version || '?'}`)"
      :confirm-label="t('更新')" @confirm="run_update" />
  </section>
</template>

<style scoped>
.agent-software-body { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: 16px; align-items: start; }
.agent-software-list { border: 1px solid var(--ui-border); border-radius: 8px; }
.agent-software-head { display: flex; min-height: 40px; align-items: center; justify-content: space-between; gap: 8px; padding: 0 8px 0 14px; border-bottom: 1px solid var(--ui-border-muted); color: var(--ui-text-dimmed); font-size: 11px; }
.agent-software-tools { display: flex; align-items: center; gap: 4px; }
.agent-software-row { display: grid; grid-template-columns: minmax(0, 1fr) 72px 64px; align-items: center; gap: 8px; }
.agent-software-rows { display: flex; flex-direction: column; gap: 2px; padding: 4px; }
.agent-software-row { height: 36px; padding: 0 10px; border: 0; border-radius: 6px; background: none; color: inherit; font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.agent-software-row:hover { background: var(--ui-bg-elevated); }
.agent-software-row.is-selected { background: var(--ui-bg-accented); }
.agent-software-row.is-missing .agent-software-name { opacity: 0.6; }
.agent-software-row.is-skeleton { background: var(--ui-bg-elevated); opacity: 0.5; cursor: default; }
.agent-software-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-software-tier { display: inline-block; padding: 0 6px; border-radius: 4px; background: var(--ui-bg-elevated); color: var(--ui-text-muted); font-size: 11px; line-height: 18px; white-space: nowrap; cursor: help; }
.agent-software-tier[data-tier="T0"] { background: color-mix(in srgb, var(--ui-primary) 16%, transparent); color: var(--ui-primary); }
.agent-software-state { color: var(--ui-text-muted); font-size: 12px; text-align: right; white-space: nowrap; }
.agent-software-state[data-status="ok"] { color: var(--ui-success); }
.agent-software-state[data-status="error"] { color: var(--ui-error); }
.agent-software-state[data-status="update"] { color: var(--ui-primary); font-weight: 600; }
.agent-software-detail { display: flex; flex-direction: column; gap: 12px; padding: 12px 14px; border: 1px solid var(--ui-border); border-radius: 8px; }
.agent-software-detail-head :disabled, .agent-software-tools :disabled { opacity: 0.45; }
.agent-software-detail-head { display: flex; min-height: 28px; align-items: center; justify-content: space-between; gap: 8px; }
.agent-software-detail h3 { margin: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 14px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.agent-software-detail dl { display: grid; grid-template-columns: 44px minmax(0, 1fr); gap: 8px 10px; margin: 0; font-size: 13px; }
.agent-software-detail dt { color: var(--ui-text-muted); }
.agent-software-detail dd { margin: 0; overflow-wrap: anywhere; }
.agent-software-detail dd.is-path { font-family: var(--font-mono, monospace); font-size: 12px; }
.agent-software-latest { color: var(--ui-primary); }
@media (max-width: 720px) {
  .agent-software-body { display: flex; flex-direction: column; align-items: stretch; gap: 2px; padding: 0 4px 4px; border: 1px solid var(--ui-border); border-radius: 8px; }
  .agent-software-list, .agent-software-rows { display: contents; }
  .agent-software-head { margin: 0 -4px 2px; }
  .agent-software-row.is-open { border-radius: 6px 6px 0 0; }
  .agent-software-detail { margin-top: -2px; padding: 6px 10px 10px; border: 0; border-radius: 0 0 6px 6px; background: var(--ui-bg-accented); }
  .agent-software-detail.is-collapsed { display: none; }
  /* The row right above already names the software: no second name, and the update button follows the facts. */
  .agent-software-detail h3 { display: none; }
  .agent-software-detail-head { order: 1; justify-content: flex-end; }
}
</style>
