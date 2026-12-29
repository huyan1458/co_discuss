<script setup>
/**
 * Independent multi-turn side chat pane (`/btw`, `/side`).
 * Layout follows Design_UI设计说明.md: fixed top tab strip + compact one-line status bar + scrollable multi-turn
 * messages + bottom composer, notifications via `bridge.notify`, and NO nested side chat button inside.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { t } from "./i18n.js";
import { ENTER_SENDS } from "./enter-sends.js";
import { quote_in_room } from "./file-preview.js";
import {
  can_create_side_chat,
  close_side_chat,
  create_side_chat,
  load_side_chat_detail,
  load_side_chats,
  quote_to_main_composer,
  resolve_side_chat_parent,
  select_side_chat_tab,
  send_side_chat_message,
  side_chat_session,
  side_chat_state,
  side_chat_status_label,
  side_chat_tab_title,
  side_room_key,
  stop_side_chat_message,
  sync_side_chat_state,
} from "./side-chat.js";

const POLL_MS = 2000;
const { view, bridge } = inject("discussion");

const room = computed(() => view.value.room);
const room_id = computed(() => room.value?.id || "");
const room_key = computed(() => side_room_key(view.value));
const session = computed(() => side_chat_session(room_key.value));
const open_tabs = computed(() => session.value.open_ids.map((id) => {
  const detail = session.value.details.get(id);
  const summary = session.value.chats.find((item) => item.id === id);
  return detail || summary || { id, title: "", mode: "portable", messages: [] };
}));
const active_chat = computed(() => {
  const id = session.value.active_id;
  if (id == null) return null;
  return session.value.details.get(id) || session.value.chats.find((item) => item.id === id) || null;
});
const active_messages = computed(() => active_chat.value?.messages || []);
const active_running_message = computed(() =>
  [...active_messages.value].reverse().find((item) => item.status === "pending" || item.status === "running") || null,
);
const is_sending = computed(() => active_chat.value ? Boolean(session.value.sending.get(active_chat.value.id)) : false);
const draft = computed({
  get: () => active_chat.value ? (session.value.drafts.get(active_chat.value.id) || "") : "",
  set: (value) => {
    if (active_chat.value) session.value.drafts.set(active_chat.value.id, value);
  },
});
const status_text = computed(() => active_chat.value ? side_chat_status_label(active_chat.value, t) : t("无进行中的侧聊"));
const fallback_hint = computed(() => active_chat.value?.mode === "portable" && active_chat.value?.fallback_reason
  ? active_chat.value.fallback_reason : "");
const parent_member = computed(() => {
  const chat = active_chat.value;
  if (chat?.parent_member_id) {
    return (room.value?.free?.members || []).find((item) => item.id === chat.parent_member_id) || null;
  }
  return resolve_side_chat_parent(room.value);
});
const parent_label = computed(() => parent_member.value ? bridge.display_name(parent_member.value.name) : "");
const history_items = computed(() => {
  const chats = session.value.chats || [];
  if (!chats.length) {
    return [[{ label: t("暂无历史侧聊"), disabled: true }]];
  }
  return [chats.map((chat) => {
    const is_open = session.value.open_ids.includes(chat.id);
    const label = side_chat_tab_title(chat, t);
    const mode = chat.mode === "native" ? t("原生分叉") : t("文本交接");
    return {
      label: is_open ? `${label} · ${t("已打开")}` : `${label} · ${mode}`,
      icon: is_open ? "i-lucide-check" : "i-lucide-message-square-dashed",
      onSelect: () => handle_select_tab(chat.id),
    };
  })];
});

const creating = ref(false);
const scroller = ref(null);
const composer_el = ref(null);
let poll_timer = 0;

function render_md(text) {
  return window.discuss_markdown?.render_markdown
    ? window.discuss_markdown.render_markdown(String(text || ""), [], { message_refs: true })
    : String(text || "");
}

function scroll_to_bottom() {
  nextTick(() => {
    const el = scroller.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

async function refresh_list() {
  if (!room_id.value || document.hidden) return;
  try {
    await load_side_chats(bridge, room_id.value, { key: room_key.value });
    if (session.value.active_id != null) {
      await load_side_chat_detail(bridge, room_id.value, session.value.active_id, { key: room_key.value });
    }
  } catch (error) {
    if (!session.value.loaded) bridge.notify("error", error.message || t("未能读取侧聊列表"));
  }
}

async function refresh_active() {
  if (!room_id.value || session.value.active_id == null || document.hidden) return;
  try {
    await load_side_chat_detail(bridge, room_id.value, session.value.active_id, { key: room_key.value });
  } catch {
    // Keep already rendered cache on silent refresh failure.
  }
}

function schedule_poll() {
  clearTimeout(poll_timer);
  if (document.hidden || !room_id.value) return;
  if (active_running_message.value) {
    poll_timer = setTimeout(async () => {
      await refresh_active();
      schedule_poll();
    }, POLL_MS);
  }
}

async function handle_new_chat() {
  if (creating.value || !room_id.value) return;
  const parent = resolve_side_chat_parent(room.value);
  const check = can_create_side_chat(room.value, parent, view.value.messages);
  if (!check.ok) {
    bridge.notify("warning", check.reason === "first_turn_running" ? t("首轮回复完成后可用") : t("当前没有可分叉的成员"));
    return;
  }
  creating.value = true;
  try {
    const created = await create_side_chat(bridge, room_id.value, {
      parent_member_id: parent.id,
      mode: "portable",
      fork_after_message_id: check.fork_after_message_id,
    }, { key: room_key.value, activate: true });
    if (created?.id != null) {
      nextTick(() => composer_el.value?.focus());
    }
  } catch (error) {
    bridge.notify("error", error.message || t("创建侧聊失败"));
  } finally {
    creating.value = false;
  }
}

function handle_select_tab(id) {
  select_side_chat_tab(id, { key: room_key.value });
  refresh_active();
}

async function handle_close_tab(id) {
  try {
    await close_side_chat(bridge, room_id.value, id, { key: room_key.value, delete_unused: true });
  } catch (error) {
    bridge.notify("error", error.message || t("关闭侧聊失败"));
  }
}

async function handle_send() {
  if (!active_chat.value || !room_id.value || is_sending.value) return;
  const text = draft.value.trim();
  if (!text) return;
  const chat_id = active_chat.value.id;
  draft.value = "";
  try {
    await send_side_chat_message(bridge, room_id.value, chat_id, text, { key: room_key.value });
    scroll_to_bottom();
    schedule_poll();
  } catch (error) {
    draft.value = text;
    bridge.notify("error", error.message || t("侧聊发送失败"));
  }
}

async function handle_stop() {
  const msg = active_running_message.value;
  if (!msg || !active_chat.value || !room_id.value) return;
  try {
    await stop_side_chat_message(bridge, room_id.value, active_chat.value.id, msg.id, { key: room_key.value });
  } catch (error) {
    bridge.notify("error", error.message || t("停止侧聊失败"));
  }
}

function handle_quote(reply_text) {
  const excerpt = quote_to_main_composer(reply_text, {
    side_chat: active_chat.value,
    room_id: room_id.value,
    shown_room_id: room_id.value,
    add_excerpt: quote_in_room,
    label: active_chat.value?.id ? t("侧聊 #{id}", { id: active_chat.value.id }) : t("侧聊"),
  });
  if (excerpt) bridge.notify("info", t("已引用到主聊输入框，未自动发送"));
}

function handle_keydown(event) {
  if (!ENTER_SENDS || event.isComposing) return;
  if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    handle_send();
  }
}

function on_visibility() {
  if (!document.hidden) {
    refresh_list();
    schedule_poll();
  } else {
    clearTimeout(poll_timer);
  }
}

watch(room_key, (key) => {
  sync_side_chat_state(key);
  refresh_list();
}, { immediate: true });

watch(() => active_running_message.value?.id, () => {
  schedule_poll();
});

watch(() => active_messages.value.length, () => {
  scroll_to_bottom();
});

watch(() => side_chat_state.active_id, (id) => {
  if (id != null && room_id.value && !session.value.details.get(id)?.messages) {
    load_side_chat_detail(bridge, room_id.value, id, { key: room_key.value }).catch(() => {});
  }
});

onMounted(() => {
  document.addEventListener("visibilitychange", on_visibility);
  schedule_poll();
});

onBeforeUnmount(() => {
  clearTimeout(poll_timer);
  document.removeEventListener("visibilitychange", on_visibility);
});
</script>

<template>
  <section class="side-chat-pane" :aria-label="t('侧聊')">
    <header class="side-chat-tabbar" role="tablist" :aria-label="t('已打开的侧聊')">
      <div class="side-chat-tabs">
        <div
          v-for="chat in open_tabs"
          :key="chat.id"
          class="side-chat-tab"
          :class="{ 'is-active': session.active_id === chat.id }"
          role="tab"
          :aria-selected="session.active_id === chat.id"
          tabindex="0"
          @click="handle_select_tab(chat.id)"
          @keydown.enter="handle_select_tab(chat.id)"
        >
          <span class="side-chat-tab-label">{{ side_chat_tab_title(chat, t) }}</span>
          <button
            type="button"
            class="side-chat-tab-close"
            :aria-label="t('关闭侧聊标签')"
            :title="t('关闭侧聊标签')"
            @click.stop="handle_close_tab(chat.id)"
          >
            <UIcon name="i-lucide-x" />
          </button>
        </div>
      </div>
      <UDropdownMenu
        :items="history_items"
        :content="{ align: 'end', sideOffset: 4 }"
        :ui="{ content: 'channel-menu' }"
      >
        <UButton
          icon="i-lucide-history"
          size="xs"
          variant="ghost"
          color="neutral"
          class="side-chat-history"
          :aria-label="t('历史侧聊')"
          :title="t('历史侧聊')"
        />
      </UDropdownMenu>
      <UButton
        icon="i-lucide-plus"
        size="xs"
        variant="ghost"
        color="neutral"
        class="side-chat-new"
        :loading="creating"
        :aria-label="t('新建侧聊')"
        :title="t('新建侧聊')"
        @click="handle_new_chat"
      />
    </header>

    <div class="side-chat-status">
      <span class="side-chat-status-main">
        <span v-if="parent_label" class="side-chat-parent">{{ parent_label }} · </span>
        <span>{{ status_text }}</span>
      </span>
      <UTooltip v-if="fallback_hint" :text="fallback_hint">
        <span class="side-chat-fallback" :title="fallback_hint">
          <UIcon name="i-lucide-info" />
          <span>{{ t("降级原因") }}</span>
        </span>
      </UTooltip>
    </div>

    <div ref="scroller" class="side-chat-messages">
      <div v-if="!active_chat" class="side-chat-empty">
        <UIcon name="i-lucide-message-square-dashed" />
        <p>{{ t("打开一个侧聊，可在不影响主任务的情况下连续追问。") }}</p>
        <p class="side-chat-empty-hint">{{ t("主输入框支持 /btw 或 /side 直接发起侧聊。") }}</p>
        <UButton
          icon="i-lucide-plus"
          :label="t('新建侧聊')"
          size="sm"
          color="neutral"
          variant="soft"
          :loading="creating"
          @click="handle_new_chat"
        />
      </div>

      <div v-else-if="!active_messages.length" class="side-chat-empty">
        <p>{{ t("向当前锚点发起只读追问，不会修改项目文件或打断主任务。") }}</p>
      </div>

      <template v-else>
        <article v-for="msg in active_messages" :key="msg.id" class="side-chat-turn">
          <div class="side-chat-q">
            <span class="side-chat-role">{{ t("你") }}</span>
            <p class="side-chat-q-text">{{ msg.text }}</p>
          </div>
          <div class="side-chat-a">
            <div class="side-chat-a-head">
              <span class="side-chat-role">{{ parent_label || t("助手") }}</span>
              <span v-if="msg.status === 'pending'" class="side-chat-badge">{{ t("排队中") }}</span>
              <span v-else-if="msg.status === 'running'" class="side-chat-badge is-running">{{ t("思考中…") }}</span>
              <span v-else-if="msg.status === 'stopped'" class="side-chat-badge">{{ t("已停止") }}</span>
              <span v-else-if="msg.status === 'failed'" class="side-chat-badge is-failed">{{ t("失败") }}</span>
            </div>
            <div v-if="msg.reply" class="side-chat-a-body markdown-body" v-html="render_md(msg.reply)"></div>
            <p v-else-if="msg.status === 'failed' && msg.reason" class="side-chat-reason">{{ msg.reason }}</p>
            <p v-else-if="msg.status === 'pending' || msg.status === 'running'" class="side-chat-waiting">{{ t("正在等待只读回复…") }}</p>
            <div v-if="msg.reply" class="side-chat-a-actions">
              <UButton
                icon="i-lucide-quote"
                :label="t('引用到主聊')"
                size="xs"
                variant="ghost"
                color="neutral"
                @click="handle_quote(msg.reply)"
              />
            </div>
          </div>
        </article>
      </template>
    </div>

    <footer class="side-chat-composer">
      <textarea
        ref="composer_el"
        v-model="draft"
        class="side-chat-input"
        rows="2"
        :disabled="!active_chat"
        :placeholder="active_chat ? t('输入侧聊追问…') : t('请先新建侧聊')"
        :aria-label="t('侧聊追问输入框')"
        @keydown="handle_keydown"
      ></textarea>
      <div class="side-chat-composer-actions">
        <span class="side-chat-readonly-hint">{{ t("只读侧聊 · 不改动主项目") }}</span>
        <div class="side-chat-buttons">
          <UButton
            v-if="active_running_message"
            icon="i-lucide-square"
            :label="t('停止')"
            size="xs"
            color="neutral"
            variant="soft"
            @click="handle_stop"
          />
          <UButton
            v-else
            icon="i-lucide-arrow-up"
            :label="t('发送')"
            size="xs"
            color="neutral"
            :loading="is_sending"
            :disabled="!active_chat || !draft.trim()"
            @click="handle_send"
          />
        </div>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.side-chat-pane {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  height: 100%;
  min-height: 0;
  flex: 1 1 auto;
  align-self: stretch;
  box-sizing: border-box;
  color: inherit;
}
.side-chat-tabbar {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 36px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--ui-border, rgba(128, 128, 128, 0.2));
  flex-shrink: 0;
}
.side-chat-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  flex: 1;
  min-width: 0;
}
.side-chat-tab {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 180px;
  padding: 3px 6px 3px 8px;
  border-radius: 6px;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  white-space: nowrap;
  background: transparent;
  color: inherit;
  opacity: 0.78;
}
.side-chat-tab.is-active {
  background: var(--ui-bg-elevated, rgba(128, 128, 128, 0.14));
  opacity: 1;
  font-weight: 500;
}
.side-chat-tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
}
.side-chat-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  opacity: 0.65;
  padding: 0;
}
.side-chat-tab-close:hover {
  opacity: 1;
  background: rgba(128, 128, 128, 0.18);
}
.side-chat-history,
.side-chat-new {
  flex-shrink: 0;
}
.side-chat-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 26px;
  padding: 2px 12px;
  font-size: 12px;
  opacity: 0.75;
  border-bottom: 1px solid var(--ui-border, rgba(128, 128, 128, 0.14));
  flex-shrink: 0;
}
.side-chat-status-main {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.side-chat-fallback {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
  cursor: help;
}
.side-chat-messages {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.side-chat-empty {
  margin: auto;
  max-width: 300px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  opacity: 0.78;
}
.side-chat-empty-hint {
  font-size: 12px;
  opacity: 0.75;
}
.side-chat-turn {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.side-chat-q {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--ui-bg-elevated, rgba(128, 128, 128, 0.1));
}
.side-chat-q-text {
  margin: 2px 0 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 13px;
}
.side-chat-a {
  padding: 4px 2px;
}
.side-chat-a-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}
.side-chat-role {
  font-size: 11px;
  font-weight: 600;
  opacity: 0.72;
}
.side-chat-badge {
  font-size: 11px;
  opacity: 0.72;
}
.side-chat-badge.is-failed {
  color: var(--ui-error, #dc2626);
  opacity: 1;
}
.side-chat-a-body {
  font-size: 13px;
  line-height: 1.55;
}
.side-chat-reason,
.side-chat-waiting {
  margin: 2px 0 0;
  font-size: 12px;
  opacity: 0.72;
}
.side-chat-a-actions {
  margin-top: 4px;
  display: flex;
  gap: 6px;
}
.side-chat-composer {
  padding: 8px 12px 10px;
  border-top: 1px solid var(--ui-border, rgba(128, 128, 128, 0.2));
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.side-chat-input {
  width: 100%;
  resize: none;
  border: 1px solid var(--ui-border, rgba(128, 128, 128, 0.28));
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 13px;
  line-height: 1.45;
  background: transparent;
  color: inherit;
  outline: none;
}
.side-chat-input:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.side-chat-composer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.side-chat-readonly-hint {
  font-size: 11px;
  opacity: 0.65;
}
.side-chat-buttons {
  display: flex;
  align-items: center;
  gap: 6px;
}
</style>
