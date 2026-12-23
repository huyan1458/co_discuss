<script>
// The update job whose result was already announced, so reopening Settings does not announce it again.
let announced_job = "";
</script>

<script setup>
/**
 * Settings → AI 软件: the AI software this computer supports, as the local service reports it (`agent-software`):
 * whether each is installed and runs, its version, the latest published one, and an update for command-line software
 * installed through npm. The same list works from a paired device, as the service answers through the relay.
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { cache_scope, create_latest_guard, preload_software_cache, read_software_snapshot, write_software_snapshot } from "./latest-guard.js";
import ConfirmDialog from "./ConfirmDialog.vue";
import { t } from "./i18n.js";

const { view, bridge } = inject("discussion");
const paths = ref({});
const connecting = ref(new Set());
async function manage(item, action) {
  const scope = software_scope.value;
  const id = item.id;
  if (connecting.value.has(id)) return;
  connecting.value.add(id);
  try {
    const path = paths.value[id]?.trim();
    const result = await bridge.local_request("agent-software", { action, id, ...(action === "connect" && path ? { path } : {}) });
    if (scope !== software_scope.value) return;
    reads.invalidate();
    apply(result);
    if (action === "connect") {
      delete paths.value[id];
      await bridge.check_launch_connection?.();
      bridge.notify("info", t("{label} 已接入，请在邀请列表中选择", { label: item.label }));
    }
  } catch (error) { bridge.notify("error", error.message); }
  finally { connecting.value.delete(id); }
}
function ask_install(item) {
  confirm.value = { open: true, ids: [item.id], all: false, source: item.npm_package + "@" + item.latest_version };
}
const reads = create_latest_guard();
const software_scope = computed(() => cache_scope(view.value));
function remember_snapshot(result, scope = software_scope.value) {
  if (!Array.isArray(result?.items)) return;
  write_software_snapshot(scope, result);
}
const restored = read_software_snapshot(software_scope.value);
const snapshot = ref(restored);
const selected_id = ref("");
const loading = ref(!restored?.items?.length);
const unavailable = ref("");
// Per-action flags, so one running update does not block reading or another row.
const refreshing = ref(false);
const POLL_MS = 3000;
let poll_timer = 0;
let seen_running = restored?.job?.status === "running";
const confirm = ref({ open: false, ids: [], all: false });
const starting = ref(false);
// The row the user just toggled, shown at once; cleared when the service answers or the change is rolled back.
const overrides = ref({});
const toggling = ref(new Set());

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
  T0: { name: () => t("完整支持"), summary: () => t("完整房间体验，插话、打断、终止、会话回退与分叉、四档权限都可用。") },
  T1: { name: () => t("主力支持"), summary: () => t("可作主力日常成员，支持私聊、会话续接和分级项目权限。") },
  T2: { name: () => t("基础支持"), summary: () => t("能进房干活、能停、能续接，权限与高级功能较少。") },
};
const TIER_LIST = ["T0", "T1", "T2"];
const tier_name = (item) => TIERS[item.tier]?.name() || "";
const tier_summary = (item) => TIERS[item.tier]?.summary() || "";
const installed_count = computed(() => items.value.filter((item) => item.status !== "not_installed").length);

function source_text(item) {
  if (item.source === "desktop_bundled") {
    return item.desktop_label ? t("随 {name} 内置", { name: item.desktop_label }) : t("随桌面版内置");
  }
  return (SOURCE_LABELS[item.source] || SOURCE_LABELS.none)();
}
function item_disabled(item) {
  return Object.hasOwn(overrides.value, item.id) ? overrides.value[item.id] : Boolean(item.disabled);
}
function restricted_reason(item) {
  if (!item || item_disabled(item) || item.status !== "ok") return "";
  const access = item.restricted_access;
  if (access?.supported !== false) return "";
  return (bridge.server_text ? bridge.server_text(access.reason_text, access.reason) : access.reason) || t("当前版本未通过受限权限验证");
}
function unverified_reason(item) {
  if (!item || item_disabled(item) || item.status !== "ok" || restricted_reason(item)) return "";
  const warning = item.version_warning;
  if (!warning?.unverified) return "";
  return (bridge.server_text ? bridge.server_text(warning.reason_text, warning.reason) : warning.reason) || "";
}
function status_note(item) {
  return restricted_reason(item) || unverified_reason(item);
}
function status_key(item) {
  if (item_disabled(item)) return "disabled";
  if (restricted_reason(item)) return "restricted";
  if (unverified_reason(item)) return "unverified";
  return item?.status || "";
}
function status_text(item) {
  if (item_disabled(item)) return t("已停用");
  if (item.status === "not_installed") return t("未安装");
  if (item.status === "error") return t("无法运行");
  if (restricted_reason(item)) return t("权限受限");
  if (unverified_reason(item)) return t("未验证");
  return t("正常");
}
function disable_blocker(item) {
  return item.installed ? "" : t("尚未安装，无法停用");
}
/**
 * Why this computer cannot update the row now, or "" when it can. The one test behind the row's "可更新", the update
 * count and the update buttons: the local service only runs npm global installs, so a newer version of software that
 * updates itself (or comes with a desktop app) is shown in the versions but is not counted as updatable.
 */
function update_blocker(item) {
  if (item.waiting) return t("等待空闲");
  if (item.blocked) return t("请修复安装并重新检测，验证通过后恢复。");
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
  if (item_disabled(item)) return { key: "disabled", text: t("已停用") };
  if (restricted_reason(item)) return { key: "restricted", text: t("权限受限") };
  if (unverified_reason(item)) return { key: "unverified", text: t("未验证") };
  if (item.status === "ok" && !update_blocker(item)) return { key: "update", text: t("可更新") };
  return { key: item.status, text: status_text(item) };
}
function disabled_ids() {
  return items.value.filter((item) => item_disabled(item)).map((item) => item.id);
}
function publish_disabled(ids) {
  bridge.apply_disabled_software?.(ids);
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
  if (items.value.some(item => item.waiting)) seen_running = true;
  if (items.value.some(item => item.waiting || item.busy_rooms?.length)) poll_timer = setTimeout(() => load(), POLL_MS);
  if (!job || job.id === announced_job) return;
  if (job.source && job.updated?.some(entry => entry.ok)) bridge.check_launch_connection?.();
  announced_job = job.id;
  if (!seen_running) return;
  seen_running = false;
  const failed = (job.updated || []).filter((entry) => !entry.ok);
  for (const entry of failed) bridge.notify("error", `${entry.label}: ${FAILURE_TEXTS[entry.reason]?.() || FAILURE_TEXTS.failed()}`);
  const done = (job.updated || []).filter((entry) => entry.ok);
  if (job.source && done.length) bridge.notify("info", t("{label} 已安装并接入", { label: done[0].label }));
  else if (done.length) bridge.notify("info", done.map((entry) => t("{label} 已更新：{before} → {after}",
    { label: entry.label, before: entry.before_version || "?", after: entry.after_version || "?" })).join("；"));
  else if (!failed.length) bridge.notify("info", t("没有需要更新的软件"));
}

function apply(result, scope = software_scope.value) {
  snapshot.value = result;
  remember_snapshot(result, scope);
  follow_job(result.job);
  if (!selected_id.value || !result.items.some((item) => item.id === selected_id.value)) selected_id.value = result.items[0]?.id || "";
}

async function load(action = "") {
  const scope = software_scope.value;
  const ticket = reads.next();
  try {
    const result = action
      ? await bridge.local_request("agent-software", { action })
      : await preload_software_cache(bridge, scope, { force: true });
    if (reads.is_current(ticket) && scope === software_scope.value && result) { apply(result, scope); unavailable.value = ""; }
    return true;
  } catch (error) {
    // A shown list stays; only an empty page reports why.
    if (reads.is_current(ticket) && scope === software_scope.value) {
      if (!snapshot.value) unavailable.value = error.message;
      else if (action) bridge.notify("error", error.message);
    }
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

async function toggle_disabled(item) {
  if (disable_blocker(item) || toggling.value.has(item.id)) return;
  const next = !item_disabled(item);
  const previous = disabled_ids();
  overrides.value = { ...overrides.value, [item.id]: next };
  publish_disabled(disabled_ids());
  toggling.value = new Set(toggling.value).add(item.id);
  try {
    const result = await bridge.local_request("agent-software", { action: next ? "disable" : "enable", id: item.id });
    const rest = { ...overrides.value };
    delete rest[item.id];
    overrides.value = rest;
    apply(result);
    publish_disabled(result.disabled_software || []);
    bridge.reload_workflows?.().catch(() => {});
  } catch (error) {
    const rest = { ...overrides.value };
    delete rest[item.id];
    overrides.value = rest;
    publish_disabled(previous);
    bridge.notify("error", error.message);
  } finally {
    const pending = new Set(toggling.value);
    pending.delete(item.id);
    toggling.value = pending;
  }
}

async function run_update() {
  const { ids, all, source, deferred } = confirm.value;
  if (deferred) return manage({ id: ids[0] }, "defer");
  starting.value = true;
  try {
    reads.invalidate();
    seen_running = true;
    apply(await bridge.local_request("agent-software", source ? { action: "install", id: ids[0], source } : all ? { action: "update", all: true } : { action: "update", id: ids[0] }));
  } catch (error) {
    seen_running = false;
    bridge.notify("error", error.message);
    load();
  } finally { starting.value = false; }
}

watch(software_scope, (next, previous) => {
  if (next === previous) return;
  paths.value = {};
  confirm.value.open = false;
  const cached = read_software_snapshot(next);
  snapshot.value = cached;
  loading.value = !cached?.items?.length;
  unavailable.value = "";
  selected_id.value = cached?.items?.[0]?.id || "";
  if (cached?.items?.length) publish_disabled(cached.disabled_software || cached.items.filter((item) => item.disabled).map((item) => item.id));
  load();
});

onMounted(() => {
  const saved = snapshot.value;
  if (saved?.items?.length) publish_disabled(saved.disabled_software || saved.items.filter((item) => item.disabled).map((item) => item.id));
  load();
});
onBeforeUnmount(() => clearTimeout(poll_timer));
</script>

<template>
  <section class="agent-software">
    <p v-if="unavailable" class="fine-print">{{ t("需连接本机服务") }}：{{ unavailable }}</p>
    <!-- On a phone the list and rows boxes dissolve (display: contents) so the details can sit, by flex order, right under
         the selected row. -->
    <div v-else class="agent-software-body">
      <div class="agent-software-list">
        <!-- Whole-list actions sit on the list's own header; column headers sit right above the rows. -->
        <div class="agent-software-head">
          <span>{{ items.length ? t("已安装 {installed} / {total}", { installed: installed_count, total: items.length }) : "" }}</span>
          <div class="agent-software-tools">
            <UButton icon="i-lucide-refresh-cw" color="neutral" variant="ghost" size="xs" :aria-label="t('重新检测')" :title="t('重新检测')" :loading="refreshing" @click="recheck" />
            <span :title="!can_update ? t('托管账号不能更新本机软件') : updatable.length ? t('全部更新 ({count})', { count: updatable.length }) : t('没有可更新的软件')">
              <UButton icon="i-lucide-download" :label="updatable.length ? String(updatable.length) : undefined"
                :aria-label="updatable.length ? t('全部更新 ({count})', { count: updatable.length }) : t('全部更新')"
                :color="updatable.length && can_update ? 'primary' : 'neutral'" :variant="updatable.length && can_update ? 'soft' : 'ghost'" size="xs"
                :disabled="!can_update || !updatable.length || updating.size > 0 || starting" @click="ask_update([], true)" />
            </span>
          </div>
        </div>
        <div class="agent-software-columns">
          <span>{{ t("名称") }}</span>
          <span class="agent-software-col-tier">
            <span>{{ t("支持程度") }}</span>
            <UPopover :content="{ side: 'bottom', align: 'start', sideOffset: 6 }">
              <button type="button" class="agent-software-tier-help" :aria-label="t('支持程度说明')" :title="t('支持程度说明')"><UIcon name="i-lucide-circle-help" /></button>
              <template #content>
                <dl class="agent-software-tier-legend">
                  <template v-for="code in TIER_LIST" :key="code">
                    <dt><span class="agent-software-tier" :data-tier="code">{{ TIERS[code].name() }}</span></dt>
                    <dd>{{ TIERS[code].summary() }}</dd>
                  </template>
                </dl>
              </template>
            </UPopover>
          </span>
          <span class="agent-software-col-state">{{ t("状态") }}</span>
        </div>
        <div role="listbox" :aria-label="t('AI 软件')" class="agent-software-rows">
          <div v-if="loading && !items.length" v-for="index in 6" :key="index" class="agent-software-row is-skeleton" aria-hidden="true"></div>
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
            <div class="agent-software-detail-actions">
              <UButton v-if="selected.waiting && can_update" size="xs" variant="soft" :loading="connecting.has(selected.id)" @click="manage(selected, 'cancel')">{{ t('取消等待') }}</UButton>
              <UButton v-else-if="selected.busy_rooms?.length && !update_blocker(selected)" size="xs" variant="soft" :loading="connecting.has(selected.id)" @click="confirm = { open: true, ids: [selected.id], deferred: true }">{{ t('空闲后更新') }}</UButton>
              <span v-else-if="updating.has(selected.id)"  :title="t('更新中…')">
                <UButton icon="i-lucide-download" color="primary" variant="soft" size="xs" loading :aria-label="t('更新中…')" disabled />
              </span>
              <span v-else-if="selected.status === 'ok' && !selected.has_update" class="agent-software-uptodate" :title="t('已是最新版本')" :aria-label="t('已是最新版本')">
                <UIcon name="i-lucide-check" />
              </span>
              <span v-else :title="update_blocker(selected) || t('更新')">
                <UButton icon="i-lucide-download" size="xs" :aria-label="t('更新')"
                  :color="update_blocker(selected) ? 'neutral' : 'primary'" :variant="update_blocker(selected) ? 'ghost' : 'soft'"
                  :disabled="Boolean(update_blocker(selected)) || starting || updating.size > 0" @click="ask_update([selected.id])" />
              </span>
              <span class="agent-software-switch" :title="disable_blocker(selected) || (item_disabled(selected) ? t('重新启用') : t('停用此软件'))">
                <USwitch :model-value="Boolean(selected.installed) && !item_disabled(selected)" size="xs"
                  :disabled="Boolean(disable_blocker(selected)) || toggling.has(selected.id)"
                  :aria-label="item_disabled(selected) ? t('重新启用') : t('停用此软件')"
                  @update:model-value="toggle_disabled(selected)" />
              </span>
            </div>
          </div>
          <dl>
            <dt>{{ t("支持程度") }}</dt><dd><template v-if="selected.tier"><span class="agent-software-tier" :data-tier="selected.tier" :title="tier_summary(selected)">{{ tier_name(selected) }}</span><p class="agent-software-tier-note">{{ tier_summary(selected) }}</p></template><template v-else>—</template></dd>
            <dt>{{ t("状态") }}</dt><dd><span class="agent-software-detail-state" :data-status="status_key(selected)">{{ status_text(selected) }}</span><p v-if="status_note(selected)" class="agent-software-tier-note is-warn">{{ status_note(selected) }}</p></dd>
            <dt>{{ t("版本") }}</dt><dd :title="selected.latest_version ? t('最新 {version}', { version: selected.latest_version }) : ''">{{ selected.current_version || "—" }}<span v-if="selected.has_update && selected.latest_version" class="agent-software-latest"> → {{ selected.latest_version }}</span></dd>
            <dt>{{ t("路径") }}</dt><dd class="is-path" :title="source_text(selected)">{{ selected.executable || "—" }}</dd>
            <template v-if="selected.connectable">
              <dt>{{ t("接入状态") }}</dt>
              <dd>
                {{ selected.connected ? (selected.version_ok ? t('已接入，程序验证通过') : t('已接入，程序验证失败')) : selected.installed ? t('已找到程序，尚未接入') : t('未找到程序') }}
                <p class="agent-software-tier-note">{{ t('请在本机终端运行 {command} 登录。程序验证仅检查启动和版本。', { command: selected.command || selected.label }) }}</p>
                <div v-if="can_update && (!selected.connected || !selected.version_ok)" class="software-connect">
                  <input v-model="paths[selected.id]" :placeholder="t('可执行文件绝对路径（可选）')" :aria-label="t('可执行文件绝对路径（可选）')" />
                  <UButton size="xs" :loading="connecting.has(selected.id)" :disabled="updating.has(selected.id) || (!selected.installed && !paths[selected.id]?.trim() && !selected.installable)"
                    @click="!selected.installed && !paths[selected.id]?.trim() ? ask_install(selected) : manage(selected, 'connect')">
                    {{ !selected.installed && !paths[selected.id]?.trim() && selected.installable ? t('安装并接入') : t('接入') }}
                  </UButton>
                </div>
                <p v-if="!selected.installed && !selected.installable" class="agent-software-tier-note">{{ t('请用官方安装程序安装 {label}，然后点「重新检测」。', { label: selected.label }) }}</p>
              </dd>
            </template>
            <template v-if="selected.busy_rooms?.length"><dt>{{ t('使用中') }}</dt><dd>{{ selected.busy_rooms.join(' · ') }}</dd></template>
            <template v-if="selected.blocked && !updating.has(selected.id)"><dt>{{ t('暂停接单') }}</dt><dd>{{ t('请修复安装并重新检测，验证通过后恢复。') }}</dd></template>
          </dl>
        </template>
        <div v-else-if="loading && !items.length" class="agent-software-detail-skeleton" aria-hidden="true">
          <div class="agent-software-skeleton-line is-title"></div>
          <div v-for="index in 4" :key="index" class="agent-software-skeleton-line"></div>
        </div>
      </div>
    </div>
    <ConfirmDialog v-model:open="confirm.open" :title="confirm.source ? t('安装并接入') : confirm.deferred ? t('空闲后更新') : confirm.all ? t('更新全部软件') : t('更新软件')"
      :description="confirm.source ? t('将通过 npm 全局安装 {source} 并接入共议，确认继续？', { source: confirm.source }) : confirm.deferred ? t('所有房间结束使用后自动更新，等待期间可取消。') : t('更新时暂停该软件接新任务，跳过正在使用的软件。')"
      :items="(confirm.all ? updatable : items.filter((item) => confirm.ids.includes(item.id))).map((item) => `${item.label}  ${item.current_version || '?'} → ${item.latest_version || '?'}`)"
      :confirm-label="confirm.source ? t('安装并接入') : confirm.deferred ? t('空闲后更新') : t('更新')"  @confirm="run_update" />
  </section>
</template>

<style scoped>
.agent-software-body { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); gap: 16px; align-items: start; }
.agent-software-list { border: 1px solid var(--ui-border); border-radius: 8px; }
.agent-software-head { display: flex; min-height: 40px; align-items: center; justify-content: space-between; gap: 8px; padding: 0 8px 0 14px; border-bottom: 1px solid var(--ui-border-muted); color: var(--ui-text-dimmed); font-size: 11px; }
.agent-software-tools { display: flex; align-items: center; gap: 4px; }
.agent-software-columns { display: grid; grid-template-columns: minmax(0, 1fr) 76px 64px; align-items: center; gap: 8px; height: 30px; padding: 0 14px; border-bottom: 1px solid var(--ui-border-muted); color: var(--ui-text-dimmed); font-size: 11px; }
.agent-software-col-tier { display: inline-flex; align-items: center; gap: 3px; white-space: nowrap; }
.agent-software-col-state { text-align: right; white-space: nowrap; }
.agent-software-tier-help { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; padding: 0; border: 0; border-radius: 50%; background: none; color: var(--ui-text-dimmed); cursor: pointer; }
.agent-software-tier-help:hover { color: var(--ui-text-highlighted); }
.agent-software-tier-legend { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: baseline; gap: 8px 10px; max-width: 300px; margin: 0; padding: 10px 12px; font-size: 12px; line-height: 1.5; }
.agent-software-tier-legend dt { margin: 0; }
.agent-software-tier-legend dd { margin: 0; color: var(--ui-text-muted); }
.agent-software-tier-note { margin: 4px 0 0; color: var(--ui-text-muted); font-size: 12px; line-height: 1.5; }
.agent-software-row { display: grid; grid-template-columns: minmax(0, 1fr) 76px 64px; align-items: center; gap: 8px; }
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
.agent-software-state[data-status="disabled"] { color: var(--ui-warning, var(--ui-text-muted)); }
.agent-software-state[data-status="restricted"], .agent-software-detail-state[data-status="restricted"],
.agent-software-state[data-status="unverified"], .agent-software-detail-state[data-status="unverified"] { color: var(--ui-warning); font-weight: 600; }
.agent-software-detail-state[data-status="ok"] { color: var(--ui-success); }
.agent-software-detail-state[data-status="error"] { color: var(--ui-error); }
.agent-software-tier-note.is-warn { color: var(--ui-warning); }
.agent-software-detail { display: flex; flex-direction: column; gap: 12px; padding: 12px 14px; border: 1px solid var(--ui-border); border-radius: 8px; }
.agent-software-detail-skeleton { display: flex; flex-direction: column; gap: 10px; }
.agent-software-skeleton-line { height: 14px; border-radius: 4px; background: var(--ui-bg-elevated); opacity: 0.5; }
.agent-software-skeleton-line.is-title { width: 45%; height: 20px; margin-bottom: 4px; }
.agent-software-detail-head :disabled, .agent-software-tools :disabled { opacity: 0.45; }
.agent-software-detail-head { display: flex; min-height: 28px; align-items: center; justify-content: space-between; gap: 8px; }
.agent-software-detail-actions { display: inline-flex; align-items: center; gap: 10px; flex-shrink: 0; }
.agent-software-uptodate { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; color: var(--ui-success); font-size: 14px; }
.agent-software-switch { display: inline-flex; align-items: center; }
.agent-software-detail h3 { margin: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 14px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.software-connect { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
.software-connect input { min-width:0; flex:1 1 180px; padding:4px 7px; border:1px solid var(--ui-border); border-radius:6px; }
.agent-software-detail dl { display: grid; grid-template-columns: 60px minmax(0, 1fr); gap: 8px 10px; margin: 0; font-size: 13px; }
.agent-software-detail dt { color: var(--ui-text-muted); }
.agent-software-detail dd { margin: 0; overflow-wrap: anywhere; }
.agent-software-detail dd.is-path { font-family: var(--font-mono, monospace); font-size: 12px; }
.agent-software-latest { color: var(--ui-primary); }
@media (max-width: 720px) {
  .agent-software-body { display: flex; flex-direction: column; align-items: stretch; gap: 2px; padding: 0 4px 4px; border: 1px solid var(--ui-border); border-radius: 8px; }
  .agent-software-list, .agent-software-rows { display: contents; }
  .agent-software-head { order: 0; margin: 0 -4px; }
  .agent-software-columns { order: 1; margin: 0 -4px 2px; }
  .agent-software-row.is-open { border-radius: 6px 6px 0 0; }
  .agent-software-detail { margin-top: -2px; padding: 6px 10px 10px; border: 0; border-radius: 0 0 6px 6px; background: var(--ui-bg-accented); }
  .agent-software-detail.is-collapsed { display: none; }
  /* The row right above already names the software: no second name, and the update button follows the facts. */
  .agent-software-detail h3 { display: none; }
  .agent-software-detail-head { order: 1; justify-content: flex-end; }
}
</style>
