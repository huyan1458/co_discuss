<script>
// The update job whose result was already announced, so reopening Settings does not announce it again.
let announced_job = "";
</script>

<script setup>
/**
 * Settings → AI 软件 & Admin Panel → 管理员 → AI 软件:
 * Single readiness funnel on the left (plus lightweight update pill and "只看需处理" filter),
 * and a fixed 4-step checklist on the right (安装 → 接入 → 登录 → 版本与更新).
 */
import { computed, inject, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { cache_scope, create_latest_guard, preload_software_cache, read_software_snapshot, write_software_snapshot } from "./latest-guard.js";
import ConfirmDialog from "./ConfirmDialog.vue";
import { t } from "./i18n.js";

const props = defineProps({
  /** Provided only inside the authenticated Admin Panel (`OwnerDetail.vue`) so Settings / paired devices stay read-only for sign-ins. */
  loginActions: { type: Object, default: null },
});

const { view, bridge } = inject("discussion");
const paths = ref({});
const connecting = ref(new Set());
const only_attention = ref(false);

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
    } else if (action === "disconnect") {
      delete paths.value[id];
      await bridge.check_launch_connection?.();
      bridge.notify("info", t("已清理 {label} 的接入路径配置", { label: item.label }));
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
const refreshing = ref(false);
const POLL_MS = 3000;
let poll_timer = 0;
let seen_running = restored?.job?.status === "running";
const confirm = ref({ open: false, ids: [], all: false });
const starting = ref(false);
const overrides = ref({});
const toggling = ref(new Set());

const updating = computed(() => new Set(snapshot.value?.job?.status === "running" ? snapshot.value.job.ids : []));
const items = computed(() => snapshot.value?.items || []);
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
const tier_name = (item) => TIERS[item?.tier]?.name() || "";
const tier_summary = (item) => TIERS[item?.tier]?.summary() || "";

const LOGIN_METHOD_LABELS = {
  setup_token: () => "Setup Token",
  subscription: () => t("Claude 账号"),
  api_key: () => t("API 密钥"),
  api_key_helper: () => t("密钥脚本"),
  third_party: () => t("第三方 API"),
  chatgpt: () => t("ChatGPT 账号"),
  access_token: () => t("访问令牌"),
  google: () => t("Google 账号"),
};
function login_method_text(method) {
  return (LOGIN_METHOD_LABELS[method] ? LOGIN_METHOD_LABELS[method]() : method) || "";
}

function source_text(item) {
  if (!item) return "";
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

function disable_blocker(item) {
  return item.installed ? "" : t("尚未安装，无法停用");
}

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

/**
 * Single readiness / bottleneck status for each row.
 * "只看需处理" (`attention: true`) includes only configured/connected software that has a concrete blocker:
 * `path_missing`, `verify_failed`, or `signed_out` (plus `restricted` when already connected).
 * Uninstalled software and optional updates are never counted as faults.
 */
function primary_state(item) {
  if (!item) return { key: "not_installed", text: t("未安装"), tone: "muted", attention: false };
  if (updating.value.has(item.id)) return { key: "updating", text: t("更新中…"), tone: "accent", attention: false };
  if (item_disabled(item)) return { key: "disabled", text: t("已停用"), tone: "muted", attention: false };
  if (item.path_missing) return { key: "path_missing", text: t("路径失效"), tone: "error", attention: true };
  if (item.status === "error") {
    return { key: "verify_failed", text: t("验证失败"), tone: "error", attention: Boolean(item.configured_executable || item.connected || item.kind === "app") };
  }
  if (!item.installed || item.status === "not_installed") {
    return { key: "not_installed", text: t("未安装"), tone: "muted", attention: false };
  }
  if (item.connectable && !item.connected) {
    return { key: "not_connected", text: t("未接入"), tone: "warn", attention: false };
  }
  if (item.login_state === "signed_out") {
    return { key: "signed_out", text: t("未登录"), tone: "warn", attention: true };
  }
  if (restricted_reason(item)) {
    return { key: "restricted", text: t("权限受限"), tone: "warn", attention: Boolean(item.connected) };
  }
  return { key: "ready", text: t("已就绪"), tone: "ok", attention: false };
}

function needs_attention(item) {
  return primary_state(item).attention;
}

const attention_count = computed(() => items.value.filter((item) => needs_attention(item)).length);
const ready_count = computed(() => items.value.filter((item) => primary_state(item).key === "ready").length);
const visible_items = computed(() => only_attention.value ? items.value.filter((item) => needs_attention(item)) : items.value);

const selected = computed(() => {
  const list = visible_items.value;
  return list.find((item) => item.id === selected_id.value) || list[0] || null;
});
const expanded = ref(false);
const selected_index = computed(() => Math.max(0, visible_items.value.indexOf(selected.value)));

function choose(item) {
  expanded.value = selected.value?.id === item.id ? !expanded.value : true;
  selected_id.value = item.id;
}

function toggle_attention_filter() {
  if (!only_attention.value && !attention_count.value) return;
  only_attention.value = !only_attention.value;
  if (visible_items.value.length && !visible_items.value.some((item) => item.id === selected_id.value)) {
    selected_id.value = visible_items.value[0].id;
  }
}

/** Lightweight update pill next to software name; never overrides primary readiness state. */
function row_update_pill(item) {
  if (!item || !item.installed || updating.value.has(item.id)) return null;
  if (item.waiting) return { text: t("待更新"), title: t("等待房间空闲后自动更新"), actionable: true };
  if (!item.has_update || !item.latest_version) return null;
  const blocker = update_blocker(item);
  return {
    text: `↑ ${item.latest_version}`,
    title: blocker ? `${t("发现新版本 {version}", { version: item.latest_version })}（${blocker}）` : t("可更新至 {version}", { version: item.latest_version }),
    actionable: !blocker,
  };
}

/** Step 1 (安装) presentation for the selected software. */
const install_step = computed(() => {
  const item = selected.value;
  if (!item) return null;
  if (item.installed && item.version_ok) {
    const src = source_text(item);
    return {
      icon: "ok",
      title: t("安装 · 已安装"),
      sub: [src, item.executable].filter(Boolean).join(" · ") || t("本机已检测到程序"),
      warn: item.blocked && !updating.value.has(item.id) ? t("暂停接单：请修复安装并重新检测，验证通过后恢复。") : "",
    };
  }
  if (item.installed && !item.version_ok) {
    return {
      icon: "error",
      title: t("安装 · 验证失败"),
      sub: item.executable
        ? t("已找到文件，但启动或版本检查未通过：{path}", { path: item.executable })
        : t("程序无法启动或未能返回版本"),
      warn: "",
    };
  }
  if (item.path_missing) {
    return {
      icon: "error",
      title: t("安装 · 路径失效"),
      sub: t("原配置路径不存在：{path}", { path: item.configured_executable || item.executable }),
      warn: !item.installable ? t("请重新安装 {label} 或在下方改填新路径，也可先清理失效路径。", { label: item.label }) : "",
    };
  }
  return {
    icon: "na",
    title: t("安装 · 未安装"),
    sub: item.installable
      ? t("支持通过 npm 全局安装（{pkg}@{ver}）", { pkg: item.npm_package, ver: item.latest_version })
      : t("请用官方安装程序安装 {label}，然后点「重新检测」。", { label: item.label }),
    warn: "",
  };
});

/** Step 2 (接入) presentation for the selected software. */
const connect_step = computed(() => {
  const item = selected.value;
  if (!item) return null;
  if (item.kind === "app") {
    return {
      icon: item.installed && item.version_ok ? "ok" : "na",
      title: item.installed && item.version_ok ? t("接入 · 按会话接入") : t("接入 · 待安装应用"),
      sub: item.installed
        ? t("桌面应用无需单独配置命令行路径，可在房间内直接选择或接管会话。")
        : t("安装桌面应用后自动识别。"),
      show_path_input: false,
      can_disconnect: Boolean(can_update.value && item.configured_executable && item.path_missing),
    };
  }
  if (item.manual_only) {
    return {
      icon: item.installed ? "ok" : "na",
      title: item.installed ? t("接入 · 仅手动接入") : t("接入 · 未接入"),
      sub: t("暂不提供后台自动唤醒；安装后同步讨论技能，由你在终端手动运行接入房间。"),
      show_path_input: false,
      can_disconnect: false,
    };
  }
  if (item.path_missing) {
    return {
      icon: "error",
      title: t("接入 · 配置路径失效"),
      sub: t("已保存接入配置，但目标文件已不存在；请清理失效路径或重新指定可执行文件。"),
      show_path_input: can_update.value,
      can_disconnect: can_update.value,
    };
  }
  if (item.connected && !item.version_ok) {
    return {
      icon: "error",
      title: t("接入 · 验证未通过"),
      sub: t("已保存接入路径，但程序未能正常启动；请检查本机环境、更换路径或清理配置。"),
      show_path_input: can_update.value,
      can_disconnect: can_update.value,
    };
  }
  if (item.connected && item.version_ok) {
    return {
      icon: "ok",
      title: t("接入 · 已接入"),
      sub: item.busy_rooms?.length
        ? t("正在使用：{rooms}", { rooms: item.busy_rooms.join(" · ") })
        : t("启动与版本验证通过，可在新建房间与邀请列表中选择。"),
      show_path_input: false,
      can_disconnect: false,
    };
  }
  if (item.installed) {
    return {
      icon: "warn",
      title: t("接入 · 未接入"),
      sub: t("已检测到本机程序，点击右侧接入后即可在房间使用。"),
      show_path_input: can_update.value,
      can_disconnect: false,
    };
  }
  return {
    icon: "na",
    title: t("接入 · 未接入"),
    sub: can_update.value
      ? t("若已安装在非标准目录，可在下方填写可执行文件绝对路径接入。")
      : t("尚未接入共议。"),
    show_path_input: can_update.value,
    can_disconnect: false,
  };
});

/** Step 3 (登录) presentation for the selected software. */
const can_manage_login = computed(() => Boolean(props.loginActions?.can_manage));
const login_step = computed(() => {
  const item = selected.value;
  if (!item) return null;
  const manage_ok = Boolean(can_manage_login.value && item.login_supported && item.login_key && item.installed && item.version_ok);
  if (!item.installed) {
    return { icon: "na", title: t("登录 · —"), sub: t("安装程序后检测登录状态。"), action: "" };
  }
  if (item.kind === "app") {
    return { icon: "na", title: t("登录 · 跟随桌面应用"), sub: t("使用桌面应用窗口内已登录的账号。"), action: "" };
  }
  if (!item.login_supported || item.login_state === "manual") {
    return {
      icon: "na",
      title: t("登录 · 终端登录"),
      sub: t("暂不支持面板检测，请在本机终端运行 {command} 登录或配置密钥。", { command: item.command || item.label }),
      action: "",
    };
  }
  if (item.login_state === "signed_in") {
    const method = login_method_text(item.login_method);
    return {
      icon: "ok",
      title: method ? t("登录 · 已登录（{method}）", { method }) : t("登录 · 已登录"),
      sub: can_manage_login.value
        ? t("管理员房间中的成员及未隔离托管账号共用此处登录。")
        : t("本机服务已检测到有效登录状态。"),
      action: manage_ok ? "manage" : "",
    };
  }
  if (item.login_state === "signed_out") {
    return {
      icon: "warn",
      title: t("登录 · 未登录"),
      sub: manage_ok
        ? (item.login_key === "claude"
          ? t("点击右侧登录；Claude Code 建议使用 Setup Token（一次授权，有效期一年）。")
          : t("点击右侧完成账号授权或密钥配置。"))
        : t("请在本机管理面板或终端运行 {command} 完成登录。", { command: item.command || item.label }),
      action: manage_ok ? "login" : "",
    };
  }
  return {
    icon: "na",
    title: t("登录 · 状态未知"),
    sub: item.version_ok
      ? t("未能读取登录状态，请在本机终端运行 {command} 核对。", { command: item.command || item.label })
      : t("程序恢复正常运行后可检测登录状态。"),
    action: manage_ok ? "login" : "",
  };
});

/** Step 4 (版本与更新) presentation for the selected software. */
const version_step = computed(() => {
  const item = selected.value;
  if (!item) return null;
  const unverified = unverified_reason(item);
  const restricted = restricted_reason(item);
  const blocker = update_blocker(item);
  const ver = item.current_version || "—";
  let icon = item.installed && item.version_ok ? "ok" : "na";
  if (restricted) icon = "warn";
  else if (item.has_update && !blocker) icon = "accent";

  let sub = "";
  if (updating.value.has(item.id)) sub = t("正在后台安装更新…");
  else if (item.waiting) sub = t("已安排在所有房间结束使用后自动更新。");
  else if (!item.installed) sub = item.latest_version ? t("最新可用版本 {version}", { version: item.latest_version }) : t("安装后可查看当前版本");
  else if (item.has_update && !blocker) {
    sub = item.busy_rooms?.length
      ? t("发现新版本 {version}（正在使用：{rooms}，可安排空闲后更新）", { version: item.latest_version, rooms: item.busy_rooms.join(" · ") })
      : t("可一键更新至 {version}", { version: item.latest_version });
  } else if (item.has_update && blocker) {
    sub = `${t("发现新版本 {version}", { version: item.latest_version })} · ${blocker}`;
  } else if (blocker) {
    sub = blocker;
  }

  return {
    icon,
    ver,
    latest: item.has_update && item.latest_version ? item.latest_version : "",
    unverified,
    restricted,
    sub,
    can_direct_update: Boolean(!updating.value.has(item.id) && !item.waiting && !item.busy_rooms?.length && !blocker),
    can_defer_update: Boolean(!updating.value.has(item.id) && !item.waiting && item.busy_rooms?.length && !blocker),
    can_cancel_wait: Boolean(item.waiting && can_update.value),
  };
});

function step_icon_char(tone) {
  if (tone === "ok") return "✓";
  if (tone === "warn" || tone === "accent") return "!";
  if (tone === "error") return "✕";
  return "—";
}

function disabled_ids() {
  return items.value.filter((item) => item_disabled(item)).map((item) => item.id);
}
function publish_disabled(ids) {
  bridge.apply_disabled_software?.(ids);
}

const FAILURE_TEXTS = {
  busy: () => t("有成员正在执行，请稍后再更新"),
  desktop_bundled: () => t("随桌面版更新"),
  original_installer: () => t("请用原来的安装方式更新"),
  no_npm: () => t("找不到 npm"),
  version_unchanged: () => t("更新后版本没变"),
  failed: () => t("更新失败"),
};

function follow_job(job) {
  clearTimeout(poll_timer);
  if (job?.status === "running") {
    seen_running = true;
    poll_timer = setTimeout(() => load(), POLL_MS);
    return;
  }
  if (items.value.some((item) => item.waiting)) seen_running = true;
  if (items.value.some((item) => item.waiting || item.busy_rooms?.length)) poll_timer = setTimeout(() => load(), POLL_MS);
  if (!job || job.id === announced_job) return;
  if (job.source && job.updated?.some((entry) => entry.ok)) bridge.check_launch_connection?.();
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

defineExpose({ recheck, load });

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

function trigger_login(item) {
  if (!item?.login_key) return;
  props.loginActions?.open?.({ key: item.login_key, adapter: item.adapter, label: item.label });
}

const signing_out = ref(new Set());
async function trigger_logout(item) {
  if (!item?.login_key || signing_out.value.has(item.id)) return;
  signing_out.value = new Set(signing_out.value).add(item.id);
  try {
    await props.loginActions?.logout?.({ key: item.login_key, adapter: item.adapter, label: item.label });
    await recheck();
  } finally {
    const next = new Set(signing_out.value);
    next.delete(item.id);
    signing_out.value = next;
  }
}

watch(software_scope, (next, previous) => {
  if (next === previous) return;
  paths.value = {};
  confirm.value.open = false;
  only_attention.value = false;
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
    <div v-else class="agent-software-body">
      <div class="agent-software-list">
        <div class="agent-software-head">
          <div class="agent-software-head-left">
            <span class="agent-software-summary">{{ items.length ? t("已就绪 {ready} / {total}", { ready: ready_count, total: items.length }) : "" }}</span>
            <button type="button" class="agent-software-filter" :class="{ 'is-active': only_attention, 'is-has-items': attention_count > 0 }"
              :aria-pressed="only_attention" :disabled="!only_attention && attention_count === 0"
              :title="!only_attention && attention_count === 0 ? t('当前没有需要处理的软件') : t('只显示已接入或已配置但存在阻碍的软件')"
              @click="toggle_attention_filter">
              {{ t("只看需处理 · {count}", { count: attention_count }) }}
            </button>
          </div>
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
        <div role="listbox" :aria-label="t('AI 软件')" class="agent-software-rows">
          <div v-if="loading && !items.length" v-for="index in 6" :key="index" class="agent-software-row is-skeleton" aria-hidden="true"></div>
          <div v-else-if="only_attention && !visible_items.length" class="agent-software-empty">
            <span>{{ t("当前没有需要处理的软件") }}</span>
            <UButton size="xs" color="neutral" variant="soft" @click="only_attention = false">{{ t("显示全部") }}</UButton>
          </div>
          <button v-for="(item, index) in visible_items" :key="item.id" type="button" role="option" class="agent-software-row" :style="{ order: index * 2 + 2 }"
            :class="{
              'is-selected': selected?.id === item.id,
              'is-missing': primary_state(item).key === 'not_installed' || primary_state(item).key === 'disabled',
              'is-open': expanded && selected?.id === item.id,
            }"
            :aria-selected="selected?.id === item.id" @click="choose(item)">
            <span class="agent-software-row-main">
              <span class="agent-software-name">{{ item.label }}</span>
              <span v-if="row_update_pill(item)" class="agent-software-update-pill" :class="{ 'is-passive': !row_update_pill(item).actionable }" :title="row_update_pill(item).title">
                {{ row_update_pill(item).text }}
              </span>
            </span>
            <span class="agent-software-state" :data-tone="primary_state(item).tone">
              <span class="agent-software-dot" aria-hidden="true"></span>
              <span>{{ primary_state(item).text }}</span>
            </span>
          </button>
        </div>
      </div>

      <div class="agent-software-detail" :class="{ 'is-collapsed': !expanded }" :style="{ order: selected_index * 2 + 3 }">
        <template v-if="selected">
          <div class="agent-software-detail-head">
            <div class="agent-software-detail-title">
              <h3>{{ selected.label }}</h3>
              <UPopover v-if="selected.tier" :content="{ side: 'bottom', align: 'start', sideOffset: 6 }">
                <button type="button" class="agent-software-tier-trigger" :data-tier="selected.tier" :title="tier_summary(selected)">
                  <span>{{ tier_name(selected) }}</span>
                  <UIcon name="i-lucide-circle-help" />
                </button>
                <template #content>
                  <dl class="agent-software-tier-legend">
                    <template v-for="code in TIER_LIST" :key="code">
                      <dt><span class="agent-software-tier" :data-tier="code">{{ TIERS[code].name() }}</span></dt>
                      <dd>{{ TIERS[code].summary() }}</dd>
                    </template>
                  </dl>
                </template>
              </UPopover>
              <span v-else-if="selected.kind === 'app'" class="agent-software-tier">{{ t("桌面应用") }}</span>
            </div>
            <div class="agent-software-detail-actions">
              <span class="agent-software-switch" :title="disable_blocker(selected) || (item_disabled(selected) ? t('重新启用') : t('停用此软件'))">
                <USwitch :model-value="Boolean(selected.installed) && !item_disabled(selected)" size="xs"
                  :disabled="Boolean(disable_blocker(selected)) || toggling.has(selected.id)"
                  :aria-label="item_disabled(selected) ? t('重新启用') : t('停用此软件')"
                  @update:model-value="toggle_disabled(selected)" />
              </span>
            </div>
          </div>

          <!-- Fixed 4-step readiness checklist: 安装 → 接入 → 登录 → 版本与更新 -->
          <div class="agent-software-checklist" role="list">
            <!-- Step 1: 安装 -->
            <div v-if="install_step" class="agent-software-step" role="listitem">
              <div class="agent-software-step-row">
                <span class="agent-software-step-icon" :data-tone="install_step.icon" aria-hidden="true">{{ step_icon_char(install_step.icon) }}</span>
                <div class="agent-software-step-body">
                  <div class="agent-software-step-title">{{ install_step.title }}</div>
                  <p class="agent-software-step-sub" :class="{ 'is-path': Boolean(selected.executable || selected.configured_executable) }">{{ install_step.sub }}</p>
                  <p v-if="install_step.warn" class="agent-software-step-sub is-warn">{{ install_step.warn }}</p>
                </div>
                <div class="agent-software-step-action">
                  <UButton v-if="can_update && !selected.installed && selected.installable" size="xs" color="primary" variant="soft"
                    :disabled="updating.has(selected.id) || starting" @click="ask_install(selected)">
                    {{ t("安装并接入") }}
                  </UButton>
                  <UButton v-else-if="selected.installed && !selected.version_ok" size="xs" color="neutral" variant="soft"
                    :loading="refreshing" @click="recheck">
                    {{ t("重新检测") }}
                  </UButton>
                </div>
              </div>
            </div>

            <!-- Step 2: 接入 -->
            <div v-if="connect_step" class="agent-software-step" role="listitem">
              <div class="agent-software-step-row">
                <span class="agent-software-step-icon" :data-tone="connect_step.icon" aria-hidden="true">{{ step_icon_char(connect_step.icon) }}</span>
                <div class="agent-software-step-body">
                  <div class="agent-software-step-title">{{ connect_step.title }}</div>
                  <p class="agent-software-step-sub">{{ connect_step.sub }}</p>
                </div>
                <div class="agent-software-step-action">
                  <UButton v-if="connect_step.can_disconnect" size="xs" color="neutral" variant="soft"
                    :loading="connecting.has(selected.id)" :disabled="updating.has(selected.id)"
                    @click="manage(selected, 'disconnect')">
                    {{ t("清理失效路径") }}
                  </UButton>
                  <UButton v-else-if="can_update && selected.connectable && selected.installed && !selected.connected" size="xs" color="primary" variant="soft"
                    :loading="connecting.has(selected.id)" :disabled="updating.has(selected.id)"
                    @click="manage(selected, 'connect')">
                    {{ t("接入") }}
                  </UButton>
                </div>
              </div>
              <div v-if="connect_step.show_path_input" class="software-connect">
                <input v-model="paths[selected.id]" :placeholder="t('可执行文件绝对路径（可选）')" :aria-label="t('可执行文件绝对路径（可选）')" />
                <UButton size="xs" color="neutral" variant="soft" :loading="connecting.has(selected.id)"
                  :disabled="updating.has(selected.id) || (!selected.installed && !paths[selected.id]?.trim())"
                  @click="manage(selected, 'connect')">
                  {{ selected.connected || selected.path_missing ? t("更新路径") : t("按路径接入") }}
                </UButton>
              </div>
            </div>

            <!-- Step 3: 登录 -->
            <div v-if="login_step" class="agent-software-step" role="listitem">
              <div class="agent-software-step-row">
                <span class="agent-software-step-icon" :data-tone="login_step.icon" aria-hidden="true">{{ step_icon_char(login_step.icon) }}</span>
                <div class="agent-software-step-body">
                  <div class="agent-software-step-title">{{ login_step.title }}</div>
                  <p class="agent-software-step-sub">{{ login_step.sub }}</p>
                </div>
                <div v-if="login_step.action" class="agent-software-step-action">
                  <UButton v-if="login_step.action === 'login'" size="xs" color="primary" variant="soft" @click="trigger_login(selected)">
                    {{ t("登录") }}
                  </UButton>
                  <template v-else-if="login_step.action === 'manage'">
                    <UButton size="xs" color="neutral" variant="soft" @click="trigger_login(selected)">
                      {{ t("切换方式") }}
                    </UButton>
                    <UButton size="xs" color="neutral" variant="ghost" :loading="signing_out.has(selected.id)" @click="trigger_logout(selected)">
                      {{ t("退出") }}
                    </UButton>
                  </template>
                </div>
              </div>
            </div>

            <!-- Step 4: 版本与更新 -->
            <div v-if="version_step" class="agent-software-step" role="listitem">
              <div class="agent-software-step-row">
                <span class="agent-software-step-icon" :data-tone="version_step.icon" aria-hidden="true">{{ step_icon_char(version_step.icon) }}</span>
                <div class="agent-software-step-body">
                  <div class="agent-software-step-title">
                    <span>{{ t("版本 · {version}", { version: version_step.ver }) }}</span>
                    <span v-if="version_step.latest" class="agent-software-latest"> → {{ version_step.latest }}</span>
                    <span v-if="version_step.unverified" class="agent-software-unverified-badge" :title="version_step.unverified" :aria-label="version_step.unverified">!</span>
                  </div>
                  <p v-if="version_step.sub" class="agent-software-step-sub">{{ version_step.sub }}</p>
                  <p v-if="version_step.restricted" class="agent-software-step-sub is-warn">{{ version_step.restricted }}</p>
                  <p v-else-if="version_step.unverified" class="agent-software-step-sub is-muted-note">{{ version_step.unverified }}</p>
                </div>
                <div class="agent-software-step-action">
                  <UButton v-if="updating.has(selected.id)" size="xs" color="primary" variant="soft" loading disabled>
                    {{ t("更新中…") }}
                  </UButton>
                  <UButton v-else-if="version_step.can_cancel_wait" size="xs" color="neutral" variant="soft"
                    :loading="connecting.has(selected.id)" @click="manage(selected, 'cancel')">
                    {{ t("取消等待") }}
                  </UButton>
                  <UButton v-else-if="version_step.can_defer_update" size="xs" color="primary" variant="soft"
                    :loading="connecting.has(selected.id)" @click="confirm = { open: true, ids: [selected.id], deferred: true }">
                    {{ t("空闲后更新") }}
                  </UButton>
                  <UButton v-else-if="version_step.can_direct_update" size="xs" color="primary" variant="soft"
                    :disabled="starting || updating.size > 0" @click="ask_update([selected.id])">
                    {{ t("更新") }}
                  </UButton>
                </div>
              </div>
            </div>
          </div>

          <!-- Companion Desktop App (e.g. Claude Desktop under Claude Code) -->
          <div v-if="selected.companion_app" class="agent-software-companion">
            <span class="agent-software-companion-label">{{ selected.companion_app.label || t("桌面 App") }}</span>
            <span class="agent-software-companion-state" :data-status="selected.companion_app.installed ? 'ok' : 'not_installed'">
              {{ selected.companion_app.installed ? t("已安装（可手动启动接入）") : t("未安装") }}
            </span>
            <p v-if="selected.companion_app.installed && selected.companion_app.executable" class="agent-software-companion-path">
              {{ selected.companion_app.executable }}
            </p>
          </div>
        </template>

        <div v-else-if="loading && !items.length" class="agent-software-detail-skeleton" aria-hidden="true">
          <div class="agent-software-skeleton-line is-title"></div>
          <div v-for="index in 4" :key="index" class="agent-software-skeleton-line"></div>
        </div>
        <div v-else class="agent-software-detail-empty">
          {{ t("从左侧选择一款 AI 软件查看详情") }}
        </div>
      </div>
    </div>

    <ConfirmDialog v-model:open="confirm.open" :title="confirm.source ? t('安装并接入') : confirm.deferred ? t('空闲后更新') : confirm.all ? t('更新全部软件') : t('更新软件')"
      :description="confirm.source ? t('将通过 npm 全局安装 {source} 并接入共议，确认继续？', { source: confirm.source }) : confirm.deferred ? t('所有房间结束使用后自动更新，等待期间可取消。') : t('更新时暂停该软件接新任务，跳过正在使用的软件。')"
      :items="(confirm.all ? updatable : items.filter((item) => confirm.ids.includes(item.id))).map((item) => `${item.label}  ${item.current_version || '?'} → ${item.latest_version || '?'}`)"
      :confirm-label="confirm.source ? t('安装并接入') : confirm.deferred ? t('空闲后更新') : t('更新')" @confirm="run_update" />
  </section>
</template>

<style scoped>
.agent-software-body { display: grid; grid-template-columns: minmax(0, 0.94fr) minmax(0, 1.26fr); gap: 14px; align-items: start; }
.agent-software-list { border: 1px solid var(--ui-border); border-radius: 8px; min-width: 0; }
.agent-software-head { display: flex; min-height: 40px; align-items: center; justify-content: space-between; gap: 6px; padding: 4px 8px 4px 12px; border-bottom: 1px solid var(--ui-border-muted); color: var(--ui-text-dimmed); font-size: 11px; }
.agent-software-head-left { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.agent-software-summary { white-space: nowrap; }
.agent-software-filter { display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border: 1px solid var(--ui-border); border-radius: 999px; background: none; color: var(--ui-text-muted); font: inherit; font-size: 11px; white-space: nowrap; cursor: pointer; transition: background-color .15s, color .15s, border-color .15s; }
.agent-software-filter:hover:not(:disabled) { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }
.agent-software-filter.is-has-items:not(.is-active) { border-color: color-mix(in srgb, var(--ui-warning) 45%, var(--ui-border)); color: var(--ui-warning); }
.agent-software-filter.is-active { border-color: var(--ui-primary); background: color-mix(in srgb, var(--ui-primary) 14%, transparent); color: var(--ui-primary); font-weight: 600; }
.agent-software-filter:disabled { opacity: 0.45; cursor: not-allowed; }
.agent-software-tools { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }

.agent-software-rows { display: flex; flex-direction: column; gap: 2px; padding: 4px; }
.agent-software-empty { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 14px 12px; color: var(--ui-text-muted); font-size: 12px; }
.agent-software-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 36px; padding: 4px 10px; border: 0; border-radius: 6px; background: none; color: inherit; font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.agent-software-row:hover { background: var(--ui-bg-elevated); }
.agent-software-row.is-selected { background: var(--ui-bg-accented); }
.agent-software-row.is-missing .agent-software-name { opacity: 0.6; }
.agent-software-row.is-skeleton { height: 36px; background: var(--ui-bg-elevated); opacity: 0.5; cursor: default; }

.agent-software-row-main { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
.agent-software-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-software-update-pill { display: inline-flex; align-items: center; height: 18px; padding: 0 6px; border-radius: 999px; background: color-mix(in srgb, var(--ui-primary) 16%, transparent); color: var(--ui-primary); font-size: 11px; font-weight: 600; white-space: nowrap; flex-shrink: 0; }
.agent-software-update-pill.is-passive { background: var(--ui-bg-elevated); color: var(--ui-text-muted); font-weight: 500; }

.agent-software-state { display: inline-flex; align-items: center; gap: 5px; color: var(--ui-text-muted); font-size: 12px; white-space: nowrap; flex-shrink: 0; }
.agent-software-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
.agent-software-state[data-tone="muted"] .agent-software-dot { background: transparent; border: 1.5px solid currentColor; }
.agent-software-state[data-tone="ok"] { color: var(--ui-success); }
.agent-software-state[data-tone="warn"] { color: var(--ui-warning); font-weight: 600; }
.agent-software-state[data-tone="error"] { color: var(--ui-error); font-weight: 600; }
.agent-software-state[data-tone="accent"] { color: var(--ui-primary); font-weight: 600; }

.agent-software-detail { display: flex; flex-direction: column; gap: 12px; padding: 12px 14px; border: 1px solid var(--ui-border); border-radius: 8px; min-width: 0; }
.agent-software-detail-empty { padding: 20px 8px; color: var(--ui-text-muted); font-size: 12px; text-align: center; }
.agent-software-detail-skeleton { display: flex; flex-direction: column; gap: 10px; }
.agent-software-skeleton-line { height: 48px; border-radius: 6px; background: var(--ui-bg-elevated); opacity: 0.5; }
.agent-software-skeleton-line.is-title { width: 45%; height: 22px; margin-bottom: 2px; }
.agent-software-detail-head :disabled, .agent-software-tools :disabled { opacity: 0.45; }
.agent-software-detail-head { display: flex; min-height: 28px; align-items: center; justify-content: space-between; gap: 8px; }
.agent-software-detail-title { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.agent-software-detail h3 { margin: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 14px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.agent-software-detail-actions { display: inline-flex; align-items: center; gap: 8px; flex-shrink: 0; }
.agent-software-switch { display: inline-flex; align-items: center; }

.agent-software-tier, .agent-software-tier-trigger { display: inline-flex; align-items: center; gap: 3px; height: 20px; padding: 0 7px; border: 0; border-radius: 4px; background: var(--ui-bg-elevated); color: var(--ui-text-muted); font: inherit; font-size: 11px; white-space: nowrap; flex-shrink: 0; }
.agent-software-tier-trigger { cursor: pointer; }
.agent-software-tier-trigger:hover { filter: brightness(0.97); }
.agent-software-tier[data-tier="T0"], .agent-software-tier-trigger[data-tier="T0"] { background: color-mix(in srgb, var(--ui-primary) 16%, transparent); color: var(--ui-primary); }
.agent-software-tier-legend { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: baseline; gap: 8px 10px; max-width: 300px; margin: 0; padding: 10px 12px; font-size: 12px; line-height: 1.5; }
.agent-software-tier-legend dt { margin: 0; }
.agent-software-tier-legend dd { margin: 0; color: var(--ui-text-muted); }

.agent-software-checklist { display: flex; flex-direction: column; border: 1px solid var(--ui-border-muted, var(--ui-border)); border-radius: 7px; overflow: hidden; }
.agent-software-step { display: flex; flex-direction: column; gap: 8px; padding: 9px 11px; border-top: 1px solid var(--ui-border-muted, var(--ui-border)); }
.agent-software-step:first-child { border-top: 0; }
.agent-software-step-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.agent-software-step-icon { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; margin-top: 1px; border-radius: 50%; background: var(--ui-bg-elevated); color: var(--ui-text-dimmed); font-size: 11px; font-weight: 700; flex-shrink: 0; }
.agent-software-step-icon[data-tone="ok"] { background: color-mix(in srgb, var(--ui-success) 16%, transparent); color: var(--ui-success); }
.agent-software-step-icon[data-tone="warn"] { background: color-mix(in srgb, var(--ui-warning) 18%, transparent); color: var(--ui-warning); }
.agent-software-step-icon[data-tone="error"] { background: color-mix(in srgb, var(--ui-error) 16%, transparent); color: var(--ui-error); }
.agent-software-step-icon[data-tone="accent"] { background: color-mix(in srgb, var(--ui-primary) 16%, transparent); color: var(--ui-primary); }

.agent-software-step-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.agent-software-step-title { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; color: var(--ui-text-highlighted); font-size: 12.5px; font-weight: 600; line-height: 1.4; }
.agent-software-step-sub { margin: 0; color: var(--ui-text-muted); font-size: 11.5px; line-height: 1.45; overflow-wrap: anywhere; }
.agent-software-step-sub.is-path { font-family: var(--font-mono, monospace); font-size: 11px; }
.agent-software-step-sub.is-warn { color: var(--ui-warning); }
.agent-software-step-sub.is-muted-note { color: var(--ui-text-dimmed); }
.agent-software-step-action { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }

.agent-software-latest { color: var(--ui-primary); }
.agent-software-unverified-badge { display: inline-flex; align-items: center; justify-content: center; width: 15px; height: 15px; border-radius: 50%; background: var(--ui-bg-elevated); color: var(--ui-text-muted); font-size: 10px; font-weight: 700; cursor: help; }

.software-connect { display: flex; flex-wrap: wrap; gap: 6px; padding-left: 26px; }
.software-connect input { min-width: 0; flex: 1 1 160px; height: 26px; padding: 0 8px; border: 1px solid var(--ui-border); border-radius: 6px; background: transparent; color: inherit; font-size: 12px; }

.agent-software-companion { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; padding: 8px 10px; border: 1px dashed var(--ui-border); border-radius: 7px; font-size: 12px; }
.agent-software-companion-label { color: var(--ui-text-muted); font-weight: 500; }
.agent-software-companion-state { color: var(--ui-text-muted); }
.agent-software-companion-state[data-status="ok"] { color: var(--ui-success); }
.agent-software-companion-path { width: 100%; margin: 0; color: var(--ui-text-dimmed); font-family: var(--font-mono, monospace); font-size: 11px; overflow-wrap: anywhere; }

@media (max-width: 720px) {
  .agent-software-body { display: flex; flex-direction: column; align-items: stretch; gap: 2px; padding: 0 4px 4px; border: 1px solid var(--ui-border); border-radius: 8px; }
  .agent-software-list, .agent-software-rows { display: contents; }
  .agent-software-head { order: 0; margin: 0 -4px; }
  .agent-software-row.is-open { border-radius: 6px 6px 0 0; }
  .agent-software-detail { margin-top: -2px; padding: 8px 10px 10px; border: 0; border-radius: 0 0 6px 6px; background: var(--ui-bg-accented); }
  .agent-software-detail.is-collapsed { display: none; }
  .agent-software-detail h3 { display: none; }
  .software-connect { padding-left: 0; }
}
</style>
