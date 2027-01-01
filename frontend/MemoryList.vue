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
const active_category = ref("work"); // "work" | "rule" (main window only)
const search_query = ref("");
const adding = ref(false);
const add_text = ref("");
const add_expiry_mode = ref("none"); // "none" | "7" | "14" | "30" | "custom"
const add_custom_expiry = ref("");
const add_kind = ref("work"); // "work" | "rule" (main window only)
const add_pinned = ref(false);
const add_parent_id = ref("");
const add_input = ref(null);

const editing_id = ref("");
const edit_text = ref("");
const edit_expiry = ref("");
const edit_parent_id = ref("");
const edit_input = ref(null);
const busy_ids = ref(new Set());
const saving_add = ref(false);

const is_main = computed(() => ["steward", "steward_private"].includes(props.windowKind));
const is_host = computed(() => props.windowKind === "host");
const add_modal_title = computed(() => is_host.value ? t("新增临时规则") : t("新增记忆"));
const add_placeholder = computed(() => is_host.value ? t("写下一条需要主持人记住的观察或事实") : t("写下一条需要 MOSS 记住的内容"));
const EXPIRY_PRESETS = [
  { id: "none", days: 0, label: () => t("不设") },
  ...MEMORY_RENEW_DAYS.map((days) => ({ id: String(days), days, label: () => t("{count} 天", { count: days }) })),
  { id: "custom", days: 0, label: () => t("自定义…") },
];
const resolved_add_expiry = computed(() => {
  if (add_expiry_mode.value === "none") return "";
  if (add_expiry_mode.value === "custom") return add_custom_expiry.value || "";
  const days = Number(add_expiry_mode.value);
  return days > 0 ? renewed_day(days) : "";
});
const add_expiry_preview = computed(() => {
  if (add_expiry_mode.value === "none" || add_expiry_mode.value === "custom") return "";
  return resolved_add_expiry.value ? t("至 {date}", { date: short_expiry_day(resolved_add_expiry.value) }) : "";
});
const items = computed(() => Array.isArray(props.memory?.items) ? props.memory.items : []);
const expired_set = computed(() => new Set(Array.isArray(props.memory?.expired_ids) ? props.memory.expired_ids : []));
const resident_set = computed(() => new Set(Array.isArray(props.memory?.resident_ids) ? props.memory.resident_ids : []));
const on_demand_set = computed(() => new Set(Array.isArray(props.memory?.on_demand_ids) ? props.memory.on_demand_ids : []));
const limit_bytes = computed(() => Number(props.memory?.limit) || (is_main.value ? 4096 : 1024));
const resident_bytes = computed(() => Number(props.memory?.resident_bytes) || 0);
const total_bytes = computed(() => Number(props.memory?.bytes) || 0);
const resident_count = computed(() => resident_set.value.size);
const on_demand_count = computed(() => on_demand_set.value.size);
const has_on_demand = computed(() => on_demand_count.value > 0);
const is_over_limit = computed(() => has_on_demand.value || total_bytes.value > limit_bytes.value);

const item_pinned = (item) => (
  typeof item?.pinned === "boolean"
    ? item.pinned
    : LEGACY_PINNED_GROUPS.has(item?.group)
);
const item_kind = (item) => (item?.kind === "rule" ? "rule" : "work");

const normalized_query = computed(() => search_query.value.trim().toLowerCase());
const has_query = computed(() => normalized_query.value.length > 0);
const matches_query = (item) => {
  if (!has_query.value) return true;
  return String(item?.text || "").toLowerCase().includes(normalized_query.value);
};

const active_items = computed(() => items.value.filter((item) => !expired_set.value.has(item.id)));
const expired_items = computed(() => items.value.filter((item) => expired_set.value.has(item.id)));
const total_count = computed(() => active_items.value.length);
const expired_count = computed(() => expired_items.value.length);

// Main window splits active items into "工作" (default, incl. legacy items without kind) and "偏好与规则" (kind === "rule").
const work_active_items = computed(() => is_main.value ? active_items.value.filter((item) => item_kind(item) === "work") : []);
const rule_active_items = computed(() => is_main.value ? active_items.value.filter((item) => item_kind(item) === "rule") : []);
const work_count = computed(() => work_active_items.value.length);
const rule_count = computed(() => rule_active_items.value.length);

// Parent-child linking is decoupled from pinned: only active top-level work items can be parents.
const work_active_by_id = computed(() => new Map(work_active_items.value.map((item) => [item.id, item])));
const work_top_level_items = computed(() => work_active_items.value.filter((item) => {
  const pid = item?.parent_id;
  if (!pid || pid === item.id) return true;
  const parent = work_active_by_id.value.get(pid);
  if (!parent) return true;
  return false;
}));
const work_top_level_id_set = computed(() => new Set(work_top_level_items.value.map((item) => item.id)));
const valid_parent_id = (item) => {
  if (!is_main.value || item_kind(item) !== "work") return "";
  const pid = item?.parent_id;
  return pid && pid !== item.id && work_top_level_id_set.value.has(pid) ? pid : "";
};
const parent_options_for = (exclude_id = "") => work_top_level_items.value.filter((item) => item.id !== exclude_id);
const parent_option_label = (item) => {
  const first_line = String(item?.text || "").split(/\r?\n/).find((line) => line.trim()) || "";
  const clean = first_line.trim();
  return clean.length > 26 ? `${clean.slice(0, 26)}…` : clean;
};

// If all expired items are removed or renewed while on the expired tab, fall back to "all".
watch(expired_count, (count) => {
  if (count === 0 && active_filter.value === "expired") active_filter.value = "all";
});
watch(add_kind, (kind) => {
  if (kind === "rule") add_parent_id.value = "";
});

const sort_pinned_first = (list) => {
  const pinned = [];
  const rest = [];
  for (const item of list) {
    if (item_pinned(item)) pinned.push(item);
    else rest.push(item);
  }
  return pinned.concat(rest);
};

const children_by_parent = computed(() => {
  const map = new Map();
  if (!is_main.value) return map;
  for (const item of work_active_items.value) {
    const pid = valid_parent_id(item);
    if (!pid) continue;
    const list = map.get(pid) || [];
    list.push(item);
    map.set(pid, list);
  }
  return map;
});
const has_children = (id) => Boolean((children_by_parent.value.get(id) || []).length > 0);

const work_entries = computed(() => {
  if (!is_main.value || active_filter.value === "expired") return [];
  const ordered = sort_pinned_first(work_top_level_items.value);
  const entries = [];
  for (const parent of ordered) {
    const all_children = children_by_parent.value.get(parent.id) || [];
    if (!has_query.value) {
      entries.push({ item: parent, children: all_children });
      continue;
    }
    const parent_hit = matches_query(parent);
    const matching_children = all_children.filter(matches_query);
    if (parent_hit || matching_children.length > 0) {
      entries.push({ item: parent, children: matching_children.length > 0 ? matching_children : all_children });
    }
  }
  return entries;
});
const rule_entries = computed(() => {
  if (!is_main.value || active_filter.value === "expired") return [];
  return sort_pinned_first(rule_active_items.value.filter(matches_query));
});

const other_category = computed(() => active_category.value === "work" ? "rule" : "work");
const other_category_match_count = computed(() => {
  if (!is_main.value || active_filter.value === "expired" || !has_query.value) return 0;
  const pool = other_category.value === "work" ? work_active_items.value : rule_active_items.value;
  return pool.filter(matches_query).length;
});

const visible_items = computed(() => {
  const base = active_filter.value === "expired" ? expired_items.value : active_items.value;
  return base.filter(matches_query);
});
const show_main_work = computed(() => is_main.value && active_filter.value !== "expired" && active_category.value === "work");
const show_main_rule = computed(() => is_main.value && active_filter.value !== "expired" && active_category.value === "rule");
const has_visible_content = computed(() => {
  if (show_main_work.value) return work_entries.value.length > 0;
  if (show_main_rule.value) return rule_entries.value.length > 0;
  return visible_items.value.length > 0;
});
const no_cache_loading = computed(() => !props.memory && props.loading);
const show_search = computed(() => {
  if (no_cache_loading.value) return false;
  if (has_query.value) return true;
  if (show_main_work.value) return work_active_items.value.length > 0;
  if (show_main_rule.value) return rule_active_items.value.length > 0;
  return (active_filter.value === "expired" ? expired_items.value.length : active_items.value.length) > 0;
});
const no_cache_error = computed(() => Boolean(props.memory?.error && !items.value.length));
const bg_error = computed(() => Boolean(props.memory?.error && !no_cache_error.value));
const is_group = computed(() => props.windowKind === "steward_group");

const main_resident_summary_text = computed(() => (
  has_on_demand.value
    ? t("当前可带入 {resident} 条，其余 {onDemand} 条按需查 · {bytes} / {limit} B", {
      resident: resident_count.value,
      onDemand: on_demand_count.value,
      bytes: resident_bytes.value,
      limit: limit_bytes.value,
    })
    : t("当前 {resident} 条均可带入 · 已用 {bytes} / {limit} B", {
      resident: resident_count.value,
      bytes: resident_bytes.value,
      limit: limit_bytes.value,
    })
));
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
  if (expired_set.value.has(target_id)) {
    active_filter.value = "expired";
  } else {
    active_filter.value = "all";
    if (is_main.value) active_category.value = item_kind(found);
  }
  if (has_query.value && !matches_query(found)) {
    search_query.value = "";
  }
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

function focus_ref(target, min_height = 68) {
  const el = Array.isArray(target) ? target[0] : target;
  if (!el) return;
  sync_textarea_height(el, min_height);
  if (typeof el.focus === "function") el.focus();
}

function sync_textarea_height(target, min_height = 68) {
  const el = Array.isArray(target) ? target[0] : target;
  if (!el || !el.style) return;
  el.style.height = "auto";
  // Account for top/bottom 1px borders under border-box sizing so the text never scrolls or clips.
  el.style.height = `${Math.max(el.scrollHeight + 2, min_height)}px`;
}

function default_add_expiry_mode() {
  if (is_host.value) return "30";
  if (props.defaultExpiryDays > 0) {
    const key = String(props.defaultExpiryDays);
    return MEMORY_RENEW_DAYS.includes(props.defaultExpiryDays) ? key : "custom";
  }
  return "none";
}

function select_add_expiry_mode(mode) {
  add_expiry_mode.value = mode;
  if (mode === "custom" && !add_custom_expiry.value) {
    add_custom_expiry.value = renewed_day(props.defaultExpiryDays > 0 ? props.defaultExpiryDays : 30);
  }
}

function open_add() {
  if (!props.editable || saving_add.value) return;
  editing_id.value = "";
  add_text.value = "";
  const mode = default_add_expiry_mode();
  add_expiry_mode.value = mode;
  add_custom_expiry.value = mode === "custom" && props.defaultExpiryDays > 0 ? renewed_day(props.defaultExpiryDays) : "";
  add_kind.value = is_main.value && active_category.value === "rule" ? "rule" : "work";
  add_pinned.value = false;
  add_parent_id.value = "";
  adding.value = true;
  nextTick(() => {
    focus_ref(add_input.value, 112);
    // UModal animates into the DOM on the next frame; retry once so mobile/desktop focus lands reliably.
    setTimeout(() => { if (adding.value) focus_ref(add_input.value, 112); }, 40);
  });
}

function cancel_add() {
  if (saving_add.value) return;
  adding.value = false;
  add_text.value = "";
  add_expiry_mode.value = "none";
  add_custom_expiry.value = "";
  add_kind.value = is_main.value && active_category.value === "rule" ? "rule" : "work";
  add_pinned.value = false;
  add_parent_id.value = "";
}

async function submit_add() {
  const text = add_text.value.replace(/\r\n/g, "\n").trim();
  if (!text || saving_add.value || !props.editable) return;
  saving_add.value = true;
  try {
    const payload = { text };
    if (is_main.value) {
      payload.kind = add_kind.value;
      payload.pinned = Boolean(add_pinned.value);
      if (add_kind.value === "work" && add_parent_id.value) payload.parent_id = add_parent_id.value;
    }
    const expiry = resolved_add_expiry.value;
    if (expiry) payload.expires_at = expiry;
    else if (props.defaultExpiryDays > 0) payload.expires_at = null;
    const ok = await props.append(payload);
    if (ok) {
      if (is_main.value) {
        active_filter.value = "all";
        active_category.value = add_kind.value;
      }
      adding.value = false;
      add_text.value = "";
      add_expiry_mode.value = "none";
      add_custom_expiry.value = "";
      add_pinned.value = false;
      add_parent_id.value = "";
    }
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
  edit_parent_id.value = valid_parent_id(item);
  nextTick(() => focus_ref(edit_input.value));
}

function cancel_edit() {
  editing_id.value = "";
  edit_text.value = "";
  edit_expiry.value = "";
  edit_parent_id.value = "";
}

async function submit_edit(item) {
  const text = edit_text.value.replace(/\r\n/g, "\n").trim();
  if (!text || busy_ids.value.has(item.id) || !props.editable) return;
  set_busy(item.id, true);
  try {
    const next_expiry = edit_expiry.value ? edit_expiry.value : (item.expires_at ? null : undefined);
    const payload = { id: item.id, text };
    if (next_expiry !== undefined) payload.expires_at = next_expiry;
    if (is_main.value && item_kind(item) === "work" && !has_children(item.id)) {
      payload.parent_id = edit_parent_id.value || null;
    }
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

async function move_kind(item, next_kind) {
  if (!props.editable || !is_main.value || busy_ids.value.has(item.id)) return;
  set_busy(item.id, true);
  try {
    await props.edit({ id: item.id, text: item.text, kind: next_kind });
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
    (is_main.value && item_pinned(item))
    || on_demand_set.value.has(item.id)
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
    const next_kind = item_kind(item) === "rule" ? "work" : "rule";
    primary.push({
      label: pinned ? t("取消置顶") : t("置顶优先带入"),
      icon: pinned ? "i-lucide-pin-off" : "i-lucide-pin",
      disabled: busy_ids.value.has(item.id),
      onSelect: () => toggle_pin(item),
    });
    primary.push({
      label: next_kind === "rule" ? t("移到「偏好与规则」") : t("移到「工作」"),
      icon: next_kind === "rule" ? "i-lucide-sliders-horizontal" : "i-lucide-briefcase",
      disabled: busy_ids.value.has(item.id),
      onSelect: () => move_kind(item, next_kind),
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
      <div v-if="is_main" class="ml-filters" role="tablist" :aria-label="t('记忆分类')">
        <button type="button" role="tab" class="ml-filter-btn"
          :aria-selected="active_filter !== 'expired' && active_category === 'work'"
          @click="active_filter = 'all'; active_category = 'work'">
          {{ t("工作 · {count}", { count: work_count }) }}
        </button>
        <button type="button" role="tab" class="ml-filter-btn"
          :aria-selected="active_filter !== 'expired' && active_category === 'rule'"
          @click="active_filter = 'all'; active_category = 'rule'">
          {{ t("偏好与规则 · {count}", { count: rule_count }) }}
        </button>
        <button v-if="expired_count > 0" type="button" role="tab" class="ml-filter-btn is-expired-tab"
          :aria-selected="active_filter === 'expired'" @click="active_filter = 'expired'">
          {{ t("已到期 · {count}", { count: expired_count }) }}
        </button>
      </div>
      <div v-else-if="expired_count > 0" class="ml-filters" role="tablist" :aria-label="t('记忆筛选')">
        <button type="button" role="tab" class="ml-filter-btn" :aria-selected="active_filter === 'all'"
          @click="active_filter = 'all'">
          {{ t("全部 · {count}", { count: total_count }) }}
        </button>
        <button type="button" role="tab" class="ml-filter-btn is-expired-tab"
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

    <div v-if="show_search" class="ml-search">
      <UIcon name="i-lucide-search" class="ml-search-icon" aria-hidden="true" />
      <input v-model="search_query" type="text" class="ml-search-input"
        :placeholder="t('查找记忆…')" :aria-label="t('查找记忆')" />
      <button v-if="search_query" type="button" class="ml-search-clear"
        :aria-label="t('清空查找')" :title="t('清空查找')" @click="search_query = ''">
        <UIcon name="i-lucide-x" />
      </button>
    </div>

    <div v-if="is_main && !no_cache_loading && active_filter !== 'expired'"
      class="ml-resident-note" :class="{ 'is-overflow': is_over_limit }" role="status">
      <UIcon :name="is_over_limit ? 'i-lucide-info' : 'i-lucide-check-circle-2'" class="ml-resident-icon" aria-hidden="true" />
      <span>{{ main_resident_summary_text }}</span>
    </div>
    <div v-else-if="!is_main && is_over_limit && !no_cache_loading" class="ml-resident-note is-overflow" role="status">
      <UIcon name="i-lucide-info" class="ml-resident-icon" aria-hidden="true" />
      <span>{{ resident_banner_text }}</span>
    </div>

    <div v-if="other_category_match_count > 0" class="ml-other-match">
      <button type="button" class="ml-other-match-btn" @click="active_category = other_category">
        {{ t("另一分类有 {count} 条匹配", { count: other_category_match_count }) }}
      </button>
    </div>

    <div v-if="no_cache_loading" class="ml-skeleton" role="status" :aria-label="t('正在读取…')">
      <USkeleton v-for="i in 4" :key="i" class="h-5 w-full" />
    </div>

    <div v-else-if="no_cache_error" class="ml-empty" role="alert">
      <UIcon name="i-lucide-triangle-alert" class="ml-empty-icon is-error" aria-hidden="true" />
      <p>{{ t("读不到记忆：{error}", { error: memory?.error }) }}</p>
      <UButton size="xs" icon="i-lucide-refresh-cw" :label="t('重试读取')" :loading="loading" @click="reload()" />
    </div>

    <div v-else-if="!has_visible_content && !adding" class="ml-empty">
      <p>{{ has_query
        ? t("没有匹配的记忆。")
        : active_filter === "expired"
          ? t("没有已到期的记忆。")
          : is_main
            ? (active_category === "rule" ? t("还没有偏好与规则。点击「新增」记录长期偏好或约定。") : t("还没有工作记忆。点击「新增」记下正在推进的事或背景。"))
            : (windowKind === "host" ? t("还没有记忆。点击「新增」记下观察，或在房主确认提议后自动出现。") : t("还没有记忆。点击「新增」记录长期偏好或约定。")) }}</p>
    </div>

    <ul v-else-if="show_main_work" class="ml-list">
      <li v-for="entry in work_entries" :key="entry.item.id" :id="`memory-item-${entry.item.id}`" class="ml-row"
        :class="{
          'is-pinned': item_pinned(entry.item),
          'is-expired': expired_set.has(entry.item.id),
          'is-on-demand': on_demand_set.has(entry.item.id),
          'is-highlighted': highlighted === entry.item.id,
          'is-editing': editing_id === entry.item.id,
          'has-actions': editable,
        }">
        <form v-if="editing_id === entry.item.id" class="ml-editor is-inline" @submit.prevent="submit_edit(entry.item)">
          <textarea ref="edit_input" v-model="edit_text" class="ml-textarea" rows="3"
            :aria-label="t('记忆内容')" :disabled="busy_ids.has(entry.item.id)"
            @input="sync_textarea_height($event.target)"
            @keydown="on_form_keydown($event, () => submit_edit(entry.item), cancel_edit)" />
          <div class="ml-editor-foot">
            <div class="ml-editor-meta">
              <label v-if="!has_children(entry.item.id) && parent_options_for(entry.item.id).length" class="ml-parent-field">
                <span>{{ t("归属") }}</span>
                <select v-model="edit_parent_id" class="ml-parent-select" :aria-label="t('归属')" :disabled="busy_ids.has(entry.item.id)">
                  <option value="">{{ t("不挂靠") }}</option>
                  <option v-for="opt in parent_options_for(entry.item.id)" :key="opt.id" :value="opt.id">{{ parent_option_label(opt) }}</option>
                </select>
              </label>
              <label class="ml-expiry-field">
                <span>{{ t("到期") }}</span>
                <input v-model="edit_expiry" type="date" :aria-label="t('到期日期')" :disabled="busy_ids.has(entry.item.id)" />
                <button v-if="edit_expiry" type="button" class="ml-clear-date" :aria-label="t('取消到期日')" :title="t('取消到期日')"
                  @click="edit_expiry = ''">
                  <UIcon name="i-lucide-x" />
                </button>
              </label>
            </div>
            <div class="ml-editor-actions">
              <UButton size="xs" color="neutral" variant="ghost" :label="t('取消')" :disabled="busy_ids.has(entry.item.id)" @click="cancel_edit" />
              <UButton type="submit" size="xs" :label="t('保存')" :loading="busy_ids.has(entry.item.id)" :disabled="!edit_text.trim() || busy_ids.has(entry.item.id)" />
            </div>
          </div>
        </form>

        <template v-else>
          <div class="ml-row-head">
            <p class="ml-text">{{ entry.item.text }}</p>
            <UDropdownMenu v-if="editable" :items="item_menu_items(entry.item)"
              :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-ellipsis"
                class="ml-more" :aria-label="t('更多操作')" :title="t('更多操作')"
                :loading="busy_ids.has(entry.item.id)" :disabled="busy_ids.has(entry.item.id)" />
            </UDropdownMenu>
          </div>
          <div v-if="has_meta(entry.item)" class="ml-meta">
            <span v-if="item_pinned(entry.item)" class="ml-tag is-pinned">
              <UIcon name="i-lucide-pin" class="ml-tag-icon" aria-hidden="true" />
              <span>{{ t("置顶") }}</span>
            </span>
            <span v-if="on_demand_set.has(entry.item.id)" class="ml-tag is-on-demand">{{ t("按需读取") }}</span>
            <span v-if="entry.item.expires_at" class="ml-expiry" :class="{ 'is-expired': expired_set.has(entry.item.id) }">
              {{ t("至 {date}", { date: entry.item.expires_at }) }}
            </span>
            <button v-if="entry.item.source?.room_id && entry.item.source?.message_id" type="button" class="ml-source"
              :title="t('跳到来源消息 #{id}', { id: entry.item.source.message_id })"
              @click="emit('open-message', { room_id: entry.item.source.room_id, message_id: entry.item.source.message_id })">
              #{{ entry.item.source.message_id }}
            </button>
          </div>
        </template>

        <ul v-if="entry.children.length" class="ml-children">
          <li v-for="child in entry.children" :key="child.id" :id="`memory-item-${child.id}`" class="ml-child-row"
            :class="{
              'is-pinned': item_pinned(child),
              'is-expired': expired_set.has(child.id),
              'is-on-demand': on_demand_set.has(child.id),
              'is-highlighted': highlighted === child.id,
              'is-editing': editing_id === child.id,
              'has-actions': editable,
            }">
            <form v-if="editing_id === child.id" class="ml-editor is-inline" @submit.prevent="submit_edit(child)">
              <textarea ref="edit_input" v-model="edit_text" class="ml-textarea" rows="2"
                :aria-label="t('记忆内容')" :disabled="busy_ids.has(child.id)"
                @input="sync_textarea_height($event.target)"
                @keydown="on_form_keydown($event, () => submit_edit(child), cancel_edit)" />
              <div class="ml-editor-foot">
                <div class="ml-editor-meta">
                  <label v-if="!has_children(child.id) && parent_options_for(child.id).length" class="ml-parent-field">
                    <span>{{ t("归属") }}</span>
                    <select v-model="edit_parent_id" class="ml-parent-select" :aria-label="t('归属')" :disabled="busy_ids.has(child.id)">
                      <option value="">{{ t("不挂靠") }}</option>
                      <option v-for="opt in parent_options_for(child.id)" :key="opt.id" :value="opt.id">{{ parent_option_label(opt) }}</option>
                    </select>
                  </label>
                  <label class="ml-expiry-field">
                    <span>{{ t("到期") }}</span>
                    <input v-model="edit_expiry" type="date" :aria-label="t('到期日期')" :disabled="busy_ids.has(child.id)" />
                    <button v-if="edit_expiry" type="button" class="ml-clear-date" :aria-label="t('取消到期日')" :title="t('取消到期日')"
                      @click="edit_expiry = ''">
                      <UIcon name="i-lucide-x" />
                    </button>
                  </label>
                </div>
                <div class="ml-editor-actions">
                  <UButton size="xs" color="neutral" variant="ghost" :label="t('取消')" :disabled="busy_ids.has(child.id)" @click="cancel_edit" />
                  <UButton type="submit" size="xs" :label="t('保存')" :loading="busy_ids.has(child.id)" :disabled="!edit_text.trim() || busy_ids.has(child.id)" />
                </div>
              </div>
            </form>

            <template v-else>
              <div class="ml-row-head">
                <p class="ml-child-text">{{ child.text }}</p>
                <UDropdownMenu v-if="editable" :items="item_menu_items(child)"
                  :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                  <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-ellipsis"
                    class="ml-more" :aria-label="t('更多操作')" :title="t('更多操作')"
                    :loading="busy_ids.has(child.id)" :disabled="busy_ids.has(child.id)" />
                </UDropdownMenu>
              </div>
              <div v-if="has_meta(child)" class="ml-meta">
                <span v-if="item_pinned(child)" class="ml-tag is-pinned">
                  <UIcon name="i-lucide-pin" class="ml-tag-icon" aria-hidden="true" />
                  <span>{{ t("置顶") }}</span>
                </span>
                <span v-if="on_demand_set.has(child.id)" class="ml-tag is-on-demand">{{ t("按需读取") }}</span>
                <span v-if="child.expires_at" class="ml-expiry" :class="{ 'is-expired': expired_set.has(child.id) }">
                  {{ t("至 {date}", { date: child.expires_at }) }}
                </span>
                <button v-if="child.source?.room_id && child.source?.message_id" type="button" class="ml-source"
                  :title="t('跳到来源消息 #{id}', { id: child.source.message_id })"
                  @click="emit('open-message', { room_id: child.source.room_id, message_id: child.source.message_id })">
                  #{{ child.source.message_id }}
                </button>
              </div>
            </template>
          </li>
        </ul>
      </li>
    </ul>

    <ul v-else-if="show_main_rule" class="ml-list">
      <li v-for="item in rule_entries" :key="item.id" :id="`memory-item-${item.id}`" class="ml-row"
        :class="{
          'is-pinned': item_pinned(item),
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
            <span v-if="item_pinned(item)" class="ml-tag is-pinned">
              <UIcon name="i-lucide-pin" class="ml-tag-icon" aria-hidden="true" />
              <span>{{ t("置顶") }}</span>
            </span>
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

    <UModal :open="adding" :title="add_modal_title" :dismissible="!saving_add" :close="!saving_add"
      :ui="{ content: 'glass-panel studio-modal ml-add-modal', body: 'dialog-body' }"
      @update:open="(value) => { if (!value) cancel_add(); }">
      <template #body>
        <form class="ml-modal-form" @submit.prevent="submit_add">
          <textarea ref="add_input" v-model="add_text" class="ml-modal-textarea" rows="4" autofocus
            :placeholder="add_placeholder" :aria-label="t('记忆内容')" :disabled="saving_add"
            @input="sync_textarea_height($event.target, 112)"
            @keydown="on_form_keydown($event, submit_add, cancel_add)" />

          <div v-if="is_main" class="ml-modal-section">
            <div class="ml-tier-switch" role="radiogroup" :aria-label="t('记忆分类')">
              <button type="button" role="radio" class="ml-tier-option" :aria-checked="add_kind === 'work'"
                :disabled="saving_add" @click="add_kind = 'work'">
                {{ t("工作") }}
              </button>
              <button type="button" role="radio" class="ml-tier-option" :aria-checked="add_kind === 'rule'"
                :disabled="saving_add" @click="add_kind = 'rule'">
                {{ t("偏好与规则") }}
              </button>
            </div>
            <label class="ml-modal-pin">
              <input v-model="add_pinned" type="checkbox" :disabled="saving_add" />
              <span class="ml-modal-pin-text">
                <strong>{{ t("置顶优先带入") }}</strong>
                <span class="ml-tier-hint">{{ t("预算内优先放进每次唤醒，放不下的再按需查") }}</span>
              </span>
            </label>
            <label v-if="add_kind === 'work' && parent_options_for().length" class="ml-modal-parent">
              <span class="ml-field-label">{{ t("归属到哪条（可选）") }}</span>
              <select v-model="add_parent_id" class="ml-modal-select" :aria-label="t('归属到哪条（可选）')" :disabled="saving_add">
                <option value="">{{ t("不挂靠") }}</option>
                <option v-for="opt in parent_options_for()" :key="opt.id" :value="opt.id">{{ parent_option_label(opt) }}</option>
              </select>
            </label>
          </div>

          <div class="ml-modal-section">
            <div class="ml-expiry-head">
              <span class="ml-field-label">{{ t("到期") }}</span>
              <span v-if="add_expiry_preview" class="ml-expiry-preview">{{ add_expiry_preview }}</span>
            </div>
            <div class="ml-expiry-pills" role="radiogroup" :aria-label="t('到期日期')">
              <button v-for="preset in EXPIRY_PRESETS" :key="preset.id" type="button" role="radio"
                class="ml-expiry-pill" :aria-checked="add_expiry_mode === preset.id"
                :disabled="saving_add" @click="select_add_expiry_mode(preset.id)">
                {{ preset.label() }}
              </button>
            </div>
            <input v-if="add_expiry_mode === 'custom'" v-model="add_custom_expiry" type="date"
              class="ml-modal-date" :aria-label="t('自定义到期日期')" :disabled="saving_add" />
          </div>

          <div class="ml-modal-actions">
            <UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" :disabled="saving_add" @click="cancel_add" />
            <UButton type="submit" size="sm" class="channel-primary-button" :label="t('保存')"
              :loading="saving_add" :disabled="!add_text.trim() || saving_add" />
          </div>
        </form>
      </template>
    </UModal>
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
  font-weight: 500;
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
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 28%, transparent);
}

.ml-filter-btn.is-expired-tab[aria-selected="true"] {
  background: color-mix(in srgb, var(--ui-warning, #e0a33a) 15%, transparent);
  color: light-dark(#9a6700, #f3c46b);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ui-warning, #e0a33a) 32%, transparent);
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

.ml-search {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  margin-top: 8px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--ui-border-muted);
  background: color-mix(in srgb, var(--ui-text) 3%, transparent);
}

.ml-search:focus-within {
  border-color: var(--channel-accent, var(--ui-primary));
}

.ml-search-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--ui-text-muted);
}

.ml-search-input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--ui-text-highlighted);
  font-size: 13px;
  outline: none;
}

.ml-search-input::placeholder {
  color: var(--ui-text-muted);
}

.ml-search-clear {
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 4px;
  color: var(--ui-text-muted);
  cursor: pointer;
}

.ml-search-clear:hover {
  background: color-mix(in srgb, var(--ui-text) 8%, transparent);
  color: var(--ui-text-highlighted);
}

.ml-children {
  margin: 6px 0 0 2px;
  padding: 0 0 0 12px;
  list-style: none;
  border-inline-start: 2px solid color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 26%, var(--ui-border-muted));
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ml-child-row {
  display: grid;
  gap: 4px;
  min-width: 0;
}

.ml-child-text {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--ui-text-highlighted);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.ml-other-match {
  display: flex;
  align-items: center;
  padding: 6px 0 0;
}

.ml-other-match-btn {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--channel-accent, var(--ui-primary));
  background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 8%, transparent);
  cursor: pointer;
}

@media (hover: hover) {
  .ml-other-match-btn:hover {
    background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 14%, transparent);
    text-decoration: underline;
  }
}

.ml-modal-pin {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--ui-border-muted);
  background: color-mix(in srgb, var(--ui-text) 2.5%, transparent);
  cursor: pointer;
}

.ml-modal-pin input {
  margin-top: 3px;
  accent-color: var(--channel-accent, var(--ui-primary));
  cursor: pointer;
}

.ml-modal-pin-text {
  display: grid;
  gap: 2px;
  font-size: 13px;
  color: var(--ui-text-highlighted);
}

.ml-modal-pin-text strong {
  font-weight: 500;
}

.ml-parent-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ui-text-muted);
}

.ml-parent-select {
  max-width: 180px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--ui-border);
  border-radius: 6px;
  background: var(--ui-bg);
  color: var(--ui-text-highlighted);
  font-size: 12px;
  outline: none;
}

.ml-parent-select:focus {
  border-color: var(--channel-accent, var(--ui-primary));
}

.ml-modal-parent {
  display: grid;
  gap: 6px;
  margin-top: 2px;
}

.ml-modal-select {
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--ui-border);
  border-radius: 8px;
  background: var(--ui-bg);
  color: var(--ui-text-highlighted);
  font-size: 13px;
  outline: none;
}

.ml-modal-select:focus {
  border-color: var(--channel-accent, var(--ui-primary));
}

.ml-resident-note {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 0;
  border-bottom: 1px solid var(--ui-border-muted);
  font-size: 12px;
  line-height: 1.5;
  color: var(--ui-text-muted);
  font-variant-numeric: tabular-nums;
}

.ml-resident-note.is-overflow {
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
  gap: 22px;
  padding-top: 12px;
}

.ml-group-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ml-group-header {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ml-group-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--ui-text-muted);
  border: 0;
  background: transparent;
  text-align: left;
}

.ml-group-section.is-pinned .ml-group-head {
  font-size: 13.5px;
  color: var(--ui-text-highlighted);
}

.ml-group-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--channel-accent, var(--ui-primary));
}

.ml-group-sub {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--ui-text-muted);
}

.ml-group-count {
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  opacity: 0.78;
}

.ml-group-section.is-pinned .ml-list {
  padding: 0 14px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 22%, var(--ui-border-muted));
  border-inline-start: 3px solid var(--channel-accent, var(--ui-primary));
  background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 5%, var(--ui-bg-elevated));
}

.ml-group-section.is-pinned .ml-list > .ml-row:last-child {
  border-bottom: 0;
}

.ml-group-section.is-pinned .ml-text {
  color: var(--ui-text-highlighted);
}

.ml-group-section.is-detail .ml-text {
  color: var(--ui-text-toned);
}

.ml-modal-form {
  display: grid;
  gap: 16px;
}

.ml-modal-textarea {
  box-sizing: border-box;
  width: 100%;
  min-height: 112px;
  padding: 10px 12px;
  border: 1px solid var(--ui-border);
  border-radius: 8px;
  background: var(--ui-bg);
  color: var(--ui-text-highlighted);
  font: inherit;
  font-size: 14px;
  line-height: 1.6;
  resize: vertical;
  outline: none;
}

.ml-modal-textarea:focus {
  border-color: var(--channel-accent, var(--ui-primary));
}

.ml-modal-section {
  display: grid;
  gap: 8px;
}

.ml-tier-switch {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
  padding: 3px;
  border-radius: 8px;
  border: 1px solid var(--ui-border-muted);
  background: color-mix(in srgb, var(--ui-text) 4%, transparent);
}

.ml-tier-option {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 32px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ui-text-muted);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.ml-tier-option[aria-checked="true"] {
  background: var(--ui-bg-elevated);
  color: var(--ui-text-highlighted);
  box-shadow: 0 1px 2px #0002;
  font-weight: 600;
}

.ml-tier-option.is-pinned[aria-checked="true"] {
  color: var(--channel-accent, var(--ui-primary));
}

.ml-tier-icon {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
}

.ml-tier-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--ui-text-muted);
}

.ml-expiry-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ml-field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--ui-text-muted);
}

.ml-expiry-preview {
  font-size: 12px;
  color: var(--ui-text-toned);
  font-variant-numeric: tabular-nums;
}

.ml-expiry-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ml-expiry-pill {
  height: 28px;
  padding: 0 11px;
  border-radius: 999px;
  border: 1px solid var(--ui-border-muted);
  background: transparent;
  color: var(--ui-text-muted);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}

.ml-expiry-pill[aria-checked="true"] {
  border-color: var(--channel-accent, var(--ui-primary));
  background: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 12%, transparent);
  color: var(--ui-text-highlighted);
  font-weight: 500;
}

.ml-modal-date {
  width: 100%;
  max-width: 220px;
  height: 34px;
  padding: 4px 10px;
  border: 1px solid var(--ui-border);
  border-radius: 8px;
  background: var(--ui-bg);
  color: var(--ui-text-highlighted);
  font-size: 13px;
}

.ml-modal-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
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

.ml-row.is-pinned {
  padding-inline-start: 10px;
  border-inline-start: 2px solid color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 46%, transparent);
}

.ml-child-row.is-pinned {
  padding-inline-start: 8px;
  border-inline-start: 2px solid color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 46%, transparent);
}

.ml-row.is-highlighted,
.ml-child-row.is-highlighted {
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

.ml-tag.is-pinned {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0;
  font-size: 11px;
  font-weight: 400;
  color: var(--ui-text-muted);
  white-space: nowrap;
}

.ml-tag-icon {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  color: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 72%, var(--ui-text-muted));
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
  color: var(--ui-text-toned);
  opacity: 0.72;
  transition: opacity 0.15s ease;
}

.ml-row:hover .ml-more,
.ml-row:focus-within .ml-more,
.ml-child-row:hover .ml-more,
.ml-child-row:focus-within .ml-more,
.ml-more[data-state="open"],
.ml-more[aria-expanded="true"] {
  opacity: 1;
}

@media (hover: hover) {
  .ml-more {
    opacity: 0.56;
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
