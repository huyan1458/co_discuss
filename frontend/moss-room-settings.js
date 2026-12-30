import { computed, inject, reactive, ref, watch } from "vue";
import { GROUP_ALIAS_LIMIT, MOSS_LOCAL_KINDS, WINDOW_DEFAULTS, begin_moss_change, load_moss_local, load_moss_steward, moss_group_window, moss_local, moss_scope_state, moss_steward, moss_window_key, moss_window_meta, patch_moss_window, patch_moss_window_meta, read_directories_of, use_moss_scope } from "./moss.js";
import { locale, t } from "./i18n.js";
import { create_latest_guard } from "./latest-guard.js";

/** The room whose memory editor should open after switching tabs. */
export const memory_editor_room = ref("");
/** The room whose memory editor was opened from the Clear Conversation dialog. */
export const memory_clear_flow_room = ref("");
/** When set to a room ID, MossClearDialog re-opens at `clear_resume_step`. */
export const clear_resume_room = ref("");
export const clear_resume_step = ref(2);

export const MEMORY_LIMIT_FALLBACK = 1024;
export const MEMORY_WARN_RATIO = 0.8;
const memory_encoder = new TextEncoder();

export function utf8_bytes(text) {
  return memory_encoder.encode(String(text || "")).length;
}

export function format_memory_kb(bytes) {
  const num = Number(bytes) || 0;
  return (num / 1024).toFixed(num < 10240 ? 1 : 0);
}

export function memory_capacity_tone(bytes, limit = MEMORY_LIMIT_FALLBACK) {
  const max = Number(limit) || MEMORY_LIMIT_FALLBACK;
  if (bytes > max) return "error";
  if (bytes >= max * MEMORY_WARN_RATIO) return "warning";
  return "normal";
}

/** First meaningful non-heading line for summaries; falls back to the first heading text. */
export function memory_smart_summary(text) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return "";
  const body = lines.find((line) => !/^#{1,6}\s+/.test(line) && !/^---+$/.test(line));
  const picked = body || lines[0];
  return picked
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Headings extracted for preview sub-toolbar quick-jump pills. */
export function extract_memory_headings(text) {
  const items = [];
  const lines = String(text || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(#{1,3})\s+(.+?)\s*#*\s*$/);
    if (!match) continue;
    const title = match[2].trim();
    if (!title) continue;
    items.push({ index: items.length, level: match[1].length, text: title });
  }
  return items;
}

export function can_clear_window(view) {
  return MOSS_LOCAL_KINDS.includes(view.room?.system_kind) && !view.room.archived && view.access?.can_manage && view.launch?.available;
}

/** Archive this specific window and open its replacement through the existing local operation. */
export async function clear_window(bridge, room) {
  const window = room.system_kind === "steward_group" ? moss_window_key(room) : room.system_kind === "steward_private" ? "private" : "main";
  const result = await bridge.local_request("steward-window-clear", { window, room_id: room.id });
  await bridge.show_steward_room(result.room_id);
  bridge.notify("info", t("已开始新对话，原来的对话在“旧对话”里"));
}

/**
 * MOSS's own settings for one of its windows, as rows of the 房间 page's 协作设置 (#16948): what is saved for this
 * window (`steward` / `steward.private` / `steward.windows[<group>]`), its memory, past conversations and, for 主理人, the
 * groups it is in. Every row saves on its own as soon as it changes: the page shows the new value at once and puts back
 * only that row, with the reason, when the computer refuses.
 *
 * @param {object} bridge The page bridge (`local_request`, `notify`, `write_create_preferences`, `show_steward_room`).
 * @param {() => object} room_of The open room.
 */
export function use_moss_room_settings(bridge, room_of) {
  const { view, act } = inject("discussion");
  const scope = use_moss_scope(view);
  const guard = create_latest_guard();
  const windows = reactive(new Map());
  const group_edits = reactive(new Map());
  const group_writes = create_latest_guard();
  const alias_writes = create_latest_guard();
  const syncing_rooms = reactive(new Set());
  const alias_saving_rooms = reactive(new Set());
  const auto_synced = new Set();
  const kind = computed(() => room_of()?.system_kind || "");
  const group_key = computed(() => kind.value === "steward_group" ? moss_window_key(room_of()) : "");
  const group_window = computed(() => moss_group_window(room_of()));
  const group_syncing = computed(() => syncing_rooms.has(room_of()?.id));
  const alias_saving = computed(() => alias_saving_rooms.has(room_of()?.id));
  const window = computed(() => kind.value === "steward_private" ? "private" : group_key.value);
  const key = computed(() => JSON.stringify([scope.value, window.value, room_of()?.id]));
  const details = computed(() => windows.get(key.value));
  const group_id = (entry) => JSON.stringify([entry.channel, entry.id,
    moss_local.channels?.find((item) => item.id === entry.channel)?.account_id]);
  const state = {
    get settings() { return moss_steward.settings; },
    get skills() { return moss_steward.status?.skills || []; },
    get group_skills() { return moss_steward.status?.group_skills || []; },
    get duty_runs() { return moss_steward.status?.duty_runs || {}; },
    get group() {
      const entry = group_key.value && moss_local.groups?.find((item) => `${item.channel}:${item.id}` === group_key.value);
      if (!entry) return null;
      const enabled = group_edits.get(group_id(entry));
      return enabled === undefined ? entry : { ...entry, enabled };
    },
    get memory() { return details.value?.memory ?? null; },
    get memory_loading() { return Boolean(details.value?.loading_memory); },
    get history() {
      const entry = details.value;
      return entry?.history?.filter((item) => !entry.deleting.has(item.room_id)) ?? null;
    },
  };

  function window_params() { return window.value ? { window: window.value } : {}; }

  function normalize_memory(result, error = "") {
    if (!result || typeof result !== "object") {
      return {
        items: [], text: "", revision: "", expected_hash: "",
        expired_ids: [], resident_ids: [], on_demand_ids: [],
        resident_bytes: 0, bytes: 0, limit: MEMORY_LIMIT_FALLBACK,
        resident_text: "", migrated: false, error,
      };
    }
    return {
      items: Array.isArray(result.items) ? result.items : [],
      text: result.text || "",
      revision: result.revision || result.expected_hash || "",
      expected_hash: result.expected_hash || result.revision || "",
      expired_ids: Array.isArray(result.expired_ids) ? result.expired_ids : [],
      resident_ids: Array.isArray(result.resident_ids) ? result.resident_ids : [],
      on_demand_ids: Array.isArray(result.on_demand_ids) ? result.on_demand_ids : [],
      resident_bytes: Number(result.resident_bytes) || 0,
      bytes: Number(result.bytes) || 0,
      limit: Number(result.limit) || MEMORY_LIMIT_FALLBACK,
      resident_text: result.resident_text || "",
      migrated: Boolean(result.migrated),
      error,
    };
  }

  async function load_detail(name, entry, params, target) {
    if (name === "memory" ? entry.saving_memory : entry.deleting.size) return;
    if (name === "memory") entry.loading_memory = true;
    const read_key = `${name}:${target}`, token = guard.next(read_key);
    try {
      const result = await bridge.local_request(`steward-${name}`, params);
      if (!guard.is_current(token, read_key)) return;
      entry[name] = name === "memory" ? normalize_memory(result) : result.rooms || [];
      if (name === "memory") entry.saved_memory = entry.memory;
    } catch (error) {
      if (!guard.is_current(token, read_key)) return;
      if (name === "memory") {
        entry.memory = entry.memory
          ? { ...entry.memory, error: error.message }
          : normalize_memory(null, error.message);
      } else if (entry[name] === null) {
        entry[name] = [];
      }
    } finally {
      if (name === "memory" && guard.is_current(token, read_key)) entry.loading_memory = false;
    }
  }

  function reload_memory() {
    const entry = details.value;
    if (!entry) return Promise.resolve();
    return load_detail("memory", entry, { action: "view", ...window_params() }, key.value);
  }

  watch(scope, () => {
    guard.invalidate_all();
    group_writes.invalidate_all();
    alias_writes.invalidate_all();
    windows.clear();
    group_edits.clear();
    syncing_rooms.clear();
    alias_saving_rooms.clear();
    auto_synced.clear();
  }, { flush: "sync" });
  watch(key, (target) => {
    if (view.value.share || !MOSS_LOCAL_KINDS.includes(kind.value)) return;
    if (!windows.has(target)) windows.set(target, { memory: null, history: null, saving_memory: false, loading_memory: false, deleting: new Set() });
    const entry = windows.get(target), params = window_params(), connection = moss_scope_state.generation;
    load_moss_steward(bridge).catch((error) => {
      if (moss_scope_state.generation === connection && key.value === target && !state.settings) bridge.notify("error", error.message);
    });
    load_moss_local(bridge);
    load_detail("memory", entry, { action: "view", ...params }, target);
    load_detail("history", entry, params, target);
  }, { immediate: true });

  /** Pull fresh group metadata from the local channel service without clearing cached data. */
  async function sync_group_meta({ silent = false } = {}) {
    const current = room_of();
    const win = current?.window;
    if (current?.system_kind !== "steward_group" || current.archived || !view.value.launch?.available || !win?.channel || !win?.chat_id) return false;
    const room_id = current.id;
    if (syncing_rooms.has(room_id)) return false;
    const connection = moss_scope_state.generation;
    const read_key = `group-sync:${room_id}`, token = guard.next(read_key);
    syncing_rooms.add(room_id);
    try {
      const result = await bridge.local_request("notify", { action: "group-sync", channel: win.channel, chat_id: win.chat_id });
      if (moss_scope_state.generation !== connection || !guard.is_current(token, read_key)) return false;
      const synced = result?.window || (result && typeof result === "object" && result.chat_id ? result : null);
      if (synced) patch_moss_window_meta(room_id, { window: synced });
      if (room_of()?.id === room_id) void act?.("refresh", { quiet_history: true })?.catch?.(() => {});
      if (!silent) bridge.notify("info", t("群信息已更新"));
      return true;
    } catch (error) {
      if (!silent && moss_scope_state.generation === connection) bridge.notify("error", error.message);
      return false;
    } finally {
      syncing_rooms.delete(room_id);
    }
  }

  /** Optimistically update this group window's alias (blank restores following the channel's group title). */
  async function save_group_alias(raw_alias) {
    const current = room_of();
    if (!current?.id || current.system_kind !== "steward_group") return false;
    const room_id = current.id;
    const alias = String(raw_alias ?? "").trim().slice(0, GROUP_ALIAS_LIMIT);
    const connection = moss_scope_state.generation;
    const token = alias_writes.next(room_id);
    const had_previous = moss_window_meta.has(room_id);
    const previous = had_previous ? { ...moss_window_meta.get(room_id) } : null;
    patch_moss_window_meta(room_id, { has_alias: true, alias });
    alias_saving_rooms.add(room_id);
    try {
      const result = await bridge.request(`/api/rooms/${encodeURIComponent(room_id)}/window-alias`, { alias });
      if (moss_scope_state.generation !== connection || !alias_writes.is_current(token, room_id)) return false;
      if (result?.window) patch_moss_window_meta(room_id, { window: result.window, has_alias: true, alias: result.window.alias ?? alias });
      bridge.notify("info", alias ? t("群备注名已保存") : t("已恢复跟随原群名"));
      if (room_of()?.id === room_id) {
        await act?.("refresh", { quiet_history: true })?.catch?.(() => {});
        if (moss_scope_state.generation === connection && alias_writes.is_current(token, room_id)) {
          const latest = moss_window_meta.get(room_id);
          if (latest) {
            const next = { ...latest };
            delete next.has_alias;
            delete next.alias;
            if (next.window) moss_window_meta.set(room_id, next);
            else moss_window_meta.delete(room_id);
          }
        }
      }
      return true;
    } catch (error) {
      if (moss_scope_state.generation === connection && alias_writes.is_current(token, room_id)) {
        if (had_previous) moss_window_meta.set(room_id, previous);
        else moss_window_meta.delete(room_id);
        bridge.notify("error", error.message);
      }
      return false;
    } finally {
      if (alias_writes.is_current(token, room_id)) alias_saving_rooms.delete(room_id);
    }
  }

  // Silently sync fresh group metadata once per room when opening its 房间 tab (cache-first: never clears current display).
  watch(() => [scope.value, kind.value, room_of()?.id, room_of()?.archived, Boolean(view.value.launch?.available),
    room_of()?.window?.channel, room_of()?.window?.chat_id], ([current_scope, current_kind, room_id, archived, available, channel, chat_id]) => {
    if (current_kind !== "steward_group" || !room_id || archived || !available || !channel || !chat_id) return;
    const sync_key = `${current_scope}:${room_id}`;
    if (auto_synced.has(sync_key)) return;
    auto_synced.add(sync_key);
    void sync_group_meta({ silent: true });
  }, { immediate: true });

  async function save(field, apply, request) {
    const settle = begin_moss_change(field, apply), connection = moss_scope_state.generation;
    try {
      await request();
      if (!settle(true)) return false;
      bridge.notify("info", t("已保存"));
      return true;
    } catch (error) {
      if (settle(false)) bridge.notify("error", error.message);
      return false;
    } finally {
      if (moss_scope_state.generation === connection) load_moss_steward(bridge).catch(() => {});
    }
  }

  /** Save the top-level or private settings without overwriting other in-flight fields. */
  function save_steward(field, patch) {
    const private_patch = patch.private;
    const apply = (settings) => private_patch ? patch_moss_window(settings, "private", private_patch)
      : patch.habits ? { ...settings, habits: { ...settings.habits, ...patch.habits } }
        : patch.proactive ? { ...settings, proactive: { ...settings.proactive, ...patch.proactive } }
          : { ...settings, ...patch };
    return save(`${private_patch ? "private" : "main"}:${field}`, apply, () => bridge.local_request("steward-settings", { ...patch, lang: locale }));
  }

  /** Save and optimistically update only the channels included in this edit. */
  function save_platform_formats(patch) {
    const apply = (settings) => ({ ...settings, platform_format_items:
      (settings.platform_format_items || []).map((item) => Object.hasOwn(patch, item.id) ? { ...item, value: patch[item.id] } : item) });
    return save("platform-formats", apply,
      () => bridge.local_request("steward-settings", { platform_formats: patch, lang: locale }));
  }

  function save_group(field, patch) {
    const group = group_key.value, [channel, chat_id] = group.split(":");
    return save(`${group}:${field}`, (settings) => patch_moss_window(settings, group, patch),
      () => bridge.local_request("notify", { action: "group-settings", channel, chat_id, settings: patch }));
  }
  const group_value = computed(() => ({ ...WINDOW_DEFAULTS, ...(state.settings?.windows?.[group_key.value] || {}), read_directories: read_directories_of(state.settings?.windows?.[group_key.value]) }));

  async function mutate_memory(action, fields = {}) {
    const entry = details.value;
    if (!entry) return false;
    const revision = entry.memory?.revision || entry.memory?.expected_hash || "";
    if (!revision) {
      await reload_memory();
      bridge.notify("warning", t("请先读取记忆后再试"));
      return false;
    }
    const target = key.value, read_key = `memory:${target}`, token = guard.next(read_key);
    const params = window_params(), connection = moss_scope_state.generation;
    entry.saving_memory = true;
    let conflict_reload = false;
    try {
      const result = await bridge.local_request("steward-memory", {
        action,
        revision,
        ...params,
        ...fields,
      });
      if (!guard.is_current(token, read_key)) return false;
      entry.memory = normalize_memory(result);
      entry.saved_memory = entry.memory;
      bridge.notify("info", action === "delete" ? t("已删除这条记忆。") : t("已保存"));
      return true;
    } catch (error) {
      if (guard.is_current(token, read_key)) {
        const status = Number(error?.http_status || error?.status || 0);
        const message = String(error?.message || "");
        if (status === 409 || error?.code === "memory_conflict" || /已变化|已被外部更新|conflict/i.test(message)) {
          conflict_reload = true;
        } else {
          bridge.notify("error", error.message);
        }
      }
      return false;
    } finally {
      if (guard.is_current(token, read_key)) entry.saving_memory = false;
      if (conflict_reload && guard.is_current(token, read_key) && moss_scope_state.generation === connection) {
        await load_detail("memory", entry, { action: "view", ...params }, target);
        if (entry.memory?.error) {
          bridge.notify("error", entry.memory.error);
        } else {
          bridge.notify("warning", t("记忆已变化，已重新读取最新版本，请再试一次。"));
        }
      }
    }
  }

  const append_memory = (payload) => mutate_memory("append", payload);
  const edit_memory = (payload) => mutate_memory("edit", payload);
  const delete_memory = (payload) => mutate_memory("delete", payload);
  const renew_memory = (payload) => mutate_memory("renew", payload);

  async function set_group_enabled(group, on) {
    const id = group_id(group), token = group_writes.next(id);
    const current = () => group_writes.is_current(token, id) && group_id(group) === id;
    group_edits.set(id, on);
    try {
      await bridge.local_request("notify", { channel: group.channel, action: on ? "group-enable" : "group-disable", chat_id: group.id });
      if (current()) {
        const entry = moss_local.groups?.find((item) => item.channel === group.channel && item.id === group.id);
        if (entry) entry.enabled = on;
        load_moss_local(bridge, { fresh: true });
        bridge.notify("info", t("已保存"));
      }
    } catch (error) { if (current()) bridge.notify("error", error.message); }
    finally { if (group_writes.is_current(token, id)) group_edits.delete(id); }
  }

  function remove_listed(list, action, id) {
    const apply = (settings) => ({ ...settings, proactive: { ...settings.proactive,
      [list]: (settings.proactive?.[list] || []).filter((item) => item.id !== id) } });
    return save(`${list}:${id}`, apply, () => bridge.local_request(action, { action: "remove", id }));
  }

  async function save_roster(roster) {
    const ok = await save_steward("roster", { create_preferences: roster });
    if (ok) bridge.write_create_preferences(roster, { persisted: true });
    return ok;
  }

  async function delete_history(room_id) {
    const entry = details.value;
    if (!entry || entry.deleting.has(room_id)) return;
    const read_key = `history:${key.value}`, params = window_params(), connection = moss_scope_state.generation;
    guard.invalidate(read_key);
    entry.deleting.add(room_id);
    try {
      await bridge.local_request("steward-delete", { room_id, ...params });
      entry.history = (entry.history || []).filter((item) => item.room_id !== room_id);
    } catch (error) { if (moss_scope_state.generation === connection) bridge.notify("error", error.message); }
    finally { entry.deleting.delete(room_id); }
  }

  return { state, kind, group_key, group_value, group_window, group_syncing, alias_saving, sync_group_meta, save_group_alias, save_steward, save_platform_formats, save_group, append_memory, edit_memory, delete_memory, renew_memory, reload_memory, set_group_enabled, remove_listed, save_roster, delete_history };
}
