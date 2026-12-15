<script setup>
import { computed, inject, reactive, ref } from "vue";
import { t } from "../i18n.js";
import { attachment_kind, format_storage_bytes } from "../storage-format.js";
import { format_date } from "../timezone.js";
import { call } from "./api.js";

const props = defineProps({ rooms: { type: Array, required: true } });
const { notify, load_storage } = inject("panel");
const kinds = [["image", t("图片")], ["video", t("音视频")], ["archive", t("压缩包")], ["document", t("文档")], ["other", t("其他")]];
const files = reactive(new Map());
const opened = reactive(new Set());
const opened_types = reactive(new Set());
const chosen = reactive(new Map());
const fetching = reactive(new Map());
const clearing = reactive(new Set());
const confirmation = ref(null);
const CLEAR_BATCH_SIZE = 5;
const progress = ref(null);
const query = ref("");

const bytes = (items) => items.reduce((size, file) => size + file.size, 0);
const title = (room) => room.title || room.room_id;
const checked = (room_id, id) => chosen.get(room_id)?.has(id) || false;
// Select all and clear all act on the rooms matching the name search; selections outside it are kept.
const visible_rooms = computed(() => {
  const needle = query.value.trim().toLowerCase();
  if (!needle) return props.rooms;
  return props.rooms.filter(room => `${room.title || ""} ${room.room_id}`.toLowerCase().includes(needle));
});
const groups = computed(() => new Map([...files].map(([room_id, items]) => [
  room_id, kinds.map(([type, label]) => {
    const matches = items.filter(file => attachment_kind(file) === type);
    return { type, label, items: matches, bytes: bytes(matches) };
  }).filter(group => group.items.length),
])));
const room_items = room => files.get(room.room_id) ?? room.items;
const room_count = room => selection_count(room.room_id, room_items(room));
const selected = computed(() => props.rooms.flatMap((room) => {
  const items = room_items(room).filter(file => checked(room.room_id, file.id));
  return items.length ? [{ room_id: room.room_id, title: title(room), ids: items.map(file => file.id), size: bytes(items) }] : [];
}));
const summary = computed(() => t("已选 {rooms} 个房间的 {count} 个附件，预计释放 {size}", {
  rooms: selected.value.length,
  count: selected.value.reduce((count, room) => count + room.ids.length, 0),
  size: format_storage_bytes(selected.value.reduce((total, room) => total + room.size, 0)),
}));

/** Return the number of selected files represented by a parent checkbox. */
function selection_count(room_id, items) {
  return items?.filter(file => checked(room_id, file.id)).length || 0;
}

/** Apply a checkbox to the exact file IDs shown at selection time. */
function select_files(room_id, items, on) {
  const next = new Set(chosen.get(room_id));
  for (const file of items) on ? next.add(file.id) : next.delete(file.id);
  if (next.size) chosen.set(room_id, next);
  else chosen.delete(room_id);
}

/** Read the selectable originals in descending size order. */
async function load_files(room_id) {
  const result = await call("storage/attachments", { room_id });
  return result.attachments.filter(file => !file.cleared_at && !file.private_scope)
    .sort((left, right) => right.size - left.size);
}

/** Select only IDs present in the displayed rooms, without loading file details. */
function select_all() {
  for (const room of visible_rooms.value) select_files(room.room_id, room_items(room), true);
}
/** Load a room once per in-flight read. Refreshing never selects newly arrived files. */
function read_room(room_id) {
  if (!fetching.has(room_id)) {
    const request = load_files(room_id).then(items => {
      if (clearing.has(room_id)) return items;
      files.set(room_id, items);
      if (chosen.has(room_id)) chosen.set(room_id, new Set(items.filter(file => checked(room_id, file.id)).map(file => file.id)));
      return items;
    }).finally(() => fetching.delete(room_id));
    fetching.set(room_id, request);
  }
  return fetching.get(room_id);
}

/** Expand without changing selection. Cached groups stay visible while refreshing. */
function toggle_room(room_id) {
  if (opened.delete(room_id)) return;
  opened.add(room_id);
  if (!clearing.has(room_id)) read_room(room_id).catch(failure => notify("error", failure.message));
}

/** Drop only attachments acknowledged as cleared, retaining failed selections for retry. */
function accept_result(room, result) {
  const cleared = new Set(result.cleared);
  const items = files.get(room.room_id);
  for (const id of cleared) chosen.get(room.room_id)?.delete(id);
  if (!items) return;
  files.set(room.room_id, items.filter(file => !cleared.has(file.id)));
}

/** Submit the exact selection shown in the confirmation dialog. */
async function clear_confirmed() {
  const batch = confirmation.value;
  confirmation.value = null;
  for (const room of batch) clearing.add(room.room_id);
  progress.value = { done: 0, total: batch.length };
  let freed = 0;
  const failures = [];
  try {
    for (let start = 0; start < batch.length; start += CLEAR_BATCH_SIZE) {
      const rooms = batch.slice(start, start + CLEAR_BATCH_SIZE);
      const results = await call("storage/attachments/clear-batch", {
        rooms: rooms.map(({ room_id, ids }) => ({ room_id, ids })),
      });
      for (const result of results) {
        const room = rooms.find(item => item.room_id === result.room_id);
        if (result.error) failures.push(t("{room}：{reason}", { room: room.title, reason: result.error }));
        else {
          accept_result(room, result);
          freed += result.freed_bytes;
          if (result.cleared.length < room.ids.length) {
            clearing.delete(room.room_id);
            await read_room(room.room_id).catch(failure => failures.push(t("{room}：{reason}", { room: room.title, reason: failure.message })));
          }
        }
      }
      progress.value.done += results.length;
    }
    notify(failures.length ? "warning" : "info", [t("已释放 {size}", { size: format_storage_bytes(freed) }), ...failures].join("\n"));
    await load_storage({ quiet: true });
  } catch (failure) {
    notify("error", failure.message);
  } finally {
    for (const room of batch) clearing.delete(room.room_id);
    progress.value = null;
  }
}

/** Clear the selection of the rooms matching the search. */
function clear_visible() {
  for (const room of visible_rooms.value) chosen.delete(room.room_id);
}

function toggle_type(key) {
  if (!opened_types.delete(key)) opened_types.add(key);
}
</script>

<template>
  <div class="attachment-tree">
    <div class="tree-actions">
      <input v-model="query" class="panel-input tree-search" type="search" :placeholder="t('按房间名搜索')" :aria-label="t('按房间名搜索')" spellcheck="false">
      <button type="button" class="panel-button is-outline is-small" :disabled="!!progress || !visible_rooms.length"
        @click="select_all">{{ t("全选") }}</button>
      <button type="button" class="panel-button is-plain is-small" :disabled="!!progress || !selected.length"
        @click="clear_visible">{{ t("取消全选") }}</button>
    </div>
    <fieldset class="tree-list">
    <p v-if="!visible_rooms.length" class="tree-type-row">{{ t("没有匹配的房间") }}</p>
    <div v-for="room in visible_rooms" :key="room.room_id" class="attachment-room">
      <div class="panel-row room-head" :aria-busy="clearing.has(room.room_id)">
        <input type="checkbox" :aria-label="title(room)"
          :checked="room_items(room).length > 0 && room_count(room) === room_items(room).length"
          :indeterminate.prop="room_count(room) > 0 && room_count(room) < room_items(room).length"
          :disabled="clearing.has(room.room_id) || room_items(room).length === 0"
          @change="select_files(room.room_id, room_items(room), $event.target.checked)">
        <div class="panel-tile"><UIcon name="i-lucide-paperclip" /></div>
        <div class="panel-main">
          <div class="panel-title">
            <span>{{ title(room) }}</span>
            <span class="panel-tag is-gray">{{ format_storage_bytes(room.bytes) }}</span>
          </div>
          <span class="panel-sub">{{ t("{count} 个附件 · 最近 {date}", { count: room.count, date: format_date(room.latest_at) }) }}</span>
        </div>
        <button type="button" class="panel-button is-outline is-small tree-expand" :aria-expanded="opened.has(room.room_id)"
          :aria-label="opened.has(room.room_id) ? t('收起') : t('管理附件')" @click="toggle_room(room.room_id)">
          <UIcon :name="opened.has(room.room_id) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />
        </button>
      </div>
      <div v-if="opened.has(room.room_id)" class="attachment-types" :aria-busy="fetching.has(room.room_id)">
        <div v-if="!files.has(room.room_id) && fetching.has(room.room_id)" class="tree-type-row">
          <USkeleton class="h-4 w-2/3" :aria-label="t('正在读取附件…')" />
        </div>
        <p v-else-if="!files.has(room.room_id)" class="tree-type-row">
          <button type="button" class="panel-button is-outline is-small" @click="read_room(room.room_id).catch(failure => notify('error', failure.message))">{{ t("重试") }}</button>
        </p>
        <p v-else-if="!groups.get(room.room_id)?.length" class="tree-type-row">{{ t("本房间没有可清理的附件") }}</p>
        <div v-for="group in groups.get(room.room_id)" :key="group.type">
          <div class="tree-type-row">
            <input type="checkbox" :aria-label="group.label"
              :checked="selection_count(room.room_id, group.items) === group.items.length"
              :indeterminate.prop="selection_count(room.room_id, group.items) > 0 && selection_count(room.room_id, group.items) < group.items.length"
              :disabled="clearing.has(room.room_id)" @change="select_files(room.room_id, group.items, $event.target.checked)">
            <button type="button" class="tree-type-toggle" :aria-expanded="opened_types.has(room.room_id + ':' + group.type)"
              @click="toggle_type(room.room_id + ':' + group.type)">
              <UIcon :name="opened_types.has(room.room_id + ':' + group.type) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />
              <span>{{ group.label }}</span>
              <small>{{ t("{count} 项", { count: group.items.length }) }} · {{ format_storage_bytes(group.bytes) }}</small>
            </button>
          </div>
          <div v-if="opened_types.has(room.room_id + ':' + group.type)" class="tree-files">
            <label v-for="file in group.items" :key="file.id" class="tree-file">
              <input type="checkbox" :aria-label="file.file_name" :checked="checked(room.room_id, file.id)" :disabled="clearing.has(room.room_id)"
                @change="select_files(room.room_id, [file], $event.target.checked)">
              <span :title="file.file_name">{{ file.file_name }}</span>
              <small>#{{ file.number }} · {{ format_date(file.created_at, { month: "2-digit", day: "2-digit" }) }}</small>
              <small>{{ format_storage_bytes(file.size) }}</small>
            </label>
          </div>
        </div>
      </div>
    </div>
    </fieldset>
    <footer class="tree-footer">
      <div v-if="progress" class="tree-track" aria-hidden="true">
        <div class="tree-fill" :style="{ transform: 'scaleX(' + progress.done / progress.total + ')' }"></div>
      </div>
      <span aria-live="polite">
        <template v-if="!progress">{{ summary }}</template>
        <template v-else-if="progress.done === progress.total">{{ t("正在刷新存储用量…") }}</template>
        <template v-else>{{ t("已处理 {done} / {total} 个房间", progress) }}</template>
      </span>
      <button type="button" class="panel-button is-outline is-small is-danger" :disabled="!selected.length || !!progress"
        :aria-busy="!!progress" @click="confirmation = selected">
        <span :class="{ invisible: progress }" :aria-hidden="!!progress">{{ t("清理所选附件") }}</span>
        <span v-if="progress" class="tree-busy"><span class="tree-spinner" aria-hidden="true"></span>{{ t("清理中…") }}</span>
      </button>
    </footer>
  </div>
  <UModal :open="!!confirmation" :title="t('清理所选附件')" @update:open="open => { if (!open) confirmation = null; }">
    <template #body>
      <p>{{ t("只清理附件原件，房间和消息会保留。清理后不能恢复原件。") }}</p>
      <ul class="tree-confirm-list">
        <li v-for="room in confirmation" :key="room.room_id">
          {{ t("{room}：{count} 个附件 · {size}", { room: room.title, count: room.ids.length, size: format_storage_bytes(room.size) }) }}
        </li>
      </ul>
      <div class="panel-form-foot">
        <button type="button" class="panel-button is-plain" @click="confirmation = null">{{ t("取消") }}</button>
        <button type="button" class="panel-button is-primary tree-confirm" @click="clear_confirmed">{{ t("确认清理（无法撤销）") }}</button>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.attachment-tree { padding-bottom: 4px; }
.tree-actions { display: flex; align-items: center; gap: 8px; padding: 8px 0; border-top: 1px solid var(--panel-line); border-bottom: 1px solid var(--panel-line); }
.tree-actions > button { flex: none; }
.tree-search { flex: 1; min-width: 0; max-width: 280px; height: 32px; font-size: 13px; }
.tree-list { min-width: 0; margin: 0; padding: 0 12px; border: 0; max-height: min(50dvh, 560px); overflow-y: auto; scrollbar-gutter: stable; }
.tree-list input[type="checkbox"] { width: 16px; height: 16px; flex: none; margin: 0; accent-color: var(--panel-blue); }
.attachment-room + .attachment-room { border-top: 1px solid var(--panel-line); }
.room-head { gap: 10px; }
.panel-button.tree-expand { flex: none; width: 34px; justify-content: center; padding: 0; }
.attachment-types { padding: 0 0 12px 24px; }
.tree-type-row, .tree-type-toggle, .tree-file { display: flex; align-items: center; gap: 8px; min-height: 34px; font-size: 13px; }
.tree-type-toggle { min-width: 0; flex: 1; text-align: start; cursor: pointer; }
.tree-type-toggle small, .tree-file small { flex: none; color: var(--panel-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.tree-type-toggle small { margin-left: auto; }
.tree-files { max-height: 320px; overflow-y: auto; scrollbar-gutter: stable; padding-left: 22px; }
.tree-file { cursor: pointer; }
.tree-file span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tree-footer { position: sticky; z-index: 1; bottom: 0; display: flex; align-items: center; justify-content: space-between; gap: 10px; background: #fff; border-top: 1px solid var(--panel-line); min-height: 54px; padding: 8px 0; font-size: 13px; }
.tree-footer button { flex: none; position: relative; }
.tree-footer button[aria-busy="true"] { opacity: 1; color: #1d4ed8; background: #eff6ff; border-color: #bfdbfe; cursor: progress; }
.tree-busy { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 6px; }
.tree-spinner { width: 15px; height: 15px; border: 2px solid #bfdbfe; border-top-color: currentColor; border-right-color: currentColor; border-radius: 50%; animation: tree-spin .75s linear infinite; }
.tree-track { position: absolute; inset: -1px 0 auto; height: 4px; overflow: hidden; border-radius: 4px; background: #dbeafe; }
.tree-fill { height: 100%; background: var(--panel-blue); transform-origin: left; transition: transform .24s ease-out; }
.tree-track::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, transparent, #ffffffbf, transparent); animation: tree-sweep 1.6s ease-in-out infinite; }
@keyframes tree-spin { to { transform: rotate(1turn); } }
@keyframes tree-sweep { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
@media (prefers-reduced-motion: reduce) {
  .tree-spinner, .tree-track::after { animation: none; }
  .tree-fill { transition: none; }
}
.tree-confirm-list { max-height: 42vh; overflow: auto; margin-top: 12px; }
.panel-button.tree-confirm, .panel-button.tree-confirm:hover:not(:disabled) { background: var(--panel-red); }
@media (max-width: 540px) {
  .tree-footer { min-height: calc(2lh + 17px); }
  .room-head > .panel-tile, .tree-file small:first-of-type { display: none; }
  .attachment-types { padding-left: 18px; }
  .tree-files { padding-left: 16px; }
}
</style>
