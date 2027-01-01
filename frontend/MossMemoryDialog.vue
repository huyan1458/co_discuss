<script setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import { render_markdown } from "./markdown.mjs";
import { t } from "./i18n.js";
import {
  MEMORY_LIMIT_FALLBACK,
  extract_memory_headings,
  format_memory_kb,
  memory_capacity_tone,
  utf8_bytes,
} from "./moss-room-settings.js";

defineOptions({ name: "MossMemoryDialog" });
const VIEW_PREF_KEY = "codiscuss.mossMemoryView";

const props = defineProps({
  windowKind: { type: String, default: "steward" },
  windowTitle: { type: String, default: "" },
  memory: { type: Object, default: null },
  loading: Boolean,
  editable: Boolean,
  clearFlow: Boolean,
  embedded: Boolean,
  inModal: Boolean,
  active: { type: Boolean, default: true },
  save: { type: Function, required: true },
  reload: { type: Function, required: true },
});

const emit = defineEmits(["return-clear", "close-modal"]);
const open = defineModel("open", { type: Boolean, default: false });
const inner_ref = ref(null);
const is_live = computed(() => props.embedded && props.active);

const draft = ref("");
const base_text = ref("");
const saving = ref(false);
const discarding = ref(false);
const compare_open = ref(false);
const external_update_text = ref(null);
const view_mode = ref("split");
const is_mobile = ref(false);
const editor_focused = ref(false);
const editor_ref = ref(null);
const preview_ref = ref(null);
const scope_bar_ref = ref(null);
let opener = null;
let return_after_discard = false;
let return_step_after_discard = 1;
let initialized = false;
let view_mode_chosen = false;
let resolved_default_view = false;

function read_is_mobile() {
  return typeof window !== "undefined" && window.matchMedia("(max-width: 640px)").matches;
}

function read_saved_view() {
  try {
    const saved = localStorage.getItem(VIEW_PREF_KEY);
    if (saved === "split" || saved === "preview" || saved === "edit") return saved;
  } catch { /* ignore storage errors */ }
  return "split";
}

function set_view_mode(mode) {
  if (is_mobile.value && mode === "split") mode = "preview";
  view_mode.value = mode;
  view_mode_chosen = true;
  resolved_default_view = true;
  if (!is_mobile.value) {
    try { localStorage.setItem(VIEW_PREF_KEY, mode); } catch { /* ignore */ }
  }
}

const limit_bytes = computed(() => Number(props.memory?.limit) || MEMORY_LIMIT_FALLBACK);
const current_bytes = computed(() => utf8_bytes(draft.value));
const tone = computed(() => memory_capacity_tone(current_bytes.value, limit_bytes.value));
const fill_percent = computed(() => Math.min(100, Math.round((current_bytes.value / limit_bytes.value) * 100)));
const over_bytes = computed(() => Math.max(0, current_bytes.value - limit_bytes.value));
const over_chars = computed(() => Math.max(1, Math.ceil(over_bytes.value / 3)));
const dirty = computed(() => draft.value !== base_text.value);
const has_content = computed(() => Boolean(draft.value.trim()));
const no_cache_loading = computed(() => !props.memory && props.loading);
const no_cache_error = computed(() => Boolean(props.memory?.error && !props.memory?.text?.trim() && !dirty.value && !base_text.value));
const bg_error = computed(() => Boolean(props.memory?.error && !no_cache_error.value));
const has_conflict = computed(() => external_update_text.value !== null);
const can_save = computed(() => props.editable && !saving.value && dirty.value && over_bytes.value === 0 && !no_cache_loading.value && !no_cache_error.value && !has_conflict.value);
const save_button_title = computed(() => has_conflict.value ? t("请先选择载入新版或保留草稿") : t("保存 (Ctrl/Cmd + S)"));

const scope_config = computed(() => {
  if (props.windowKind === "steward_group") {
    return {
      badge: t("仅房主可触发写入 · 本群共享读取"),
      badge_class: "is-group",
      bar_class: "is-group",
      text: t("群里只有你本人绑定的账号能让 MOSS 写入记忆；但 MOSS 回复任何群友时都会按需读取，请勿写入私人敏感信息。"),
      placeholder: t("# 本群公开备忘与答复口径\n\n仅写适合对全群公开的项目术语、常见问答口径与委托规矩（勿填私人信息）…"),
      empty_good: [
        t("本群公共术语、文档入口、常见问答标准口径"),
        t("群友提需求时的信息收集模板"),
      ],
      empty_avoid: [
        t("任何个人隐私、密钥、未公开排期或财务数字（群回复会读取！）"),
        t("其他群或主理人的内部事务"),
      ],
      snippets: [
        {
          label: t("+ 本群常见问答口径"),
          text: `\n${t("## 常见问答口径\n- 群友询问安装与更新方式时，统一引导查看公开文档，不贴内部运维地址。\n")}`,
        },
        {
          label: t("+ 群友提单规范"),
          text: `\n${t("## 委托任务前核对\n- 报界面问题请先附桌面或手机截图与复现步骤，信息齐全后再委托建房。\n")}`,
        },
      ],
      template: t("# 本群公共记忆\n\n## 常见答复口径\n- \n\n## 群内委托约定\n- \n"),
    };
  }
  if (props.windowKind === "steward_private") {
    return {
      badge: t("私信窗口私有"),
      badge_class: "is-private",
      bar_class: "is-private",
      text: t("各绑定渠道发来的私信汇入此处。对话各自独立，记忆与主理人共享；群窗口仍相互隔离。适合写需要长期保留的私信背景与偏好；即时语气长度偏好放「说话方式」。"),
      placeholder: t("# 私信长期背景与偏好\n\n写下希望私信窗口长期记住的背景与回复偏好…"),
      empty_good: [
        t("移动渠道上的精简回复字数与格式习惯"),
        t("常用称呼、隐私边界或需要长期记住的私信背景"),
      ],
      empty_avoid: [
        t("与本窗口无关的群聊内部事务（群窗口仍相互隔离）"),
        t("项目房间通用主持规则"),
      ],
      snippets: [
        {
          label: t("+ 渠道回复字数"),
          text: `\n${t("## 手机阅读习惯\n- 私信回复默认控制在手机一屏（120 字内），长内容改放房间链接。\n")}`,
        },
        {
          label: t("+ 私信偏好备忘"),
          text: `\n${t("## 偏好与边界\n- 重要结论先给一句话摘要，需要细节时再展开。\n")}`,
        },
      ],
      template: t("# 私信长期记忆\n\n## 偏好与口径\n- \n\n## 边界说明\n- \n"),
    };
  }
  return {
    badge: t("仅主理人私有"),
    badge_class: "is-steward",
    bar_class: "is-steward",
    text: t("仅 MOSS 主理人按需读取；改主工作目录时 MEMORY.md 自动随迁，清空对话与换软件均保留，不会下发给普通项目房间主持人。"),
    placeholder: t("# 长期背景与偏好\n\n写下希望 MOSS 主理人长期记住的工作习惯、汇报口径或项目约定…"),
    empty_good: [
      t("个人长期协作偏好、早晚汇报与打扰边界"),
      t("跨项目目录约定、常用部署机代号说明"),
    ],
    empty_avoid: [
      t("今日临时待办（建议放工作区 NOW.md）"),
      t("给普通项目房间主持人的派活经验（放左栏「经验」）"),
    ],
    snippets: [
      {
        label: t("+ 汇报与打扰口径"),
        text: `\n${t("## 汇报与打扰口径\n- 日常汇报先给结论与需拍板的选项，控制在 150 字以内。\n- 只有我明确说“派活 / 开房间 / 帮我改”才执行写入，问原因不算授权。\n")}`,
      },
      {
        label: t("+ 项目与目录约定"),
        text: `\n${t("## 常用项目约定\n- 产品主仓与官网仓库分开维护，对外发版或部署前必须先等我确认。\n")}`,
      },
      {
        label: t("+ 隐私边界"),
        text: `\n${t("## 隐私边界\n- 个人日程与财务相关背景仅留在主理人工作区，委派子房间时不带入。\n")}`,
      },
    ],
    template: t("# 主理人长期记忆\n\n## 协作与授权边界\n- \n\n## 项目与环境约定\n- \n\n## 隐私边界\n- \n"),
  };
});

const headings = computed(() => extract_memory_headings(draft.value));
const preview_html = computed(() => has_content.value ? render_markdown(draft.value, []) : "");
const size_summary = computed(() => t("{used} / {limit} KB", {
  used: format_memory_kb(current_bytes.value),
  limit: format_memory_kb(limit_bytes.value),
}));
const byte_detail = computed(() => t("（{bytes} 字节）", { bytes: current_bytes.value }));

function apply_default_view_mode() {
  if (is_mobile.value) {
    view_mode.value = has_content.value ? "preview" : "edit";
  } else {
    view_mode.value = has_content.value ? read_saved_view() : "edit";
  }
  if (has_content.value) resolved_default_view = true;
}

function sync_from_prop(initial = false) {
  const incoming = props.memory?.text || "";
  if (initial) {
    draft.value = incoming;
    base_text.value = incoming;
    external_update_text.value = null;
    return;
  }
  if (incoming === base_text.value) return;
  if (!dirty.value) {
    draft.value = incoming;
    base_text.value = incoming;
    external_update_text.value = null;
    if (is_live.value && !view_mode_chosen && !resolved_default_view && incoming.trim()) {
      apply_default_view_mode();
    }
  } else if (incoming !== draft.value && !props.memory?.error) {
    external_update_text.value = incoming;
  }
}

function init_workbench() {
  initialized = true;
  is_mobile.value = read_is_mobile();
  view_mode_chosen = false;
  resolved_default_view = false;
  if (!dirty.value) sync_from_prop(true);
  else sync_from_prop(false);
  compare_open.value = false;
  discarding.value = false;
  editor_focused.value = false;
  return_after_discard = false;
  apply_default_view_mode();
}

watch(open, (shown) => {
  if (props.embedded) return;
  if (shown) opener = document.activeElement;
});

if (props.embedded) {
  watch(() => props.active, (shown, prev) => {
    if (!shown) {
      compare_open.value = false;
      discarding.value = false;
      editor_focused.value = false;
      return;
    }
    if (!initialized || props.inModal) {
      init_workbench();
      if (!saving.value) void props.reload();
    } else if (prev === false) {
      is_mobile.value = read_is_mobile();
      sync_from_prop(false);
      if (!view_mode_chosen && !resolved_default_view && has_content.value) {
        apply_default_view_mode();
      }
      if (!saving.value) void props.reload();
    }
  }, { immediate: true });
}

watch(() => props.memory?.text, () => {
  if (saving.value) return;
  if (!is_live.value) {
    if (!dirty.value && !base_text.value && props.memory?.text) {
      sync_from_prop(true);
    }
    return;
  }
  sync_from_prop(false);
});

function insert_snippet(snippet_text) {
  if (!props.editable || saving.value) return;
  const el = editor_ref.value;
  if (el && typeof el.selectionStart === "number") {
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const before = draft.value.slice(0, start);
    const after = draft.value.slice(end);
    const prefix = before && !before.endsWith("\n") ? "\n" : "";
    draft.value = `${before}${prefix}${snippet_text}${after}`;
    nextTick(() => {
      const caret = (before + prefix + snippet_text).length;
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  } else {
    draft.value = draft.value ? `${draft.value.replace(/\s*$/, "")}\n${snippet_text}` : snippet_text.trimStart();
    if (view_mode.value === "preview") set_view_mode("edit");
  }
}

function apply_template() {
  if (!props.editable || saving.value) return;
  draft.value = scope_config.value.template;
  if (view_mode.value === "preview") set_view_mode(is_mobile.value ? "edit" : "split");
  nextTick(() => editor_ref.value?.focus());
}

function jump_to_heading(heading) {
  const root = preview_ref.value;
  if (!root) return;
  const nodes = root.querySelectorAll("h1, h2, h3");
  const target = nodes[heading.index] || [...nodes].find((node) => node.textContent.trim() === heading.text);
  target?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function apply_external_update() {
  if (external_update_text.value === null) return;
  draft.value = external_update_text.value;
  base_text.value = external_update_text.value;
  external_update_text.value = null;
}

function dismiss_external_update() {
  if (external_update_text.value === null) return;
  base_text.value = props.memory?.text ?? base_text.value;
  external_update_text.value = null;
}

function request_close(back_to_clear = false, step = 1) {
  if (!props.embedded) {
    inner_ref.value?.request_close(back_to_clear, step);
    return;
  }
  if (saving.value || discarding.value) return;
  if (!props.inModal) {
    if (dirty.value) discarding.value = true;
    return;
  }
  const should_return = back_to_clear || props.clearFlow;
  if (dirty.value) {
    return_after_discard = should_return;
    return_step_after_discard = step;
    discarding.value = true;
    return;
  }
  emit("close-modal");
  if (should_return) emit("return-clear", { step });
}

function confirm_discard() {
  if (!props.inModal) {
    discarding.value = false;
    draft.value = base_text.value;
    external_update_text.value = null;
    return;
  }
  const go_clear = return_after_discard;
  const step = return_step_after_discard;
  discarding.value = false;
  return_after_discard = false;
  return_step_after_discard = 1;
  emit("close-modal");
  if (go_clear) emit("return-clear", { step });
}

function continue_to_clear() {
  if (saving.value || discarding.value || dirty.value || !props.clearFlow) return;
  emit("close-modal");
  emit("return-clear", { step: 2 });
}

async function handle_save() {
  if (!can_save.value) return;
  saving.value = true;
  try {
    const ok = await props.save(draft.value, base_text.value);
    if (!ok) {
      sync_from_prop(false);
      return;
    }
    base_text.value = draft.value;
    external_update_text.value = null;
    if (props.inModal) {
      emit("close-modal");
      if (props.clearFlow) emit("return-clear", { step: 2 });
    }
  } finally {
    saving.value = false;
  }
}

defineExpose({ request_close });

function handle_keydown(event) {
  if (!is_live.value) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    if (can_save.value) void handle_save();
    return;
  }
  if (event.key === "Escape") {
    if (discarding.value) return;
    if (compare_open.value) {
      event.preventDefault();
      event.stopPropagation();
      compare_open.value = false;
      return;
    }
    if (!props.inModal) return;
    event.preventDefault();
    event.stopPropagation();
    request_close(props.clearFlow, 1);
  }
}

function handle_pointer_down(event) {
  if (!compare_open.value) return;
  if (scope_bar_ref.value?.contains(event.target)) return;
  compare_open.value = false;
}

function handle_resize() {
  const next_mobile = read_is_mobile();
  if (next_mobile === is_mobile.value) return;
  is_mobile.value = next_mobile;
  if (is_mobile.value && view_mode.value === "split") view_mode.value = has_content.value ? "preview" : "edit";
}

function handle_focus_refresh() {
  if (!is_live.value || saving.value || props.loading) return;
  void props.reload();
}

function handle_visibility_refresh() {
  if (document.visibilityState === "visible") handle_focus_refresh();
}

watch(is_live, (shown) => {
  if (shown) {
    document.addEventListener("keydown", handle_keydown, true);
    document.addEventListener("pointerdown", handle_pointer_down, true);
    window.addEventListener("resize", handle_resize);
    window.addEventListener("focus", handle_focus_refresh);
    document.addEventListener("visibilitychange", handle_visibility_refresh);
  } else {
    document.removeEventListener("keydown", handle_keydown, true);
    document.removeEventListener("pointerdown", handle_pointer_down, true);
    window.removeEventListener("resize", handle_resize);
    window.removeEventListener("focus", handle_focus_refresh);
    document.removeEventListener("visibilitychange", handle_visibility_refresh);
  }
}, { immediate: true });

onBeforeUnmount(() => {
  document.removeEventListener("keydown", handle_keydown, true);
  document.removeEventListener("pointerdown", handle_pointer_down, true);
  window.removeEventListener("resize", handle_resize);
  window.removeEventListener("focus", handle_focus_refresh);
  document.removeEventListener("visibilitychange", handle_visibility_refresh);
});

function focus_dialog(event) {
  event.preventDefault();
  event.target?.focus({ preventScroll: true });
}

function restore_focus(event) {
  if (!opener?.isConnected) return;
  event.preventDefault();
  opener.focus({ preventScroll: true });
}
</script>

<template>
  <section v-if="embedded" class="moss-memory-surface" :class="{ 'is-in-modal': inModal }" :role="inModal ? undefined : 'tabpanel'" :aria-label="inModal ? undefined : t('记忆')">
    <header class="moss-memory-modal-header">
      <div class="mem-head">
        <div class="mem-head-left">
          <span class="mem-window-pill">{{ windowTitle }}</span>
          <strong class="mem-title">{{ t("记忆") }}</strong>
          <code class="mem-file-pill">MEMORY.md</code>
          <span v-if="clearFlow" class="mem-flow-pill">{{ t("清空前核对") }}</span>
        </div>
        <div class="mem-head-right">
          <div class="mem-mode-switch" role="tablist" :aria-label="t('视图模式')">
            <button v-if="!is_mobile" type="button" role="tab" :aria-selected="view_mode === 'split'" @click="set_view_mode('split')">{{ t("双栏") }}</button>
            <button type="button" role="tab" :aria-selected="view_mode === 'preview'" @click="set_view_mode('preview')">{{ t("预览") }}</button>
            <button type="button" role="tab" :aria-selected="view_mode === 'edit'" @click="set_view_mode('edit')">{{ t("编辑") }}</button>
          </div>
          <UButton v-if="inModal" icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :aria-label="t('关闭')" :title="t('关闭 (Esc)')" :disabled="saving" @click="request_close(clearFlow, 1)" />
        </div>
      </div>
    </header>

    <div class="moss-memory-modal-body">
      <div class="mem-workbench">
        <div ref="scope_bar_ref" class="mem-scope-bar" :class="[scope_config.bar_class, { 'is-compact': editor_focused }]">
          <div class="mem-scope-main">
            <span class="mem-scope-badge" :class="scope_config.badge_class">{{ scope_config.badge }}</span>
            <span class="mem-scope-text">{{ scope_config.text }}</span>
          </div>
          <button type="button" class="mem-diff-btn" :aria-expanded="compare_open" @click="compare_open = !compare_open">
            <UIcon name="i-lucide-info" class="mem-diff-icon" />
            <span>{{ t("与「经验」记忆的区别") }}</span>
          </button>

          <div v-if="compare_open" class="mem-compare-popover" role="region" :aria-label="t('两份同名 MEMORY.md 不会串用')">
            <div class="mem-compare-head">
              <strong>{{ t("两份同名 MEMORY.md 不会串用") }}</strong>
              <UButton icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :aria-label="t('收起说明')" @click="compare_open = false" />
            </div>
            <div class="mem-compare-grid">
              <div class="mem-compare-col is-here">
                <strong>{{ t("当前：MOSS 窗口记忆") }}</strong>
                <ul>
                  <li><b>{{ t("谁能读") }}</b>{{ t("：仅当前这一个 MOSS 窗口按需读") }}</li>
                  <li><b>{{ t("格式") }}</b>{{ t("：自由 Markdown，无到期日，20 KB") }}</li>
                  <li><b>{{ t("生效") }}</b>{{ t("：点保存立即生效；清空对话保留") }}</li>
                  <li><b>{{ t("写什么") }}</b>{{ t("：本窗口长期背景、口径与偏好") }}</li>
                </ul>
              </div>
              <div class="mem-compare-col">
                <strong>{{ t("左栏：经验 → 记忆") }}</strong>
                <ul>
                  <li><b>{{ t("谁能读") }}</b>{{ t("：全站普通项目房间主持人每次自动收到") }}</li>
                  <li><b>{{ t("格式") }}</b>{{ t("：一行一条卡片，强制带 14 天到期日") }}</li>
                  <li><b>{{ t("生效") }}</b>{{ t("：按分支版本管理，到期自动停发") }}</li>
                  <li><b>{{ t("禁写") }}</b>{{ t("：勿填私人待办、生活财务或单窗口私事") }}</li>
                </ul>
              </div>
            </div>
          </div>
        </div>

        <div class="mem-subbar">
          <template v-if="view_mode === 'preview'">
            <span class="mem-subbar-label">{{ t("章节") }}</span>
            <div v-if="headings.length" class="mem-subbar-items">
              <button v-for="heading in headings" :key="`${heading.index}-${heading.text}`" type="button" class="mem-chip" @click="jump_to_heading(heading)">
                {{ heading.text }}
              </button>
            </div>
            <span v-else class="mem-subbar-hint">{{ t("暂无章节标题（使用 ## 创建章节）") }}</span>
          </template>
          <template v-else>
            <span class="mem-subbar-label">{{ t("快捷插入") }}</span>
            <div class="mem-subbar-items">
              <button v-for="snippet in scope_config.snippets" :key="snippet.label" type="button" class="mem-chip is-insert"
                :disabled="!editable || saving" @click="insert_snippet(snippet.text)">
                {{ snippet.label }}
              </button>
            </div>
          </template>
        </div>

        <div v-if="external_update_text !== null" class="mem-ext-banner" role="status">
          <span class="mem-ext-msg">{{ t("MOSS 刚在对话中更新了此文档") }}</span>
          <div class="mem-ext-btns">
            <button type="button" class="mem-ext-action" @click="apply_external_update">{{ t("载入新版") }}</button>
            <button type="button" class="mem-ext-dismiss" @click="dismiss_external_update">{{ t("保留草稿") }}</button>
          </div>
        </div>

        <div class="mem-body" :class="[`is-${view_mode}`]">

          <div v-if="no_cache_loading" class="mem-state-box">
            <div class="mem-skeleton-stack" aria-hidden="true">
              <div class="mem-skel w-2/5" />
              <div class="mem-skel w-full" />
              <div class="mem-skel w-5/6" />
              <div class="mem-skel w-3/4" />
            </div>
          </div>

          <div v-else-if="no_cache_error" class="mem-state-box is-center">
            <UIcon name="i-lucide-triangle-alert" class="mem-error-icon" />
            <p class="mem-error-text">{{ t("读不到记忆：{error}", { error: memory?.error }) }}</p>
            <UButton icon="i-lucide-refresh-cw" size="sm" :label="t('重试读取')" :loading="loading" @click="reload()" />
          </div>

          <template v-else>
            <div v-if="view_mode !== 'preview'" class="mem-pane mem-pane-edit">
              <textarea ref="editor_ref" v-model="draft" class="mem-textarea" spellcheck="false"
                :aria-label="t('文档 Markdown 内容')" :placeholder="scope_config.placeholder"
                :disabled="!editable || saving" @focus="editor_focused = true" @blur="editor_focused = false" />
            </div>
            <div v-if="view_mode !== 'edit'" ref="preview_ref" class="mem-pane mem-pane-preview">
              <div v-if="has_content" class="mem-markdown" v-html="preview_html" />
              <div v-else class="mem-empty-guide">
                <strong>{{ t("还没有记忆文档") }}</strong>
                <p>{{ t("MOSS 会按需读取这份私有 Markdown；清空对话或更换软件都会保留。") }}</p>
                <div class="mem-empty-cols">
                  <div class="mem-empty-col is-good">
                    <span>{{ t("适合写在这里") }}</span>
                    <ul><li v-for="item in scope_config.empty_good" :key="item">{{ item }}</li></ul>
                  </div>
                  <div class="mem-empty-col is-avoid">
                    <span>{{ t("不要写在这里") }}</span>
                    <ul><li v-for="item in scope_config.empty_avoid" :key="item">{{ item }}</li></ul>
                  </div>
                </div>
                <UButton v-if="editable" size="xs" color="neutral" variant="outline" icon="i-lucide-file-plus-2"
                  :label="t('插入推荐结构')" @click="apply_template" />
              </div>
            </div>
          </template>
        </div>
      </div>
    </div>

    <footer class="moss-memory-modal-footer">
      <div class="mem-foot">
        <div class="mem-meter" :class="`is-${tone}`">
          <span class="mem-meter-bar" aria-hidden="true"><i :style="{ width: `${fill_percent}%` }" /></span>
          <span class="mem-meter-text">
            <b>{{ size_summary }}</b>
            <small class="mem-meter-bytes">{{ byte_detail }}</small>
          </span>
          <span v-if="has_conflict" class="mem-meter-warn">{{ t("请先选择载入新版或保留草稿") }}</span>
          <span v-else-if="tone === 'error'" class="mem-meter-warn is-error">{{ t("超出 {bytes} 字节（约 {chars} 字），删减后才能保存", { bytes: over_bytes, chars: over_chars }) }}</span>
          <span v-else-if="tone === 'warning'" class="mem-meter-warn">{{ t("接近上限，建议精简旧条目") }}</span>
          <button v-else-if="bg_error" type="button" class="mem-retry-link" @click="reload()">{{ t("后台刷新失败，重试") }}</button>
        </div>

        <div class="mem-actions">
          <template v-if="clearFlow">
            <UButton color="neutral" variant="ghost" size="sm" :disabled="saving"
              :label="t('取消')" @click="request_close(true, 1)" />
            <UButton v-if="view_mode === 'preview' && !dirty && editable" color="neutral" variant="outline" size="sm"
              :label="t('编辑')" @click="set_view_mode(is_mobile ? 'edit' : 'split')" />
            <UButton v-if="!dirty" size="sm" class="channel-primary-button" :disabled="saving || no_cache_loading"
              :label="t('已核对，继续清空')" @click="continue_to_clear" />
            <UButton v-else size="sm" class="channel-primary-button" :loading="saving" :disabled="!can_save"
              :title="save_button_title" :label="t('保存并继续清空')" @click="handle_save" />
          </template>
          <template v-else-if="!inModal">
            <UButton v-if="dirty" color="neutral" variant="ghost" size="sm" :disabled="saving"
              :label="t('取消')" @click="request_close(false)" />
            <UButton v-if="view_mode === 'preview' && !dirty && editable" size="sm" class="channel-primary-button" :label="t('编辑')" @click="set_view_mode(is_mobile ? 'edit' : 'split')" />
            <UButton v-else size="sm" class="channel-primary-button" :loading="saving" :disabled="!can_save"
              :title="save_button_title" :label="t('保存')" @click="handle_save" />
          </template>
          <template v-else-if="view_mode === 'preview' && !dirty">
            <UButton v-if="editable" size="sm" class="channel-primary-button" :label="t('编辑')" @click="set_view_mode(is_mobile ? 'edit' : 'split')" />
          </template>
          <template v-else>
            <UButton color="neutral" variant="ghost" size="sm" :disabled="saving"
              :label="t('取消')" @click="request_close(false)" />
            <UButton size="sm" class="channel-primary-button" :loading="saving" :disabled="!can_save"
              :title="save_button_title" :label="t('保存')" @click="handle_save" />
          </template>
        </div>
      </div>
    </footer>

    <ConfirmDialog v-model:open="discarding" :title="t('放弃未保存的修改？')"
      :description="t('当前编辑框里有尚未保存的改动，关闭后这些改动将丢失。')"
      :confirm-label="t('放弃修改')" :cancel-label="t('继续编辑')" danger @confirm="confirm_discard" />
  </section>

  <UModal v-else :open="open" :title="t('记忆')" :close="false"
    :content="{ onInteractOutside: (event) => event.preventDefault(), onEscapeKeyDown: (event) => event.preventDefault(), onOpenAutoFocus: focus_dialog, onCloseAutoFocus: restore_focus }"
    :ui="{ content: 'studio-modal moss-memory-modal', header: 'hidden', body: 'moss-memory-modal-shell', footer: 'hidden' }"
    @update:open="!$event && request_close(clearFlow, 1)">
    <template #body>
      <MossMemoryDialog ref="inner_ref" embedded in-modal :active="open"
        :window-kind="windowKind" :window-title="windowTitle"
        :memory="memory" :loading="loading" :editable="editable"
        :clear-flow="clearFlow" :save="save" :reload="reload"
        @close-modal="open = false" @return-clear="$emit('return-clear', $event)" />
    </template>
  </UModal>
</template>

<style>
html .moss-memory-modal, html[data-theme^="channel"] .studio-modal.moss-memory-modal {
  display: flex; flex-direction: column; width: min(840px, calc(100vw - 32px)); max-width: 840px;
  height: min(640px, calc(100dvh - 32px)); max-height: min(640px, calc(100dvh - 32px));
  padding: 0; overflow: hidden; background: var(--ui-bg-elevated);
  border: 1px solid var(--ui-border); border-radius: 12px; box-shadow: 0 24px 68px #0007;
}
.moss-memory-modal .moss-memory-modal-shell { flex: 1; min-height: 0; padding: 0; display: flex; flex-direction: column; overflow: hidden; }
.moss-memory-surface { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; height: 100%; background: var(--ui-bg-elevated); overflow: hidden; }
.moss-memory-modal-header { padding: 10px 14px; border-bottom: 1px solid var(--ui-border-muted); flex-shrink: 0; min-height: 0; }
.moss-memory-modal-body { flex: 1; min-height: 0; padding: 0; overflow: hidden; display: flex; flex-direction: column; }
.moss-memory-modal-footer { padding: 0 14px; height: 52px; flex-shrink: 0; border-top: 1px solid var(--ui-border-muted); display: flex; align-items: center; }

.mem-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; min-width: 0; }
.mem-head-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
.mem-window-pill { flex-shrink: 0; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 7px; border-radius: 5px; background: var(--ui-bg-accented); color: var(--ui-text-toned); font-size: 11px; font-weight: 600; }
.mem-title { flex-shrink: 0; font-size: 14px; font-weight: 600; color: var(--ui-text-highlighted); }
.mem-file-pill { flex-shrink: 0; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--ui-border-muted); color: var(--ui-text-muted); font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.mem-flow-pill { flex-shrink: 0; padding: 1px 7px; border-radius: 4px; background: color-mix(in srgb, var(--ui-warning, #e0a33a) 16%, transparent); color: light-dark(#9a6700, #f3c46b); font-size: 11px; font-weight: 600; }
.mem-head-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

.mem-mode-switch { display: inline-flex; align-items: center; padding: 2px; border-radius: 7px; border: 1px solid var(--ui-border-muted); background: color-mix(in srgb, var(--ui-bg) 60%, transparent); }
.mem-mode-switch button { height: 24px; padding: 0 9px; border-radius: 5px; font-size: 12px; color: var(--ui-text-muted); cursor: pointer; white-space: nowrap; }
.mem-mode-switch button[aria-selected="true"] { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); box-shadow: 0 1px 2px #0003; font-weight: 600; }

.mem-workbench { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; }
.mem-scope-bar { position: relative; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 14px; border-bottom: 1px solid var(--ui-border-muted); background: color-mix(in srgb, var(--ui-bg) 45%, transparent); flex-shrink: 0; }
.mem-scope-bar.is-group { background: color-mix(in srgb, var(--ui-warning, #e0a33a) 10%, transparent); border-bottom-color: color-mix(in srgb, var(--ui-warning, #e0a33a) 28%, var(--ui-border-muted)); }
.mem-scope-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.mem-scope-badge { flex-shrink: 0; padding: 2px 7px; border-radius: 4px; font-size: 11px; font-weight: 600; white-space: nowrap; }
.mem-scope-badge.is-steward { background: color-mix(in srgb, #6366f1 16%, transparent); color: light-dark(#4338ca, #a5b4fc); }
.mem-scope-badge.is-private { background: color-mix(in srgb, #06b6d4 16%, transparent); color: light-dark(#0e7490, #67e8f9); }
.mem-scope-badge.is-group { background: color-mix(in srgb, var(--ui-warning, #e0a33a) 20%, transparent); color: light-dark(#9a6700, #f3c46b); }
html[data-theme="channel"] .mem-scope-badge.is-group,
html[data-theme="channel"] .mem-flow-pill,
html[data-theme="channel"] .mem-empty-col.is-avoid span,
html[data-theme="channel"] .mem-meter.is-warning .mem-meter-text b,
html[data-theme="channel"] .mem-meter-warn:not(.is-error) { color: #f3c46b; }
html[data-theme="channel"] .mem-scope-bar.is-group .mem-scope-text { color: color-mix(in srgb, #f3c46b 82%, var(--ui-text)); }
.mem-scope-text { min-width: 0; font-size: 12px; line-height: 1.45; color: var(--ui-text-muted); }

.mem-diff-btn { flex-shrink: 0; display: inline-flex; align-items: center; gap: 4px; padding: 3px 7px; border-radius: 5px; font-size: 11px; color: var(--ui-text-toned); cursor: pointer; white-space: nowrap; }
.mem-diff-btn:hover { background: var(--ui-bg-accented); color: var(--ui-text-highlighted); }
.mem-diff-icon { width: 13px; height: 13px; flex-shrink: 0; }

.mem-compare-popover { position: absolute; top: calc(100% + 4px); right: 12px; z-index: 30; width: min(540px, calc(100% - 24px)); max-height: min(65dvh, 420px); overflow-y: auto; overscroll-behavior: contain; padding: 12px; border-radius: 10px; border: 1px solid var(--ui-border); background: var(--ui-bg-elevated); box-shadow: 0 12px 32px #0006; }
.mem-compare-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; font-size: 13px; color: var(--ui-text-highlighted); }
.mem-compare-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.mem-compare-col { padding: 9px 10px; border-radius: 8px; border: 1px solid var(--ui-border-muted); background: color-mix(in srgb, var(--ui-bg) 50%, transparent); font-size: 12px; }
.mem-compare-col.is-here { border-color: color-mix(in srgb, var(--channel-accent, var(--ui-primary)) 45%, var(--ui-border)); }
.mem-compare-col strong { display: block; margin-bottom: 6px; color: var(--ui-text-highlighted); font-size: 12px; }
.mem-compare-col ul { margin: 0; padding-inline-start: 14px; display: grid; gap: 3px; color: var(--ui-text-muted); line-height: 1.45; }

.mem-subbar { display: flex; align-items: center; gap: 8px; height: 38px; padding: 0 14px; border-bottom: 1px solid var(--ui-border-muted); flex-shrink: 0; min-width: 0; overflow: hidden; }
.mem-subbar-label { flex-shrink: 0; font-size: 11px; color: var(--ui-text-dimmed); white-space: nowrap; }
.mem-subbar-items { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; padding-inline-end: 16px; overflow-x: auto; scrollbar-width: none; mask-image: linear-gradient(to right, #000 calc(100% - 20px), transparent); -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 20px), transparent); }
.mem-subbar-items::-webkit-scrollbar { display: none; }
.mem-chip { flex-shrink: 0; height: 24px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--ui-border-muted); background: color-mix(in srgb, var(--ui-bg) 45%, transparent); color: var(--ui-text-toned); font-size: 11px; cursor: pointer; white-space: nowrap; }
.mem-chip:hover:not(:disabled) { border-color: var(--ui-border); background: var(--ui-bg-accented); color: var(--ui-text-highlighted); }
.mem-chip:disabled { opacity: 0.45; cursor: default; }
.mem-subbar-hint, .mem-subbar-note { margin-inline-start: auto; flex-shrink: 0; font-size: 11px; color: var(--ui-text-dimmed); white-space: nowrap; }
.mem-subbar-note { color: light-dark(#0e7490, #67e8f9); }

.mem-body { position: relative; flex: 1; min-height: 0; min-width: 0; display: grid; overflow: hidden; }
.mem-body.is-split { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.mem-body.is-edit, .mem-body.is-preview { grid-template-columns: minmax(0, 1fr); }
.mem-pane { min-width: 0; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.mem-pane-edit { display: flex; flex-direction: column; }
.mem-body.is-split .mem-pane-edit { border-inline-end: 1px solid var(--ui-border-muted); }
.mem-textarea { flex: 1; width: 100%; height: 100%; min-height: 0; padding: 14px; border: 0; outline: none; resize: none; background: transparent; color: var(--ui-text); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; line-height: 1.65; }
.mem-textarea::placeholder { color: var(--ui-text-dimmed); }
.mem-pane-preview { padding: 14px 16px; }
.mem-markdown { font-size: 13px; line-height: 1.65; color: var(--ui-text); overflow-wrap: anywhere; }
.mem-markdown h1, .mem-markdown h2, .mem-markdown h3 { margin: 14px 0 6px; color: var(--ui-text-highlighted); font-weight: 600; line-height: 1.4; }
.mem-markdown h1:first-child, .mem-markdown h2:first-child, .mem-markdown h3:first-child { margin-top: 0; }
.mem-markdown h1 { font-size: 16px; border-bottom: 1px solid var(--ui-border-muted); padding-bottom: 4px; }
.mem-markdown h2 { font-size: 14px; }
.mem-markdown h3 { font-size: 13px; }
.mem-markdown ul, .mem-markdown ol { padding-inline-start: 1.4em; margin: 6px 0; }
.mem-markdown ul { list-style: disc; }
.mem-markdown ol { list-style: decimal; }
.mem-markdown blockquote { margin: 8px 0; padding: 4px 10px; border-inline-start: 3px solid var(--channel-accent, var(--ui-primary)); color: var(--ui-text-muted); background: color-mix(in srgb, var(--ui-bg) 45%, transparent); }
.mem-markdown code { font-size: 12px; padding: 1px 4px; border-radius: 4px; background: var(--ui-bg-accented); }
.mem-markdown p { margin: 6px 0; }

.mem-ext-banner { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 34px; padding: 5px 14px; border-bottom: 1px solid color-mix(in srgb, var(--ui-warning, #e0a33a) 38%, var(--ui-border-muted)); background: color-mix(in srgb, var(--ui-warning, #e0a33a) 11%, transparent); font-size: 12px; color: var(--ui-text-highlighted); flex-shrink: 0; }
.mem-ext-msg { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mem-ext-btns { display: inline-flex; align-items: center; gap: 10px; flex-shrink: 0; }
.mem-ext-action { color: var(--channel-accent, var(--ui-primary)); font-weight: 600; cursor: pointer; white-space: nowrap; }
.mem-ext-dismiss { color: var(--ui-text-muted); cursor: pointer; white-space: nowrap; }

.mem-state-box { grid-column: 1 / -1; padding: 24px; display: flex; flex-direction: column; gap: 12px; }
.mem-state-box.is-center { align-items: center; justify-content: center; text-align: center; }
.mem-skeleton-stack { display: grid; gap: 10px; max-width: 480px; }
.mem-skel { height: 14px; border-radius: 4px; background: var(--ui-bg-accented); opacity: 0.7; }
.mem-error-icon { width: 22px; height: 22px; color: var(--ui-error); }
.mem-error-text { margin: 0; font-size: 13px; color: var(--ui-text-muted); }

.mem-empty-guide { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; padding: 14px; border: 1px dashed var(--ui-border); border-radius: 8px; background: color-mix(in srgb, var(--ui-bg) 35%, transparent); }
.mem-empty-guide strong { font-size: 13px; color: var(--ui-text-highlighted); }
.mem-empty-guide p { margin: 0; font-size: 12px; color: var(--ui-text-muted); }
.mem-empty-cols { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; width: 100%; }
.mem-empty-col { padding: 8px 10px; border-radius: 6px; font-size: 12px; border: 1px solid var(--ui-border-muted); }
.mem-empty-col span { display: block; font-weight: 600; margin-bottom: 4px; }
.mem-empty-col.is-good span { color: var(--ui-success, #3fb27f); }
.mem-empty-col.is-avoid span { color: light-dark(#9a6700, #f3c46b); }
.mem-empty-col ul { margin: 0; padding-inline-start: 14px; color: var(--ui-text-muted); line-height: 1.5; }

.mem-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; min-width: 0; }
.mem-meter { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; font-size: 12px; color: var(--ui-text-muted); }
.mem-meter-bar { flex-shrink: 0; width: 64px; height: 5px; border-radius: 99px; background: var(--ui-bg-accented); overflow: hidden; }
.mem-meter-bar > i { display: block; height: 100%; border-radius: 99px; background: var(--ui-text-muted); transition: width 0.15s; }
.mem-meter.is-warning .mem-meter-bar > i { background: var(--ui-warning, #e0a33a); }
.mem-meter.is-warning .mem-meter-text b, .mem-meter-warn { color: light-dark(#9a6700, #f3c46b); }
.mem-meter.is-error .mem-meter-bar > i { background: var(--ui-error, #f05252); }
.mem-meter.is-error .mem-meter-text b, .mem-meter-warn.is-error { color: var(--ui-error, #f05252); }
.mem-meter-text { white-space: nowrap; font-variant-numeric: tabular-nums; }
.mem-meter-bytes { color: var(--ui-text-dimmed); font-size: 11px; margin-inline-start: 2px; }
.mem-meter-warn { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
.mem-retry-link { color: var(--ui-error, #f05252); font-size: 11px; cursor: pointer; white-space: nowrap; }
.mem-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

@media (max-width: 640px) {
  html .moss-memory-modal, html[data-theme^="channel"] .studio-modal.moss-memory-modal {
    inset: 0; width: 100%; max-width: none; height: var(--keyboard-viewport-height, 100dvh);
    max-height: var(--keyboard-viewport-height, 100dvh); translate: none; border: 0; border-radius: 0; box-shadow: none;
  }
  .mem-window-pill { max-width: 110px; }
  .mem-file-pill { display: none; }
  .mem-scope-bar { flex-wrap: wrap; gap: 6px; padding: 7px 12px; }
  .mem-scope-bar.is-compact .mem-scope-text { display: none; }
  .mem-scope-main { flex-basis: 100%; flex-wrap: wrap; gap: 4px 8px; }
  .mem-mode-switch button { height: 32px; padding: 0 11px; }
  .mem-compare-popover { max-height: min(62dvh, 380px); }
  .mem-compare-grid, .mem-empty-cols { grid-template-columns: minmax(0, 1fr); }
  .mem-subbar { height: 44px; padding: 0 12px; }
  .mem-chip { height: 32px; padding: 0 10px; font-size: 12px; }
  .mem-subbar-note, .mem-meter-bytes { display: none; }
  .mem-meter-bar { width: 44px; }
  .moss-memory-modal-footer { padding-bottom: env(safe-area-inset-bottom); height: auto; min-height: 52px; padding-block: 8px; }
}
</style>
