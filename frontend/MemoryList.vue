<script setup>
/**
 * Unified flat memory list shared by Experience -> Memory (host.jsonl) and MOSS windows (main / private / group).
 * Consumes the canonical memory_store snapshot shape:
 * { items, revision, expected_hash, expired_ids, resident_ids, on_demand_ids, resident_bytes, bytes, limit, resident_text, migrated, error }
 */
import { computed, nextTick, ref, watch } from "vue";
import { MEMORY_RENEW_DAYS, renewed_day, short_expiry_day } from "./experience-docs.js";
import { t } from "./i18n.js";

const props = defineProps({
  memory: { type: Object, default: null },
  loading: Boolean,
  editable: { type: Boolean, default: true },
  /** "host" | "steward" | "steward_private" | "steward_group" */
  windowKind: { type: String, default: "host" },
  /** When set (e.g. "m123abc"), scrolls to and highlights that entry. */
  highlightId: { type: String, default: "" },
  /** When true, displays a fixed bottom bar outside the scroll container to return to Clear Conversation step 2. */
  clearFlow: Boolean,
  /** When true, fills the host page height with an independent scroll region (used by ChannelWorkspace MOSS tab). */
  paged: Boolean,
  /** Optional default expiry days for new entries (host defaults to 30; MOSS omits expiry). */
  defaultExpiryDays: { type: Number, default: 0 },
  reload: { type: Function, required: true },
  append: { type: Function, required: true },
  edit: { type: Function, required: true },
  remove: { type: Function, required: true },
  renew: { type: Function, required: true },
});

const emit = defineEmits(["open-message", "return-clear"]);

const LEGACY_PINNED_GROUPS = new Set(["preferences", "rules", "focus"]);

const active_filter = ref("all"); // "all" | "expired"
const adding = ref(false);
const add_text = ref("");
const add_expiry = ref("");
const add_pinned = ref(false);
const add_input = ref(null);

const editing_id = ref("");
const edit_text = ref("");
const edit_expiry = ref("");
const edit_input = ref(null);
const busy_ids = ref(new Set());
const saving_add = ref(false);

const is_main = computed(() => props.windowKind === "steward");
const items = computed(() => Array.isArray(props.memory?.items) ? props.memory.items : []);
const expired_set = computed(() => new Set(Array.isArray(props.memory?.expired_ids) ? props.memory.expired_ids : []));
const on_demand_set = computed(() => new Set(Array.isArray(props.memory?.on_demand_ids) ? props.memory.on_demand_ids : []));
const limit_bytes = computed(() => Number(props.memory?.limit) || (is_main.value ? 4096 : 1024));
const resident_bytes = computed(() => Number(props.memory?.resident_bytes) || 0);
const total_bytes = computed(() => Number(props.memory?.bytes) || 0);
const has_on_demand = computed(() => on_demand_set.value.size > 0);
const is_over_limit = computed(() => has_on_demand.value || total_bytes.value > limit_bytes.value);

const item_pinned = (item) => (
  typeof item?.pinned === "boolean"
    ? item.pinned
    : LEGACY_PINNED_GROUPS.has(item?.group)
);

const active_items = computed(() => items.value.filter((item) => !expired_set.value.has(item.id)));
const expired_items = computed(() => items.value.filter((item) => expired_set.value.has(item.id)));
const total_count = computed(() => active_items.value.length);
const expired_count = computed(() => expired_items.value.length);

// If all expired items are removed or renewed while on the expired tab, fall back to "all".
watch(expired_count, (count) => {
  if (count === 0 && active_filter.value === "expired") active_filter.value = "all";
});

const visible_items = computed(() => active_filter.value === "expired" ? expired_items.value : active_items.value);
const tier_sections = computed(() => {
  if (!is_main.value || active_filter.value === "expired") return [];
  const pinned_list = active_items.value.filter((item) => item_pinned(item));
  const detail_list = active_items.value.filter((item) => !item_pinned(item));
  return [
    { id: "pinned", label: () => t("方向（置顶）"), items: pinned_list },
    { id: "detail", label: () => t("细节（按需）"), items: detail_list },
  ].filter((section) => section.items.length > 0);
});
const show_tiered = computed(() => is_main.value && active_filter.value !== "expired");
const no_cache_loading = computed(() => !props.memory && props.loading);
const no_cache_error = computed(() => Boolean(props.memory?.error && !items.value.length));
const bg_error = computed(() => Boolean(props.memory?.error && !no_cache_error.value));
const is_group = computed(() => props.windowKind === "steward_group");

const resident_banner_text = computed(() => t(
  "常驻上下文上限 {limit} B（当前常驻 {resident} B，未过期合计 {total} B）。超出部分标为「按需读取」，仍会完整保存并可通过命令读取；精简后可全部常驻。",
  { limit: limit_bytes.value, resident: resident_bytes.value, total: total_bytes.value },
));

// Highlight jump (e.g. from citation memory:m12345)
const highlighted = ref("");
let highlight_timer = 0;
watch([() => props.highlightId, items], ([target_id]) => {
  if (!target_id || !items.value.length) return;
  const found = items.value.find((item) => item.id === target_id);
  if (!found) return;
  active_filter.value = expired_set.value.has(target_id) ? "expired" : "all";
  highlighted.value = target_id;
  clearTimeout(highlight_timer);
  highlight_timer = setTimeout(() => { highlighted.value = ""; }, 3500);
  nextTick(() => {
    document.getElementById(`memory-item-${target_id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  });
}, { immediate: true });

function set_busy(id, on) {
  const next = new Set(busy_ids.value);
  if (on) next.add(id);
  else next.delete(id);
  busy_ids.value = next;
}

function focus_ref(target) {
  const el = Array.isArray(target) ? target[0] : target;
  if (!el) return;
  sync_textarea_height(el);
  if (typeof el.focus === "function") el.focus();
}

function sync_textarea_height(target) {
  const el = Array.isArray(target) ? target[0] : target;
  if (!el || !el.style) return;
  el.style.height = "auto";
  // Account for top/bottom 1px borders under border-box sizing so the text never scrolls or clips.
  el.style.height = `${Math.max(el.scrollHeight + 2, 68)}px`;
}

function open_add() {
  if (!props.editable || saving_add.value) return;
  editing_id.value = "";
  add_text.value = "";
  add_expiry.value = props.defaultExpiryDays > 0 ? renewed_day(props.defaultExpiryDays) : "";
  add_pinned.value = false;
  adding.value = true;
  nextTick(() => focus_ref(add_input.value));
}

function cancel_add() {
  adding.value = false;
  add_text.value = "";
  add_expiry.value = "";
  add_pinned.value = false;
}

async function submit_add() {
  const text = add_text.value.replace(/\r\n/g, "\n").trim();
  if (!text || saving_add.value || !props.editable) return;
  saving_add.value = true;
  try {
    const payload = { text };
    if (is_main.value) payload.pinned = Boolean(add_pinned.value);
    if (add_expiry.value) payload.expires_at = add_expiry.value;
    else if (props.defaultExpiryDays > 0) payload.expires_at = null;
    const ok = await props.append(payload);
    if (ok) cancel_add();
  } finally {
    saving_add.value = false;
  }
}

function open_edit(item) {
  if (!props.editable || busy_ids.value.has(item.id)) return;
  adding.value = false;
  editing_id.value = item.id;
  edit_text.value = item.text || "";
  edit_expiry.value = item.expires_at || "";
  nextTick(() => focus_ref(edit_input.value));
}

function cancel_edit() {
  editing_id.value = "";
  edit_text.value = "";
  edit_expiry.value = "";
}

async function submit_edit(item) {
  const text = edit_text.value.replace(/\r\n/g, "\n").trim();
  if (!text || busy_ids.value.has(item.id) || !props.editable) return;
  set_busy(item.id, true);
  try {
    const next_expiry = edit_expiry.value ? edit_expiry.value : (item.expires_at ? null : undefined);
    const payload = { id: item.id, text };
    if (next_expiry !== undefined) payload.expires_at = next_expiry;
    const ok = await props.edit(payload);
    if (ok) cancel_edit();
  } finally {
    set_busy(item.id, false);
  }
}

async function toggle_pin(item) {
  if (!props.editable || !is_main.value || busy_ids.value.has(item.id)) return;
  set_busy(item.id, true);
  try {
    await props.edit({ id: item.id, text: item.text, pinned: !item_pinned(item) });
  } finally {
    set_busy(item.id, false);
  }
}

async function do_renew(item, days) {
  if (!props.editable || busy_ids.value.has(item.id)) return;
  const target_day = renewed_day(days);
  set_busy(item.id, true);
  try {
    await props.renew({ id: item.id, expires_at: target_day });
  } finally {
    set_busy(item.id, false);
  }
}

function renew_menu_items(item) {
  const current = item.expires_at || "";
  const presets = MEMORY_RENEW_DAYS.map((days) => {
    const target_day = renewed_day(days);
    const same = Boolean(current && target_day === current);
    return {
      label: same
        ? t("从现在起 {count} 天（到 {date} · 当前）", { count: days, date: short_expiry_day(target_day) })
        : t("从现在起 {count} 天（到 {date}）", { count: days, date: short_expiry_day(target_day) }),
      disabled: same,
      onSelect: () => do_renew(item, days),
    };
  });
  return [
    presets,
    [{ label: t("自定义日期…"), icon: "i-lucide-calendar", onSelect: () => open_edit(item) }],
  ];
}

function has_meta(item) {
  return Boolean(
    on_demand_set.value.has(item.id)
    || item.expires_at
    || (item.source?.room_id && item.source?.message_id),
  );
}

function item_menu_items(item) {
  const primary = [
    { label: t("编辑"), icon: "i-lucide-pencil", disabled: busy_ids.value.has(item.id), onSelect: () => open_edit(item) },
  ];
  if (is_main.value) {
    const pinned = item_pinned(item);
    primary.push({
      label: pinned ? t("取消置顶") : t("置顶"),
      icon: pinned ? "i-lucide-pin-off" : "i-lucide-pin",
      disabled: busy_ids.value.has(item.id),
      onSelect: () => toggle_pin(item),
    });
  }
  const groups = [primary];
  if (item.expires_at) {
    groups.push(...renew_menu_items(item).map((group) => group.map((entry) => ({
      ...entry,
      disabled: Boolean(entry.disabled || busy_ids.value.has(item.id)),
    }))));
  }
  groups.push([
    { label: t("删除"), icon: "i-lucide-trash-2", color: "error", disabled: busy_ids.value.has(item.id), onSelect: () => do_remove(item) },
  ]);
  return groups;
}

async function do_remove(item) {
  if (!props.editable || busy_ids.value.has(item.id)) return;
  set_busy(item.id, true);
  try {
    await props.remove({ id: item.id });
  } finally {
    set_busy(item.id, false);
  }
}

function on_form_keydown(event, submit_fn, cancel_fn) {
  if (event.isComposing) return;
  if (event.key === "Escape") {
    event.preventDefault();
    cancel_fn();
  } else if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    submit_fn();
  }
}
</script>

<template>
  <section class="ml-root" :class="{ 'is-paged': paged || clearFlow }" :aria-label="t('记忆')">
    <div class="ml-scroll">
    <header class="ml-toolbar">
      <div class="ml-filters" role="tablist" :aria-label="t('记忆筛选')">
        <button type="button" role="tab" class="ml-filter-btn" :aria-selected="active_filter === 'all'"
          @click="active_filter = 'all'">
          {{ t("全部 · {count}", { count: total_count }) }}
        </button>
        <button v-if="expired_count > 0" type="button" role="tab" class="ml-filter-btn is-expired-tab"
          :aria-selected="active_filter === 'expired'" @click="active_filter = 'expired'">
          {{ t("已到期 · {count}", { count: expired_count }) }}
        </button>
      </div>
      <span v-if="is_group" class="ml-scope-hint">{{ t("本群共享读取") }}</span>
      <div class="ml-toolbar-right">
        <UButton v-if="bg_error" size="xs" color="error" variant="ghost" :label="t('重试')" @click="reload()" />
        <UButton size="xs" color="neutral" variant="soft" icon="i-lucide-plus" :label="t('新增')"
          :disabled="!editable || adding || no_cache_loading" @click="open_add" />
      </div>
    </header>

    <div v-if="is_over_limit && !no_cache_loading" class="ml-resident-note" role="status">
      <UIcon name="i-lucide-info" class="ml-resident-icon" aria-hidden="true" />
      <span>{{ resident_banner_text }}</span>
    </div>

    <form v-if="adding" class="ml-editor" @submit.prevent="submit_add">
      <textarea ref="add_input" v-model="add_text" class="ml-textarea" rows="3"
        :placeholder="windowKind === 'host' ? t('写下一条需要主持人记住的观察或事实') : t('写下一条需要 MOSS 记住的内容')"
        :aria-label="t('记忆内容')" :disabled="saving_add"
        @input="sync_textarea_height($event.target)"
        @keydown="on_form_keydown($event, submit_add, cancel_add)" />
      <div class="ml-editor-foot">
        <div class="ml-editor-meta">
          <label class="ml-expiry-field">
            <span>{{ t("到期") }}</span>
            <input v-model="add_expiry" type="date" :aria-label="t('到期日期')" :disabled="saving_add" />
            <button v-if="add_expiry" type="button" class="ml-clear-date" :aria-label="t('取消到期日')" :title="t('取消到期日')"
              @click="add_expiry = ''">
              <UIcon name="i-lucide-x" />
            </button>
          </label>
          <label v-if="is_main" class="ml-pin-field">
            <input v-model="add_pinned" type="checkbox" :disabled="saving_add" />
            <span>{{ t("置顶为方向（每次唤醒都带）") }}</span>
          </label>
        </div>
        <div class="ml-editor-actions">
          <UButton size="xs" color="neutral" variant="ghost" :label="t('取消')" :disabled="saving_add" @click="cancel_add" />
          <UButton type="submit" size="xs" :label="t('保存')" :loading="saving_add" :disabled="!add_text.trim() || saving_add" />
        </div>
      </div>
    </form>

    <div v-if="no_cache_loading" class="ml-skeleton" role="status" :aria-label="t('正在读取…')">
      <USkeleton v-for="i in 4" :key="i" class="h-5 w-full" />
    </div>

    <div v-else-if="no_cache_error" class="ml-empty" role="alert">
      <UIcon name="i-lucide-triangle-alert" class="ml-empty-icon is-error" aria-hidden="true" />
      <p>{{ t("读不到记忆：{error}", { error: memory?.error }) }}</p>
      <UButton size="xs" icon="i-lucide-refresh-cw" :label="t('重试读取')" :loading="loading" @click="reload()" />
    </div>

    <div v-else-if="!visible_items.length && !adding" class="ml-empty">
      <p>{{ active_filter === "expired"
        ? t("没有已到期的记忆。")
        : (windowKind === "host" ? t("还没有记忆。点击「新增」记下观察，或在房主确认提议后自动出现。") : t("还没有记忆。点击「新增」记录长期偏好或约定。")) }}</p>
    </div>

    <div v-else-if="show_tiered" class="ml-groups">
      <section v-for="section in tier_sections" :key="section.id" class="ml-group-section">
        <h3 class="ml-group-head">
          <span>{{ section.label() }}</span>
          <span class="ml-group-count">{{ section.items.length }}</span>
        </h3>
        <ul class="ml-list">
          <li v-for="item in section.items" :key="item.id" :id="`memory-item-${item.id}`" class="ml-row"
            :class="{
              'is-expired': expired_set.has(item.id),
              'is-on-demand': on_demand_set.has(item.id),
              'is-highlighted': highlighted === item.id,
              'is-editing': editing_id === item.id,
              'has-actions': editable,
            }">
            <form v-if="editing_id === item.id" class="ml-editor is-inline" @submit.prevent="submit_edit(item)">
              <textarea ref="edit_input" v-model="edit_text" class="ml-textarea" rows="3"
                :aria-label="t('记忆内容')" :disabled="busy_ids.has(item.id)"
                @input="sync_textarea_height($event.target)"
                @keydown="on_form_keydown($event, () => submit_edit(item), cancel_edit)" />
              <div class="ml-editor-foot">
                <div class="ml-editor-meta">
                  <label class="ml-expiry-field">
                    <span>{{ t("到期") }}</span>
                    <input v-model="edit_expiry" type="date" :aria-label="t('到期日期')" :disabled="busy_ids.has(item.id)" />
                    <button v-if="edit_expiry" type="button" class="ml-clear-date" :aria-label="t('取消到期日')" :title="t('取消到期日')"
                      @click="edit_expiry = ''">
                      <UIcon name="i-lucide-x" />
                    </button>
                  </label>
                </div>
                <div class="ml-editor-actions">
                  <UButton size="xs" color="neutral" variant="ghost" :label="t('取消')" :disabled="busy_ids.has(item.id)" @click="cancel_edit" />
                  <UButton type="submit" size="xs" :label="t('保存')" :loading="busy_ids.has(item.id)" :disabled="!edit_text.trim() || busy_ids.has(item.id)" />
                </div>
              </div>
            </form>

            <template v-else>
              <div class="ml-row-head">
                <p class="ml-text">{{ item.text }}</p>
                <UDropdownMenu v-if="editable" :items="item_menu_items(item)"
                  :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                  <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-ellipsis"
                    class="ml-more" :aria-label="t('更多操作')" :title="t('更多操作')"
                    :loading="busy_ids.has(item.id)" :disabled="busy_ids.has(item.id)" />
                </UDropdownMenu>
              </div>
              <div v-if="has_meta(item)" class="ml-meta">
                <span v-if="on_demand_set.has(item.id)" class="ml-tag is-on-demand">{{ t("按需读取") }}</span>
                <span v-if="item.expires_at" class="ml-expiry" :class="{ 'is-expired': expired_set.has(item.id) }">
                  {{ t("至 {date}", { date: item.expires_at }) }}
                </span>
                <button v-if="item.source?.room_id && item.source?.message_id" type="button" class="ml-source"
                  :title="t('跳到来源消息 #{id}', { id: item.source.message_id })"
                  @click="emit('open-message', { room_id: item.source.room_id, message_id: item.source.message_id })">
                  #{{ item.source.message_id }}
                </button>
              </div>
            </template>
          </li>
        </ul>
      </section>
    </div>

    <ul v-else class="ml-list">
      <li v-for="item in visible_items" :key="item.id" :id="`memory-item-${item.id}`" class="ml-row"
        :class="{
          'is-expired': expired_set.has(item.id),
          'is-on-demand': on_demand_set.has(item.id),
          'is-highlighted': highlighted === item.id,
          'is-editing': editing_id === item.id,
          'has-actions': editable,
        }">
        <form v-if="editing_id === item.id" class="ml-editor is-inline" @submit.prevent="submit_edit(item)">
          <textarea ref="edit_input" v-model="edit_text" class="ml-textarea" rows="3"
            :aria-label="t('记忆内容')" :disabled="busy_ids.has(item.id)"
            @input="sync_textarea_height($event.target)"
            @keydown="on_form_keydown($event, () => submit_edit(item), cancel_edit)" />
          <div class="ml-editor-foot">
            <div class="ml-editor-meta">
              <label class="ml-expiry-field">
                <span>{{ t("到期") }}</span>
                <input v-model="edit_expiry" type="date" :aria-label="t('到期日期')" :disabled="busy_ids.has(item.id)" />
                <button v-if="edit_expiry" type="button" class="ml-clear-date" :aria-label="t('取消到期日')" :title="t('取消到期日')"
                  @click="edit_expiry = ''">
                  <UIcon name="i-lucide-x" />
                </button>
              </label>
            </div>
            <div class="ml-editor-actions">
              <UButton size="xs" color="neutral" variant="ghost" :label="t('取消')" :disabled="busy_ids.has(item.id)" @click="cancel_edit" />
              <UButton type="submit" size="xs" :label="t('保存')" :loading="busy_ids.has(item.id)" :disabled="!edit_text.trim() || busy_ids.has(item.id)" />
            </div>
          </div>
        </form>

        <template v-else>
          <div class="ml-row-head">
            <p class="ml-text">{{ item.text }}</p>
            <UDropdownMenu v-if="editable" :items="item_menu_items(item)"
              :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-ellipsis"
                class="ml-more" :aria-label="t('更多操作')" :title="t('更多操作')"
                :loading="busy_ids.has(item.id)" :disabled="busy_ids.has(item.id)" />
            </UDropdownMenu>
          </div>
          <div v-if="has_meta(item)" class="ml-meta">
            <span v-if="on_demand_set.has(item.id)" class="ml-tag is-on-demand">{{ t("按需读取") }}</span>
            <span v-if="item.expires_at" class="ml-expiry" :class="{ 'is-expired': expired_set.has(item.id) }">
              {{ t("至 {date}", { date: item.expires_at }) }}
            </span>
            <button v-if="item.source?.room_id && item.source?.message_id" type="button" class="ml-source"
              :title="t('跳到来源消息 #{id}', { id: item.source.message_id })"
              @click="emit('open-message', { room_id: item.source.room_id, message_id: item.source.message_id })">
              #{{ item.source.message_id }}
            </button>
          </div>
        </template>
      </li>
    </ul>
    </div>

    <footer v-if="clearFlow" class="ml-clear-bar">
      <span class="ml-clear-hint">{{ t("清空前核对") }}</span>
      <div class="ml-clear-actions">
        <UButton size="xs" color="neutral" variant="ghost" :label="t('返回')" @click="emit('return-clear', { step: 1 })" />
        <UButton size="xs" class="channel-primary-button" :label="t('已核对，继续清空')" :disabled="adding || Boolean(editing_id)" @click="emit('return-clear', { step: 2 })" />
      </div>
    </footer>
  </section>
</template>

<style scoped>
.ml-root {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  gap: 0;
}

.ml-root.is-paged {
  flex: 1;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}

.ml-scroll {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
}

.ml-root.is-paged .ml-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable both-edges;
  padding: 16px max(24px, calc((100% - 880px) / 2)) 32px;
}

@media (max-width: 640px) {
  .ml-root.is-paged .ml-scroll {
    padding: 10px 14px 24px;
  }
}

.ml-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 40px;
  padding: 6px 0 8px;
  border-bottom: 1px solid var(--ui-border-muted);
  min-width: 0;
  flex-wrap: nowrap;
}

.ml-filters {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex-shrink: 0;
}

.ml-filter-btn {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 9px;
  border-radius: 6px;
  font-size: 13px;
  color: var(--ui-text-muted);
  white-space: nowrap;
  cursor: pointer;
}

@media (hover: hover) {
  .ml-filter-btn:hover {
    background: color-mix(in srgb, var(--ui-text) 5%, transparent);
    color: var(--ui-text-highlighted);
  }
}

.ml-filter-btn[aria-selected="true"] {
  background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 12%, transparent);
  color: var(--ui-text-highlighted);
  font-weight: 600;
}

.ml-filter-btn.is-expired-tab[aria-selected="true"] {
  background: color-mix(in srgb, var(--ui-warning, #e0a33a) 15%, transparent);
  color: light-dark(#9a6700, #f3c46b);
}

.ml-scope-hint {
  font-size: 12px;
  color: light-dark(#9a6700, #f3c46b);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.ml-toolbar-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-inline-start: auto;
  flex-shrink: 0;
}

.ml-resident-note {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 0;
  border-bottom: 1px solid var(--ui-border-muted);
  font-size: 12px;
  line-height: 1.5;
  color: light-dark(#8a5a00, #f3c46b);
}

.ml-resident-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  margin-top: 2px;
}

.ml-editor {
  display: grid;
  gap: 8px;
  padding: 12px 0;
  border-bottom: 1px solid var(--ui-border-muted);
}

.ml-editor.is-inline {
  gap: 6px;
  padding: 0;
  border-bottom: 0;
}

.ml-textarea {
  box-sizing: border-box;
  width: 100%;
  min-height: 68px;
  padding: 8px 10px;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: var(--ui-bg);
  color: var(--ui-text-highlighted);
  font: inherit;
  font-size: 14px;
  line-height: 1.6;
  resize: vertical;
  outline: none;
}

.ml-editor.is-inline .ml-textarea {
  width: calc(100% + 22px);
  margin: -9px -11px 0;
  overflow-y: hidden;
}

.ml-row.has-actions .ml-editor.is-inline .ml-textarea {
  /* Reserve the exact 32px slot of the quiet ellipsis button so Edit never reflows lines. */
  width: calc(100% - 32px + 22px);
}

.ml-textarea:focus {
  border-color: var(--channel-accent, var(--ui-primary));
}

.ml-editor-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ml-editor-meta {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ml-pin-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ui-text-muted);
  cursor: pointer;
}

.ml-pin-field input {
  accent-color: var(--channel-accent, var(--ui-primary));
  cursor: pointer;
}

.ml-groups {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ml-group-section {
  display: flex;
  flex-direction: column;
}

.ml-group-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  padding: 12px 0 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--ui-text-muted);
  border: 0;
  background: transparent;
  text-align: left;
}

.ml-group-head.is-toggle {
  cursor: pointer;
  width: fit-content;
}

@media (hover: hover) {
  .ml-group-head.is-toggle:hover {
    color: var(--ui-text-highlighted);
  }
}

.ml-group-chevron {
  width: 14px;
  height: 14px;
  transition: transform 0.15s ease;
}

.ml-group-chevron.is-open {
  transform: rotate(90deg);
}

.ml-group-count {
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  opacity: 0.78;
}

.ml-expiry-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ui-text-muted);
}

.ml-expiry-field input {
  padding: 3px 6px;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: var(--ui-bg);
  color: var(--ui-text-highlighted);
  font-size: 12px;
}

.ml-clear-date {
  display: inline-grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 4px;
  color: var(--ui-text-muted);
  cursor: pointer;
}

.ml-clear-date:hover {
  background: color-mix(in srgb, var(--ui-text) 8%, transparent);
  color: var(--ui-text-highlighted);
}

.ml-editor-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-inline-start: auto;
}

.ml-skeleton {
  display: grid;
  gap: 12px;
  padding: 16px 0;
}

.ml-empty {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
  padding: 20px 0;
  color: var(--ui-text-muted);
  font-size: 13px;
  line-height: 1.6;
}

.ml-empty p {
  margin: 0;
}

.ml-empty-icon.is-error {
  width: 18px;
  height: 18px;
  color: var(--ui-error, #f05252);
}

.ml-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.ml-row {
  display: grid;
  gap: 6px;
  padding: 12px 0;
  border-bottom: 1px solid var(--ui-border-muted);
  min-width: 0;
  transition: background 0.25s ease;
}

.ml-row.is-highlighted {
  background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 12%, transparent);
  padding-inline: 8px;
  margin-inline: -8px;
  border-radius: 6px;
}

.ml-row.is-expired .ml-text {
  opacity: 0.58;
}

.ml-row-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}

.ml-text {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
  color: var(--ui-text-highlighted);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.ml-meta {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  min-height: 20px;
  font-size: 12px;
  color: var(--ui-text-muted);
  min-width: 0;
}

.ml-tag.is-on-demand {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 500;
  background: color-mix(in srgb, var(--ui-warning, #e0a33a) 16%, transparent);
  color: light-dark(#8a5a00, #f3c46b);
  white-space: nowrap;
}

.ml-expiry {
  font-size: 12px;
  color: var(--ui-text-muted);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.ml-expiry.is-expired {
  color: light-dark(#9a6700, #f3c46b);
}

.ml-source {
  padding: 0 4px;
  border-radius: 4px;
  font-size: 12px;
  color: var(--channel-accent, var(--ui-primary));
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

@media (hover: hover) {
  .ml-source:hover {
    background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 12%, transparent);
    text-decoration: underline;
  }
}

.ml-more {
  flex-shrink: 0;
  width: 28px;
  height: 24px;
  margin-top: -1px;
  margin-inline-end: -4px;
  padding: 0;
  justify-content: center;
  opacity: 0.48;
  transition: opacity 0.15s ease;
}

.ml-row:hover .ml-more,
.ml-row:focus-within .ml-more,
.ml-more[data-state="open"],
.ml-more[aria-expanded="true"] {
  opacity: 1;
}

@media (hover: hover) {
  .ml-more {
    opacity: 0.28;
  }
}

.ml-clear-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-height: 52px;
  padding: 10px max(24px, calc((100% - 880px) / 2)) calc(10px + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--ui-border-muted);
  background: var(--ui-bg-elevated);
}

@media (max-width: 640px) {
  .ml-clear-bar {
    padding-inline: 14px;
  }
}

.ml-clear-hint {
  font-size: 12px;
  font-weight: 600;
  color: light-dark(#9a6700, #f3c46b);
}

.ml-clear-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

@media (max-width: 640px) {
  .ml-toolbar {
    gap: 6px;
  }
  .ml-filter-btn {
    padding: 0 7px;
    font-size: 12px;
  }
  .ml-scope-hint {
    font-size: 11px;
  }
}
</style>
