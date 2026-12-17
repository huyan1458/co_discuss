<script>
// Each room's last list and each service's last log, kept across room switches and dialog reopenings so they show at
// once while a quiet read refreshes them (cache first, Design_UI设计说明.md principle 12).
const cached_lists = new Map();
const cached_logs = new Map();
</script>

<script setup>
/**
 * The right rail's 后台服务 section: services members started with `codiscuss daemon start` that outlive their replies.
 * Shown only while the room has some, so a room without any keeps no blank space. Each row has its state, address, a solid
 * stop square and a "⋯" menu (打开, 查看日志, 删除); the heading's "⋯" holds 清空已结束 (forgets every finished row) and
 * 全部关闭 (stops them all).
 * These services never light the room's working state.
 * Input: the room in view. Output: the room-daemons action through the local bridge or the paired computer.
 */
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import { t } from "./i18n.js";

const { view, bridge } = inject("discussion");
const POLL_MS = 15000;
const MIN_REFRESH_GAP_MS = 5000;
const LOG_LINES = 200;
const STATUS_LABELS = { running: t("运行中"), exited: t("已退出"), stopped: t("已关闭"), failed: t("启动失败") };

const room = computed(() => view.value.room);
const usable = computed(() => Boolean(view.value.access?.can_manage && !view.value.share && room.value?.id
  && (view.value.launch.available || view.value.launch.remote)));
const daemons = ref([]);
const revision = ref("");
// Services whose stop is in flight, by id, with the row as it was so a refusal puts back only that row.
const stopping = ref(new Map());
// Rows whose deletion is in flight, by id, with the row and its position so a refusal puts back only that row.
const removing = ref(new Map());
let reading = 0;
let last_read = 0;
let timer = null;

const running = computed(() => daemons.value.filter((item) => item.status === "running"));
const finished = computed(() => daemons.value.filter((item) => item.status !== "running" && !stopping.value.has(item.id)));

/** Read the room's services; a slower earlier read never overwrites a later one, and rows being stopped keep their new state. */
async function refresh(force = false) {
  const room_id = room.value?.id;
  if (!usable.value || !room_id) return;
  if (!force && Date.now() - last_read < MIN_REFRESH_GAP_MS) return;
  last_read = Date.now();
  const ticket = ++reading;
  try {
    const result = await bridge.room_daemons(room_id, "list");
    apply_list(room_id, result.daemons, result.revision, ticket);
  } catch { /* Keep what was shown; an older computer without this action simply shows nothing. */ }
}

function apply_list(room_id, list, next_revision, ticket = ++reading) {
  if (ticket !== reading || room.value?.id !== room_id) return;
  const rows = Array.isArray(list) ? list : [];
  const rev = typeof next_revision === "string" ? next_revision : "";
  cached_lists.set(room_id, { daemons: rows, revision: rev });
  revision.value = rev;
  daemons.value = rows.filter((item) => !removing.value.has(item.id))
    .map((item) => stopping.value.has(item.id) ? { ...item, status: "stopped" } : item);
}

function schedule() {
  clearInterval(timer);
  timer = running.value.length ? setInterval(() => { if (!document.hidden) refresh(true); }, POLL_MS) : null;
}

// The log dialog: the service it shows, its last read, any first-load error, and whether a read is in flight.
const log_target = ref(null);
const log_data = ref(null);
const log_loading = ref(false);
const log_error = ref("");
const log_open = computed({ get: () => Boolean(log_target.value), set: (open) => { if (!open) close_log(); } });
let log_ticket = 0;

function close_log() {
  log_ticket += 1;
  log_target.value = null;
  log_data.value = null;
  log_loading.value = false;
  log_error.value = "";
}

watch([() => room.value?.id, usable], ([room_id, can_use]) => {
  // Switching rooms or losing access invalidates in-flight reads and closes the previous room's log dialog.
  reading += 1;
  close_log();
  const cached = room_id ? cached_lists.get(room_id) : null;
  daemons.value = cached?.daemons || [];
  revision.value = cached?.revision || "";
  stopping.value = new Map();
  removing.value = new Map();
  if (can_use && room_id) refresh(true);
}, { immediate: true });
// A member's reply may come with a service it just started.
watch(() => view.value.snapshot_id, () => refresh());
watch(() => running.value.length, schedule);
onBeforeUnmount(() => clearInterval(timer));

/** 关闭: shown as closed at once; a refusal restores only that row and says why. */
async function stop(item) {
  const room_id = room.value.id;
  if (stopping.value.has(item.id)) return;
  stopping.value = new Map(stopping.value).set(item.id, item);
  daemons.value = daemons.value.map((row) => row.id === item.id ? { ...row, status: "stopped" } : row);
  try {
    const result = await bridge.room_daemons(room_id, "stop", { id: item.id });
    if (room.value?.id !== room_id) return;
    finish_stop([item.id]);
    if (Array.isArray(result.daemons)) apply_list(room_id, result.daemons, result.revision);
  } catch (error) {
    if (room.value?.id === room_id) finish_stop([item.id], true);
    bridge.notify("error", t("关闭后台服务「{name}」失败：{error}", { name: item.name || item.id, error: error.message }));
  }
}

/** 全部关闭: every running service shown as closed at once; sends the list revision so a newer service is never stopped. */
async function stop_all() {
  const room_id = room.value.id;
  const expected_revision = revision.value;
  const targets = running.value.filter((item) => !stopping.value.has(item.id));
  if (!targets.length) return;
  const next = new Map(stopping.value);
  targets.forEach((item) => next.set(item.id, item));
  stopping.value = next;
  const ids = new Set(targets.map((item) => item.id));
  daemons.value = daemons.value.map((row) => ids.has(row.id) ? { ...row, status: "stopped" } : row);
  try {
    const result = await bridge.room_daemons(room_id, "stop_all", { revision: expected_revision });
    if (room.value?.id !== room_id) return;
    finish_stop([...ids]);
    if (Array.isArray(result.daemons)) apply_list(room_id, result.daemons, result.revision);
  } catch (error) {
    if (room.value?.id === room_id) {
      finish_stop([...ids], true);
      refresh(true);
    }
    bridge.notify("error", t("关闭全部后台服务失败：{error}", { error: error.message }));
  }
}

function finish_stop(ids, restore = false) {
  const next = new Map(stopping.value);
  const originals = new Map(ids.map((id) => [id, next.get(id)]));
  ids.forEach((id) => next.delete(id));
  stopping.value = next;
  if (restore) daemons.value = daemons.value.map((row) => originals.get(row.id) || row);
}

/** Take rows off the list at once, remembering where they were. */
function start_remove(items) {
  const next = new Map(removing.value);
  items.forEach((item) => next.set(item.id, { item, index: daemons.value.indexOf(item) }));
  removing.value = next;
  const ids = new Set(items.map((item) => item.id));
  daemons.value = daemons.value.filter((row) => !ids.has(row.id));
}

/** Settle deletions; a refusal puts the rows back where they were unless a newer list already has them. */
function finish_remove(ids, restore = false) {
  const next = new Map(removing.value);
  const entries = ids.map((id) => next.get(id)).filter(Boolean).sort((left, right) => left.index - right.index);
  ids.forEach((id) => next.delete(id));
  removing.value = next;
  if (!restore) return;
  const rows = [...daemons.value];
  for (const { item, index } of entries) {
    if (!rows.some((row) => row.id === item.id)) rows.splice(Math.max(0, Math.min(index, rows.length)), 0, item);
  }
  daemons.value = rows;
}

/** 删除: the finished row leaves at once; a refusal restores only that row and says why. */
async function remove(item) {
  const room_id = room.value.id;
  if (item.status === "running" || stopping.value.has(item.id) || removing.value.has(item.id)) return;
  start_remove([item]);
  try {
    const result = await bridge.room_daemons(room_id, "remove", { id: item.id });
    if (room.value?.id !== room_id) return;
    finish_remove([item.id]);
    if (Array.isArray(result.daemons)) apply_list(room_id, result.daemons, result.revision);
  } catch (error) {
    if (room.value?.id === room_id) finish_remove([item.id], true);
    bridge.notify("error", t("删除后台服务「{name}」失败：{error}", { name: item.name || item.id, error: error.message }));
  }
}

/** 清空已结束: every finished row leaves at once; sends the list revision so a row that changed meanwhile is never lost. */
async function clear_finished() {
  const room_id = room.value.id;
  const expected_revision = revision.value;
  const targets = finished.value.filter((item) => !removing.value.has(item.id));
  if (!targets.length) return;
  const ids = targets.map((item) => item.id);
  start_remove(targets);
  try {
    const result = await bridge.room_daemons(room_id, "clear", { revision: expected_revision });
    if (room.value?.id !== room_id) return;
    finish_remove(ids);
    if (Array.isArray(result.daemons)) apply_list(room_id, result.daemons, result.revision);
  } catch (error) {
    if (room.value?.id === room_id) {
      finish_remove(ids, true);
      refresh(true);
    }
    bridge.notify("error", t("清空已结束的后台服务失败：{error}", { error: error.message }));
  }
}

/** The heading's "⋯" menu: room-wide actions, greyed with the reason when there is nothing to act on. */
const heading_menu = computed(() => [[
  { label: t("清空已结束"), icon: "i-lucide-trash-2", disabled: !finished.value.length,
    description: finished.value.length ? undefined : t("没有已结束的后台服务"), onSelect: clear_finished },
  { label: t("全部关闭"), icon: "i-lucide-circle-stop", color: "error", disabled: !running.value.length,
    description: running.value.length ? undefined : t("没有运行中的后台服务"), onSelect: stop_all },
]]);

/** The row's "⋯" menu: unavailable entries stay in place, greyed, with the reason underneath. */
function row_menu(item) {
  const url = address(item).url;
  const can_open = Boolean(url && reachable(item));
  const busy = item.status === "running" || stopping.value.has(item.id);
  return [[
    { label: t("打开"), icon: "i-lucide-square-arrow-out-up-right", disabled: !can_open,
      description: can_open ? undefined : url ? t("仅能在运行服务的电脑上打开") : t("此服务没有可打开的地址"),
      onSelect: () => window.open(url, "_blank", "noopener,noreferrer") },
    { label: t("查看日志"), icon: "i-lucide-scroll-text", onSelect: () => open_log(item) },
  ], [
    { label: t("删除"), icon: "i-lucide-trash-2", color: "error", disabled: busy,
      description: busy ? t("运行中的服务须先关闭再删除") : undefined, onSelect: () => remove(item) },
  ]];
}

/** Where the service listens; only http(s) addresses open from the page. */
function address(item) {
  const url = /^https?:\/\//i.test(item.url || "") ? item.url : "";
  return { url, text: url ? url.replace(/^https?:\/\//i, "").replace(/\/$/, "") : item.port ? `:${item.port}` : "" };
}
// A loopback address opens only in a browser on the computer that runs the service.
const reachable = (item) => !item.local_only || bridge.opened_on_this_computer();

function row_title(item) {
  const by = item.created_by_label || item.created_by;
  const lines = [item.command, item.cwd, by ? t("由 {name} 启动", { name: by }) : "", item.error].filter(Boolean);
  return lines.join("\n") || undefined;
}

function open_log(item) {
  const key = `${room.value.id}:${item.id}`;
  log_target.value = { key, room_id: room.value.id, id: item.id, name: item.name || item.id };
  log_data.value = cached_logs.get(key) || null;
  log_error.value = "";
  load_log();
}

/** Read the log; a late response is discarded before touching cache, and a failed quiet read keeps what is shown. */
async function load_log() {
  const target = log_target.value;
  if (!target) return;
  const ticket = ++log_ticket;
  log_loading.value = true;
  log_error.value = "";
  try {
    const result = await bridge.room_daemons(target.room_id, "logs", { id: target.id, lines: LOG_LINES });
    if (ticket !== log_ticket || log_target.value?.key !== target.key || room.value?.id !== target.room_id) return;
    cached_logs.set(target.key, result);
    log_data.value = result;
  } catch (error) {
    if (ticket !== log_ticket || log_target.value?.key !== target.key || room.value?.id !== target.room_id) return;
    if (!log_data.value) log_error.value = error.message || t("读取日志失败");
    bridge.notify("error", t("读取后台服务日志失败：{error}", { error: error.message }));
  } finally {
    if (ticket === log_ticket) log_loading.value = false;
  }
}
</script>

<template>
  <section v-if="usable && daemons.length" class="pb-section room-daemons" :aria-label="t('后台服务')">
    <h4 class="room-daemons-heading"><span class="room-daemons-title">{{ t("后台服务 {count}", { count: running.length }) }}</span>
      <!-- One "⋯" above the rows' "⋯" column, holding 清空已结束 and 全部关闭. -->
      <UDropdownMenu :items="heading_menu" :modal="false" :content="{ side: 'bottom', align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
        <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" aria-haspopup="menu"
          :aria-label="t('后台服务的更多操作')" :title="t('后台服务的更多操作')" />
      </UDropdownMenu>
    </h4>
    <ul class="room-daemons-list">
      <li v-for="item in daemons" :key="item.id" class="pb-member room-daemon" :title="row_title(item)">
        <div class="pb-member-body">
          <div class="pb-member-name"><span class="room-daemon-name">{{ item.name || item.id }}</span>
            <template v-if="address(item).text">
              <a v-if="address(item).url && reachable(item)" class="room-daemon-address" :href="address(item).url" target="_blank" rel="noopener noreferrer" :title="t('在新标签页打开')">{{ address(item).text }} ↗</a>
              <small v-else class="room-daemon-address is-disabled" :title="item.local_only ? t('仅能在运行服务的电脑上打开') : undefined">{{ address(item).text }}</small>
            </template>
          </div>
          <div class="pb-member-status" :class="item.status === 'running' ? 'is-success' : item.status === 'failed' ? 'is-error' : 'is-neutral'">
            <span class="pb-dot"></span><span class="pb-member-status-text">{{ STATUS_LABELS[item.status] || item.status }}</span>
          </div>
        </div>
        <div class="room-daemon-actions">
          <UButton size="xs" color="neutral" variant="ghost" square class="room-daemon-stop" :disabled="item.status !== 'running'"
            :aria-label="t('关闭「{name}」', { name: item.name || item.id })" :title="item.status === 'running' ? t('关闭「{name}」', { name: item.name || item.id }) : t('服务已结束，无需关闭')" @click="stop(item)"><span class="room-daemon-stop-glyph" aria-hidden="true"></span></UButton>
          <UDropdownMenu :items="row_menu(item)" :modal="false" :content="{ side: 'bottom', align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
            <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" aria-haspopup="menu"
              :aria-label="t('{name} 的更多操作', { name: item.name || item.id })" :title="t('{name} 的更多操作', { name: item.name || item.id })" />
          </UDropdownMenu>
        </div>
      </li>
    </ul>
    <UModal v-model:open="log_open" :title="t('日志 · {name}', { name: log_target?.name || '' })" :description="log_data?.command || ' '"
      :ui="{ content: 'glass-panel studio-modal room-daemon-log-modal', body: 'dialog-body room-daemon-log-body' }">
      <template #body>
        <div class="room-daemon-log-bar">
          <span class="room-daemon-log-meta">{{ log_data ? (STATUS_LABELS[log_data.status] || log_data.status) + (log_data.truncated ? t('，只显示最近部分') : '') : ' ' }}</span>
          <UButton :label="t('刷新')" icon="i-lucide-refresh-cw" size="xs" color="neutral" variant="ghost" :loading="log_loading" @click="load_log" />
        </div>
        <pre v-if="log_data" class="room-daemon-log">{{ log_data.log || t('暂无输出') }}</pre>
        <div v-else-if="log_error" class="room-daemon-log room-daemon-log-error">
          <p>{{ log_error }}</p>
          <UButton :label="t('重试')" icon="i-lucide-refresh-cw" size="xs" color="neutral" variant="outline" :loading="log_loading" @click="load_log" />
        </div>
        <USkeleton v-else class="room-daemon-log" />
      </template>
    </UModal>
  </section>
</template>

<style scoped>
.room-daemons-heading { display: flex; align-items: center; gap: 8px; }
.room-daemons-title { flex: 1; min-width: 0; }
.room-daemons-list { display: flex; flex-direction: column; gap: 2px; margin: 0 -8px; padding: 0; list-style: none; }
.room-daemon { grid-template-columns: minmax(0, 1fr) auto; gap: 6px; min-height: 0; padding: 4px 8px; align-items: center; }
.room-daemon .pb-member-body { min-width: 0; line-height: 1.35; }
.room-daemon .pb-member-name { gap: 6px; overflow: hidden; }
.room-daemon-name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.room-daemon-address { flex: 0 1 auto; min-width: 0; max-width: 55%; overflow: hidden; color: var(--ui-text-muted); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
a.room-daemon-address:hover { color: var(--ui-text-highlighted); text-decoration: underline; }
.room-daemon-address.is-disabled { opacity: .55; cursor: not-allowed; }
.room-daemon-actions { display: flex; flex: none; gap: 0; }
/* The muted danger tone of 全部停止 (channel.css .pb-stop-all), brightened on hover; a finished row is neutral grey. */
.room-daemon-stop { color: color-mix(in srgb, var(--ui-error) 70%, var(--ui-text-muted)); }
.room-daemon-stop:hover:not(:disabled) { background: color-mix(in srgb, var(--ui-error) 14%, transparent); color: color-mix(in srgb, var(--ui-error) 88%, var(--ui-text-highlighted)); }
.room-daemon-stop:disabled { color: var(--ui-text-dimmed); opacity: .45; }
/* A solid rounded square in an icon-sized box, as the glyph of 全部停止 (channel.css .pb-stop-glyph), so it never reads as a checkbox. */
.room-daemon-stop-glyph { display: grid; place-items: center; width: 16px; height: 16px; }
.room-daemon-stop-glyph::before { content: ""; width: 9px; height: 9px; border-radius: 2px; background: currentColor; }
.room-daemon-log-bar { display: flex; flex: none; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.room-daemon-log-meta { color: var(--ui-text-muted); font-size: 12px; }
.room-daemon-log { display: block; height: min(60vh, 520px); margin: 0; padding: 10px 12px; overflow: auto; border-radius: 8px;
  background: var(--ui-bg-muted); font: 12px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; white-space: pre-wrap; word-break: break-all; }
.room-daemon-log-error { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; color: var(--ui-text-muted); font: inherit; text-align: center; }
.room-daemon-log-error p { margin: 0; max-width: 100%; }
:global(html[data-theme^="channel"] .studio-modal.room-daemon-log-modal) { width: calc(100vw - 32px); max-width: 640px; }
@media (max-width: 640px) {
  :global(html[data-theme^="channel"] .studio-modal.room-daemon-log-modal) { display: flex; flex-direction: column; width: 100vw; max-width: none; height: 100dvh; max-height: none; border-radius: 0; top: 0; --tw-translate-y: 0; }
  :global(html[data-theme^="channel"] .studio-modal.room-daemon-log-modal .room-daemon-log-body) { display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
  .room-daemon-log { flex: 1; height: auto; min-height: 0; }
}
</style>
