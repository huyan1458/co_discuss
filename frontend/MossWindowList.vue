<script>
import { reactive, watch as watch_cache } from "vue";
import { load_moss_local, moss_local, moss_scope_state } from "./moss.js";
import { EXPERIENCE_REFERENCE_PREFIX, read_experience_reference } from "../runner/experience_reference.mjs";
import { create_latest_guard } from "./latest-guard.js";

// What the list shows is kept for the page's life and read as soon as the site opens (`preload_moss_windows`), so
// opening MOSS shows the last known cards at once and refreshes them in place (#17304); the list itself mounts afresh
// each time MOSS is opened. Channels and groups are `moss_local` (shared with 加入群); `excerpts` is each window's last
// message in one line, read by its id when it changes (the room list carries only the id).
const EXCERPT_CHARS = 80;
const excerpts = reactive({});
const excerpt_reads = create_latest_guard();
const reading_excerpts = new Map();
watch_cache(() => moss_scope_state.key, () => {
  excerpt_reads.invalidate_all();
  reading_excerpts.clear();
  for (const room_id of Object.keys(excerpts)) delete excerpts[room_id];
}, { flush: "sync" });

async function load_excerpt(bridge, room) {
  const latest = room.latest_id, room_id = room.id;
  if (!latest || excerpts[room_id]?.id === latest || reading_excerpts.get(room_id) === latest) return;
  const read = excerpt_reads.next(room_id);
  reading_excerpts.set(room_id, latest);
  try {
    let message = await bridge.request(`/api/rooms/${encodeURIComponent(room_id)}/messages/${latest}?limit=${EXCERPT_CHARS}`);
    if (message.text?.startsWith(EXPERIENCE_REFERENCE_PREFIX))
      message = await bridge.request(`/api/rooms/${encodeURIComponent(room_id)}/messages/${latest}`);
    const text = read_experience_reference(message.text)?.text ?? message.text;
    if (excerpt_reads.is_current(read, room_id)) excerpts[room_id] = { id: latest, text: String(text || "").slice(0, EXCERPT_CHARS).replace(/[#>*_`~[\]]+/g, "").replace(/\s+/g, " ").trim() };
  } catch { /* Keep the last readable excerpt and retry at the next refresh. */ }
  finally { if (excerpt_reads.is_current(read, room_id)) reading_excerpts.delete(room_id); }
}
/** Reads the MOSS windows' channels and groups once and the given MOSS rooms' last lines, before the list is first opened. */
export function preload_moss_windows(bridge, rooms) {
  if (moss_local.channels === null && !moss_local.loading) load_moss_local(bridge);
  for (const room of rooms) load_excerpt(bridge, room);
}
</script>

<script setup>
import { format_date, format_clock_time, calendar_day } from "./timezone.js";
/**
 * MOSS's windows (`.dev/plans/MOSS对外窗口/` §12.2): 主理人 and 私聊 always first, then the groups turned on (one waiting
 * on the owner first, the rest by last activity), and 加入群 always last. Each card is one window's room, the same height
 * whatever it has: name and time, the last message in one line, its state, and for a group today's use and whether it
 * waits on the owner. Docked as a column left of the conversation on a wide screen; in a drawer on a phone (`drawer`).
 * Emits `open-room` with a room id and `notify-settings` when the owner should bind a chat channel first.
 */
import { computed, inject, nextTick, onUnmounted, ref, watch } from "vue";
import MossJoinGroup from "./MossJoinGroup.vue";
import MossAddBotDialog from "./MossAddBotDialog.vue";
import { load_moss_steward, moss_avatar, moss_bot_name, moss_steward, moss_window_key, moss_window_state, use_moss_scope } from "./moss.js";
import { is_unread, mark_read } from "./room-seen.js";
import { t } from "./i18n.js";

// `tabs`: a narrow screen's top bar (Fable #16822, #16829): the same windows in the same order as one row of tabs, name
// and state dot only (主理人 keeps MOSS's picture), "+" last; a long press asks for the full list (`all`).
// `rail`: the docked column folded to pictures only (user #17004, after Discord's server rail); `toggle` asks to fold or unfold.
// `setup`: the window whose first page is open ("private"), so its card is the current one rather than the room behind it.
const props = defineProps({ drawer: Boolean, tabs: Boolean, rail: Boolean, setup: { type: String, default: "" } });
const is_current = (card) => props.setup ? card.kind === props.setup : Boolean(card.room && card.room.id === view.value.room?.id);
const emit = defineEmits(["open-room", "notify-settings", "all", "toggle"]);
const { view, bridge } = inject("discussion");
const scope = use_moss_scope(view);

const DEFAULT_DAILY_LIMIT = 30;
const live = (kind) => view.value.rooms.filter((room) => room.system_kind === kind && !room.archived);
const main_room = computed(() => live("steward")[0] || null);
const private_room = computed(() => live("steward_private")[0] || null);
const activity = (room) => Date.parse(room?.latest_speech_at || room?.latest_at || room?.created_at || 0) || 0;

// Refreshed each time the list appears; until the first read finishes the cards show placeholders.
watch(scope, () => load_moss_local(bridge), { immediate: true });
const channels = computed(() => moss_local.channels);
const group_state = computed(() => Object.fromEntries((moss_local.groups || []).map((group) => [`${group.channel}:${group.id}`, group])));
const channel_bound = computed(() => channels.value === null ? null : channels.value.some((item) => item.enabled !== false && item.ready));

const groups = computed(() => live("steward_group").map((room) => ({ room, state: group_state.value[moss_window_key(room)] || null }))
  .sort((left, right) => Number(Boolean(right.state?.pending_owner)) - Number(Boolean(left.state?.pending_owner)) || activity(right.room) - activity(left.room)));
// External bots' windows (`steward_bot`), after the groups, by last activity.
const bots = computed(() => live("steward_bot").sort((left, right) => activity(right) - activity(left)));
const first_bot_key = computed(() => bots.value[0]?.id || "");

watch(() => [scope.value, ...[main_room.value, private_room.value, ...groups.value.map((item) => item.room), ...bots.value].filter(Boolean).map((room) => `${room.id}:${room.latest_id}`)].join(","),
  () => { for (const room of [main_room.value, private_room.value, ...groups.value.map((item) => item.room), ...bots.value]) if (room) load_excerpt(bridge, room); }, { immediate: true });

const WAIT_TICK_MS = 5000;
const now = ref(Date.now() / 1000);
const wait_tick = setInterval(() => { if (bots.value.length) now.value = Date.now() / 1000; }, WAIT_TICK_MS);
onUnmounted(() => clearInterval(wait_tick));

const STATES = { running: () => t("工作中"), awaiting: () => t("等你回答"), waiting_user: () => t("等你回答"), waiting_approval: () => t("等待批准"), slow: () => t("处理较久"), failed: () => t("执行失败"), new: () => t("有新结果") };
// The same judgement as the sidebar's MOSS lamp, so a window at work lights its tab even when another window is open (#24197).
function state_of(room) {
  const attention = room ? moss_window_state(room, view.value.room, now.value) : null;
  return { kind: attention?.kind || "idle", label: STATES[attention?.kind]?.() || t("空闲") };
}
function card_can_mark_read(card) {
  const room = card?.room;
  if (!room) return false;
  const state = state_of(room).kind;
  return is_unread(room) || ["new", "failed", "quota", "waiting_user", "awaiting"].includes(state);
}
function card_menu(card) {
  const room = card?.room;
  const state = room ? state_of(room).kind : "";
  return [[
    {
      label: t("标为已读"),
      icon: "i-lucide-check-check",
      disabled: !card_can_mark_read(card),
      onSelect: () => { if (room) mark_read(bridge, room, true, ["waiting_user", "awaiting"].includes(state)); },
    },
  ]];
}
function time_of(room) {
  if (!room) return "";
  const at = activity(room);
  if (!at) return "";
  const date = new Date(at), now = new Date();
  return calendar_day(date) === calendar_day(now)
    ? format_clock_time(date, { hour: "2-digit", minute: "2-digit", hour12: false })
    : format_date(date, { month: "numeric", day: "numeric" });
}

const joining = reactive(new Map());
const cards = computed(() => [
  { key: "main", kind: "main", room: main_room.value, name: t("主理人"), icon: moss_avatar(main_room.value).src },
  { key: "private", kind: "private", room: private_room.value, name: t("私信"), icon: "i-lucide-message-circle",
    muted: channel_bound.value === false, note: channel_bound.value === false ? t("还没有绑定聊天渠道") : !private_room.value ? t("还没有消息") : "" },
  // A group being turned on shows at once, ahead of the others, until its window's room arrives (UI first, #16110).
  ...[...joining.entries()].filter(([key]) => !groups.value.some(({ room }) => moss_window_key(room) === key))
    .map(([key, item]) => ({ key: `joining:${key}`, kind: "group", room: null, name: item.title, icon: "i-lucide-users", note: t("正在开启…"),
      usage: t("今天 {used}/{limit}", { used: 0, limit: item.limit }) })),
  ...groups.value.map(({ room, state }) => ({ key: room.id, kind: "group", room, name: room.title || room.window?.chat_id || room.id, icon: "i-lucide-users",
    usage: t("今天 {used}/{limit}", { used: state?.used_today ?? 0, limit: state?.daily_limit ?? DEFAULT_DAILY_LIMIT }), waiting: Boolean(state?.pending_owner) })),
  ...bots.value.map((room) => ({ key: room.id, kind: "bot", room, name: moss_bot_name(room), icon: "i-lucide-bot", avatar: room.external_bot?.avatar || "" })),
]);

// 私聊 without a room yet: with no software chosen, the same first page as 主理人's (the window cannot be made before
// it has one, #17292); otherwise say why it is empty and, with no channel bound, where to bind one.
const private_help = ref(false);
async function choose(card) {
  if (card.room) { if (props.setup || card.room.id !== view.value.room?.id) emit("open-room", card.room.id); }
  else if (card.kind === "main") bridge.open_steward();
  else if (card.kind === "private") {
    const connection = moss_scope_state.generation;
    try {
      if (!moss_steward.settings?.private) await load_moss_steward(bridge);
      if (moss_scope_state.generation !== connection || !moss_steward.settings?.private) return;
      if (!moss_steward.settings.private.adapter) { document.dispatchEvent(new CustomEvent("discuss:steward-setup", { detail: "private" })); return; }
      load_moss_steward(bridge).catch(() => {});
    } catch (error) { if (moss_scope_state.generation === connection) bridge.notify("error", error.message); return; }
    private_help.value = true;
  }
}
// "加入群" (#16110): pick a group and its settings in a dialog, then turn it on here. The card shows at once; once the
// computer has made the group's window, it opens; a refusal takes the card away and says why.
const add_open = ref(false);
// "+" offers both ways to add a window; 添加外部 Bot opens its three-step dialog and, once made, the bot's window.
const bot_open = ref(false);
const add_items = computed(() => [[
  { label: t("加入群"), icon: "i-lucide-users", onSelect: () => { add_open.value = true; } },
  { label: t("添加外部 Bot"), icon: "i-lucide-bot", onSelect: () => { bot_open.value = true; } },
]]);
async function bot_created(room_id) {
  const connection = moss_scope_state.generation;
  try { await bridge.show_steward_room(room_id); }
  catch (error) { if (moss_scope_state.generation === connection) bridge.notify("error", error.message); }
}
// Tabs: a long press (or a right click) opens the full list instead of switching; the open window's tab is kept in view.
const strip = ref(null);
const LONG_PRESS_MS = 550;
let press_timer = 0, long_pressed = false;
function press_start(event) {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  long_pressed = false;
  clearTimeout(press_timer);
  press_timer = setTimeout(() => { long_pressed = true; emit("all"); }, LONG_PRESS_MS);
}
function press_end() { clearTimeout(press_timer); }
function tab_click(card) {
  if (long_pressed) { long_pressed = false; return; }
  choose(card);
}
const current_tab_key = computed(() => (props.tabs ? cards.value.find(is_current)?.key || "" : ""));
watch(current_tab_key, (key) => {
  if (!key) return;
  nextTick(() => {
    const nav = strip.value, item = nav?.querySelector(".is-current");
    if (!nav || !item) return;
    const nav_rect = nav.getBoundingClientRect(), item_rect = item.getBoundingClientRect();
    if (item_rect.left < nav_rect.left) nav.scrollLeft += item_rect.left - nav_rect.left;
    else if (item_rect.right > nav_rect.right) nav.scrollLeft += item_rect.right - nav_rect.right;
  });
}, { immediate: true });
watch(scope, () => { joining.clear(); private_help.value = false; });
async function join({ channel, group, settings, introduce }) {
  const key = `${channel}:${group.id}`;
  if (joining.has(key)) return;
  const connection = moss_scope_state.generation;
  joining.set(key, { title: group.title || group.id, limit: settings.daily_limit ?? DEFAULT_DAILY_LIMIT });
  try {
    const result = await bridge.local_request("notify", { action: "group-enable", channel, chat_id: group.id,
      ...(Object.keys(settings).length ? { settings } : {}), ...(introduce ? { introduce: true } : {}) });
    const room_id = result?.room_id || result?.group?.room;
    if (moss_scope_state.generation !== connection) return;
    await load_moss_local(bridge, { fresh: true });
    if (room_id && moss_scope_state.generation === connection) await bridge.show_steward_room(room_id);
  } catch (error) { if (moss_scope_state.generation === connection) bridge.notify("error", t("没能让 MOSS 进入「{name}」：{error}", { name: group.title || group.id, error: error.message })); }
  finally { if (moss_scope_state.generation === connection) joining.delete(key); }
}
</script>

<template>
  <nav v-if="tabs" ref="strip" class="moss-window-tabs" role="tablist" :aria-label="t('MOSS 的窗口')">
    <template v-for="card in cards" :key="card.key">
      <span v-if="card.key === first_bot_key" class="moss-window-tabs-sep" aria-hidden="true"></span>
      <button type="button" role="tab" class="moss-window-tab" :class="{ 'is-current': is_current(card), 'is-muted': card.muted }"
        :aria-selected="is_current(card)" :data-state="card.waiting ? 'owner' : state_of(card.room).kind"
        :title="card.waiting ? t('{name} · 在等你答复', { name: card.name }) : t('{name} · {state}', { name: card.name, state: state_of(card.room).label })"
        @click="tab_click(card)" @pointerdown="press_start" @pointerup="press_end" @pointerleave="press_end" @pointercancel="press_end" @contextmenu.prevent="emit('all')">
        <img v-if="card.kind === 'main'" :src="card.icon" class="moss-window-tab-avatar" alt="" /><img v-else-if="card.avatar" :src="card.avatar" class="moss-window-tab-avatar is-round" alt="" /><UIcon v-else-if="card.kind === 'bot'" :name="card.icon" class="moss-window-tab-icon" aria-hidden="true" /><span class="moss-window-tab-dot" aria-hidden="true"></span><span class="moss-window-tab-name">{{ card.name }}</span>
      </button>
    </template>
    <UDropdownMenu :items="add_items" :content="{ align: 'end' }" :ui="{ content: 'channel-menu' }">
      <button type="button" class="moss-window-tab is-add" :aria-label="t('添加窗口')" :title="t('添加窗口')"><UIcon name="i-lucide-plus" /></button>
    </UDropdownMenu>
  </nav>
  <nav v-else class="moss-windows" :class="{ 'is-drawer': drawer, 'is-rail': rail && !drawer }" :aria-label="t('MOSS 的窗口')">
    <header v-if="!drawer" class="moss-windows-head">
      <strong v-if="!rail">{{ t("窗口") }}</strong>
      <button type="button" class="moss-windows-fold" :aria-expanded="!rail" :aria-label="rail ? t('展开窗口列表') : t('收起窗口列表')" :title="rail ? t('展开窗口列表') : t('收起窗口列表')" @click="emit('toggle')">
        <UIcon :name="rail ? 'i-lucide-chevrons-right' : 'i-lucide-chevrons-left'" />
      </button>
    </header>
    <!-- One row per window, as a chat app lists conversations: picture with a state lamp, name and time, the last line. -->
    <ul class="moss-windows-list">
      <template v-for="card in cards" :key="card.key">
        <li v-if="card.key === first_bot_key" class="moss-windows-sep" role="separator" :aria-hidden="rail && !drawer ? 'true' : undefined">
          <span v-if="!rail || drawer">{{ t("外部 Bot") }}</span>
        </li>
        <li>
          <UContextMenu :items="card_menu(card)" :ui="{ content: 'channel-menu channel-topic-menu' }">
            <button type="button" class="moss-window-card" :class="{ 'is-current': is_current(card), 'is-muted': card.muted }"
              :aria-current="is_current(card) ? 'page' : undefined" :data-state="card.waiting ? 'owner' : state_of(card.room).kind"
              :title="card.waiting ? t('{name} · 在等你答复', { name: card.name }) : t('{name} · {state}', { name: card.name, state: state_of(card.room).label })" @click="choose(card)">
              <!-- A group shows the first character of its name, so folded pictures can be told apart. -->
              <span class="moss-window-card-icon"><img v-if="card.kind === 'main'" :src="card.icon" alt="" /><img v-else-if="card.avatar" :src="card.avatar" class="is-avatar" alt="" /><span v-else-if="card.kind === 'group'" class="moss-window-card-initial" aria-hidden="true">{{ [...card.name][0] }}</span><UIcon v-else :name="card.icon" /><i class="moss-window-card-lamp" aria-hidden="true"></i></span>
              <span v-if="!rail || drawer" class="moss-window-card-body">
                <span class="moss-window-card-top"><strong>{{ card.name }}</strong><time>{{ time_of(card.room) }}</time></span>
                <span class="moss-window-card-foot">
                  <span class="moss-window-card-excerpt">{{ card.note || excerpts[card.room?.id]?.text || state_of(card.room).label }}</span>
                  <span v-if="card.waiting" class="moss-window-card-waiting">{{ t("在等你答复") }}</span>
                  <span v-else-if="card.kind === 'bot' && ['waiting_approval', 'slow'].includes(state_of(card.room).kind)" class="moss-window-card-waiting">{{ state_of(card.room).label }}</span>
                  <span v-else-if="card.kind === 'group'" class="moss-window-card-usage">{{ card.usage }}</span>
                </span>
              </span>
            </button>
          </UContextMenu>
        </li>
      </template>
      <li>
        <UDropdownMenu :items="add_items" :content="{ align: 'start' }" :ui="{ content: 'channel-menu' }">
          <button type="button" class="moss-window-card is-add" :aria-label="t('添加窗口')" :title="rail && !drawer ? t('添加窗口') : undefined">
            <span class="moss-window-card-icon"><UIcon name="i-lucide-plus" /></span>
            <span v-if="!rail || drawer" class="moss-window-card-add">{{ t("添加窗口") }}</span>
          </button>
        </UDropdownMenu>
      </li>
    </ul>
  </nav>
  <MossJoinGroup v-model:open="add_open" @confirm="join" @notify-settings="emit('notify-settings')" />
  <MossAddBotDialog v-model:open="bot_open" @created="bot_created" />
  <UModal v-model:open="private_help" :title="t('私信')" :ui="{ content: 'glass-panel studio-modal channel-folder-modal', body: 'dialog-body' }">
    <template #body>
      <div class="moss-private-help">
        <p>{{ t("你在微信、QQ 等聊天渠道里发给 MOSS 的私信，都汇到这个窗口。对话各自独立，记忆与主理人共享；群窗口仍相互隔离。") }}</p>
        <p v-if="channel_bound === false">{{ t("还没有绑定聊天渠道。在“设置 → 通知”里绑定后，就能在手机上给 MOSS 发私信。") }}</p>
        <p v-else>{{ t("在已绑定的聊天渠道里给 MOSS 发一条私信，就会出现在这里。") }}</p>
        <UButton v-if="channel_bound === false" :label="t('去绑定聊天渠道')" icon="i-lucide-settings" @click="private_help = false; emit('notify-settings')" />
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.moss-windows { display: flex; flex-direction: column; min-height: 0; height: 100%; }
/* A compact heading whose text sits on the page title's line (54px, centred), with the fold button at its end. */
.moss-windows-head { display: flex; align-items: center; justify-content: space-between; flex-shrink: 0; height: 54px; padding: 0 8px 0 16px; }
.moss-windows-head > strong { color: var(--ui-text-highlighted); font-size: 14px; }
.moss-windows-fold { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 7px; color: var(--ui-text-muted); }
.moss-windows-fold > :deep(svg) { width: 16px; height: 16px; }
@media (hover: hover) { .moss-windows-fold:hover { background: color-mix(in srgb, var(--ui-text) 8%, transparent); color: var(--ui-text-highlighted); } }
.moss-windows-list { display: grid; align-content: start; gap: 2px; flex: 1; min-height: 0; margin: 0; padding: 4px 8px 8px; overflow-y: auto; list-style: none; }
.moss-windows.is-drawer .moss-windows-list { padding: 4px 0 8px; overflow: visible; }
/* Every row the same height whatever it carries: picture, then two fixed lines (name and time; last line and its end). */
.moss-window-card { position: relative; display: grid; grid-template-columns: 36px minmax(0, 1fr); align-items: center; gap: 10px; width: 100%; height: 56px; padding: 0 10px; border-radius: 8px; text-align: left; transition: background .12s; }
@media (hover: hover) { .moss-window-card:hover { background: color-mix(in srgb, var(--ui-text) 6%, transparent); } }
.moss-window-card.is-current { background: color-mix(in srgb, var(--ui-text) 10%, transparent); }
.moss-window-card.is-muted { opacity: .55; }
.moss-window-card-icon { position: relative; display: grid; place-items: center; width: 36px; height: 36px; border-radius: 50%; background: color-mix(in srgb, var(--ui-text) 9%, transparent); color: var(--ui-text-muted); }
.moss-window-card-icon > img { width: 30px; height: 30px; object-fit: contain; }
.moss-window-card-icon > img.is-avatar { width: 36px; height: 36px; border-radius: 50%; object-fit: cover; }
.moss-window-card-icon > :deep(svg) { width: 17px; height: 17px; }
.moss-window-card-initial { color: var(--ui-text-toned); font-size: 15px; font-weight: 600; line-height: 1; }
/* The state lamp on the picture's corner: grey idle, green working, amber waiting on you, red failed: the room lamps colours (#24099). */
.moss-window-card-lamp { position: absolute; right: -1px; bottom: -1px; width: 11px; height: 11px; border: 2px solid var(--moss-windows-bg, var(--ui-bg)); border-radius: 50%; background: var(--ui-text-dimmed); }
.moss-window-card[data-state="running"] .moss-window-card-lamp { background: var(--status-running); animation: channel-room-breathe 2s ease-in-out infinite; }
.moss-window-card:is([data-state="awaiting"], [data-state="waiting_user"], [data-state="waiting_approval"], [data-state="slow"], [data-state="owner"]) .moss-window-card-lamp { background: var(--status-waiting); }
.moss-window-card[data-state="failed"] .moss-window-card-lamp { background: var(--status-error); }
.moss-window-card[data-state="new"] .moss-window-card-lamp { background: var(--status-new); }
.moss-window-card-body { display: grid; grid-template-rows: 20px 18px; min-width: 0; }
.moss-window-card-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.moss-window-card-top > strong { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.moss-window-card-top > time { flex-shrink: 0; color: var(--ui-text-dimmed); font-size: 11px; font-variant-numeric: tabular-nums; }
.moss-window-card-foot { display: flex; align-items: center; gap: 6px; min-width: 0; color: var(--ui-text-dimmed); font-size: 11px; white-space: nowrap; }
.moss-window-card-excerpt { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-text-muted); font-size: 12px; line-height: 18px; text-overflow: ellipsis; }
/* Only while a question waits (#16043); it takes the usage's place at the end of the line. */
.moss-window-card-waiting { flex-shrink: 0; padding: 0 6px; border-radius: 999px; background: color-mix(in srgb, var(--ui-warning) 16%, transparent); color: var(--ui-warning); }
.moss-window-card-usage { flex-shrink: 0; font-variant-numeric: tabular-nums; }
/* 加入群 is one more row, its picture a dashed ring. */
.moss-window-card.is-add { color: var(--ui-text-muted); font-size: 13px; }
.moss-window-card.is-add > .moss-window-card-icon { border: 1px dashed var(--ui-border-accented); background: none; }
@media (hover: hover) { .moss-window-card.is-add:hover { color: var(--ui-text-highlighted); } }
/* Visual split before external bots, rendered only when at least one bot exists. */
.moss-windows-sep { margin: 6px 10px 2px; padding-top: 8px; border-top: 1px solid var(--ui-border-muted); color: var(--ui-text-dimmed); font-size: 11px; line-height: 16px; }
/* Folded: pictures only, centred in a 60px rail; the open window keeps the same tinted ground as when unfolded (no edge bar: on the seam it read as the site sidebar's marker). */
.moss-windows.is-rail .moss-windows-head { justify-content: center; padding: 0; }
.moss-windows.is-rail .moss-windows-list { justify-items: center; gap: 6px; padding: 4px 0 8px; }
.moss-windows.is-rail .moss-windows-sep { width: 20px; height: 1px; margin: 2px auto; padding: 0; border: 0; background: var(--ui-border-accented); }
.moss-windows.is-rail .moss-window-card { grid-template-columns: 36px; width: 48px; height: 48px; padding: 0 6px; border-radius: 12px; }
/* The tab row: scrolls sideways, no bar, each tab one line; the dot says idle, working or waiting on you. */
.moss-window-tabs { display: flex; align-items: center; gap: 4px; min-width: 0; overflow-x: auto; scrollbar-width: none; overscroll-behavior-x: contain; }
.moss-window-tabs::-webkit-scrollbar { display: none; }
.moss-window-tabs-sep { flex-shrink: 0; width: 1px; height: 14px; margin: 0 2px; background: var(--ui-border-accented); }
.moss-window-tab { display: inline-flex; flex-shrink: 0; align-items: center; gap: 6px; height: 30px; padding: 0 10px; border-radius: 999px; color: var(--ui-text-muted); font-size: 13px; white-space: nowrap; -webkit-touch-callout: none; user-select: none; }
.moss-window-tab.is-current { background: color-mix(in srgb, var(--ui-bg-accented) 85%, transparent); color: var(--ui-text-highlighted); font-weight: 600; }
.moss-window-tab.is-muted { opacity: .55; }
.moss-window-tab.is-add { width: 30px; padding: 0; justify-content: center; border: 1px dashed var(--ui-border); }
.moss-window-tab-avatar { width: 18px; height: 18px; object-fit: contain; }
.moss-window-tab-avatar.is-round { border-radius: 50%; object-fit: cover; }
.moss-window-tab-icon { flex-shrink: 0; width: 14px; height: 14px; color: var(--ui-text-muted); }
.moss-window-tab-name { max-width: 8em; overflow: hidden; text-overflow: ellipsis; }
.moss-window-tab-dot { flex-shrink: 0; width: 7px; height: 7px; border-radius: 50%; background: var(--ui-text-dimmed); }
.moss-window-tab[data-state="running"] .moss-window-tab-dot { background: var(--status-running); animation: channel-room-breathe 2s ease-in-out infinite; }
.moss-window-tab:is([data-state="awaiting"], [data-state="waiting_user"], [data-state="waiting_approval"], [data-state="slow"]) .moss-window-tab-dot { background: var(--status-waiting); }
.moss-window-tab[data-state="failed"] .moss-window-tab-dot { background: var(--status-error); }
.moss-window-tab[data-state="new"] .moss-window-tab-dot { background: var(--status-new); }
/* A group waiting on your answer: the brightest dot, with a ring so it reads at a glance. */
.moss-window-tab[data-state="owner"] .moss-window-tab-dot { width: 8px; height: 8px; background: var(--status-waiting); box-shadow: 0 0 0 3px color-mix(in srgb, var(--status-waiting) 30%, transparent); }
.moss-private-help { display: grid; gap: 10px; color: var(--ui-text-toned); font-size: 14px; line-height: 1.6; }
.moss-private-help > p { margin: 0; }
.moss-private-help > button { justify-self: start; }
</style>
