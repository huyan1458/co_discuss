import { t } from './i18n.js';
import { external_of } from './external-members.js';
import { PERSISTENT_EFFORT, adapter_capabilities, adapter_profile, platform_adapters, resolved_access } from '../runner/adapters/profiles.mjs';
import { access_options } from '../runner/expert_prompts.mjs';
/**
 * What an owner can do with one free-room member. The rail's member menu is the quick entry and the room overview
 * lays the same actions out in full, so both read them from here instead of keeping two lists.
 */
const LIVE = ["dispatched", "started"];
/** Longest display name a member may be given. */
export const MAX_LABEL = 32;
const DEFAULT_PLATFORM_ORDER = ["Claude", "Codex", "Antigravity", "Grok", "DSH", "Doubao", "CodeBuddy", "TRAE", "Anthropic", "OpenAI", "DeepSeek", "Qwen", "Custom"];

/** Use saved positions first and append new platforms in the default presentation order. */
export function ordered_roster_platforms(names, saved = []) {
  return [...new Set([...saved, ...DEFAULT_PLATFORM_ORDER, ...names])].filter(name => names.includes(name));
}

/** Classify a card by adapter kind, independently of what this computer has set up. */
export function roster_platform_group(name) {
  return platform_adapters(name).some(adapter => adapter_profile(adapter).kind !== "api") ? "subscription" : "api";
}

/** Replace only the positions of chips in the row being reordered. */
export function reorder_roster_platforms(current, order) {
  const reordered = new Set(order);
  let index = 0;
  return current.map(name => reordered.has(name) ? order[index++] : name);
}

/** The level a new member's card asks for when it names none: this launch's setting, else the 房间偏好 member default. */
export const member_default_access = (launch) => launch?.workspace?.project_access || launch?.create_preferences?.member_project_access || "read";

/**
 * Whether a card would still run at a project access level its software does not offer after raising it to the nearest
 * one offered (resolved_access): its own level, else the shared one. Only software offering no level at all stays here.
 */
export function access_unoffered(profile, shared = "read") {
  const levels = adapter_profile(profile?.adapter)?.access_levels;
  const level = profile?.project_access || shared || "read";
  return Boolean(levels && level !== "own" && !levels.includes(resolved_access(profile.adapter, level)));
}

/** A member is busy while it has queued requests or a live execution. */
export const busy = (member) => member.pending > 0 || LIVE.includes(member.execution?.status);

/**
 * A member's project file access and whether the owner can switch it here; anything that cannot says why on hover.
 * The room overview's switch and the rail menu's submenu both read it.
 * @param {object} member A room member.
 * @param {object|null} saved This computer's saved choices for the room (`view.launch.room_models`), or null.
 * @param {object} view The current snapshot.
 * @param {object|null} [held] The conservative protection on this member while an external user is in
 *   (external-guests.js member_protection): it overrides the saved choice, so no switch is offered.
 * @returns {{ value?: string, text?: string, hint?: string, editable?: boolean }}
 */
export function project_files(member, saved, view, held = null) {
  if (held?.paused) return { text: t("暂停接单"), hint: t("外部用户在场，保守保护下暂停接单：{reason}", { reason: held.reason }) };
  if (held) return { text: t("临时只读"), hint: t("外部用户在场，保守保护下临时只读；对方离开后恢复原设置") };
  if (member.access === "manual") return { text: t("自行决定"), hint: t("手动成员的权限由它自己的会话决定") };
  const profile = saved?.participants?.[member.name];
  if (!profile) return { text: "—" };
  if (profile.project_access === "own") return { text: t("自行决定"), hint: t("手动接入的成员，由本机服务投递时仍沿用它自己会话的软件权限") };
  // CLIs and API members get project access per run from their adapter's levels; App members keep their own settings.
  if (!adapter_profile(profile.adapter)?.access_levels) return { text: t("App 内设置"), hint: t("App 成员的权限在 App 里设置") };
  if (profile.own_project) return { text: t("agy 内设置"), hint: t("续接它自己的 agy 对话，权限沿用该对话所在项目") };
  return { value: profile.project_access || "read", ask: profile.ask_on_exceed === true, editable: view.access?.can_manage && view.launch.available };
}

// What the ask variants mean, and why one cannot be chosen (plan 权限模型重构 §4.4).
const ASK_HINT = t("档位放行的操作照常执行；超出的操作先在执行卡片上问房主，2 分钟未答按拒绝。");
const ASK_UNSUPPORTED = t("这个软件还不能把超出档位的操作转给房主批准");
const ASK_LABELS = { read: t("只读·询问"), write: t("可写·询问") };

/**
 * The project levels a member card offers, shared by the card's back, the new-room panel, the member picker and the
 * rail: `access_options` with 只读·询问 and 可写·询问 after 只读 and 可写. An ask item is open only where the software
 * declares it (`capabilities.ask`, the same rule as `resolve_launch`'s `ask_unsupported`). Each item carries `key`
 * (unique), `base` (the saved `project_access`) and `ask` (the saved `ask_on_exceed`). `ask: false` leaves them out,
 * for presets, workflow cards and template members, which never keep the flag.
 */
export function access_choices(adapter, full_only_hint = "", restricted_hint = "", { ask = true } = {}) {
  const asks = adapter_capabilities(adapter)?.ask || [];
  return access_options(adapter, full_only_hint, restricted_hint).flatMap((option) => {
    const plain = { ...option, key: option.value, base: option.value, ask: false };
    if (!ask || !["read", "write"].includes(option.value)) return [plain];
    const unsupported = !asks.includes(option.value);
    return [plain, { ...option, key: `${option.value}:ask`, base: option.value, ask: true, label: ASK_LABELS[option.value],
      disabled: Boolean(option.disabled || unsupported), explain_on_click: Boolean(option.explain_on_click && !unsupported),
      hint: option.disabled ? option.hint : unsupported ? ASK_UNSUPPORTED : ASK_HINT }];
  });
}
/**
 * Whether a new-room member asks the owner beyond its level: its own choice when it made one, else the applied
 * template's 新成员默认询问 (`default_ask`) where its software can ask at `level`. The same rule as the room's creation.
 */
export function asks_on_exceed(profile, level, default_ask) {
  if (typeof profile?.ask_on_exceed === "boolean") return profile.ask_on_exceed;
  return Boolean(default_ask) && (adapter_capabilities(profile?.adapter)?.ask || []).includes(level);
}
/** Whether a choice is the saved level and ask flag. */
export const access_choice_checked = (option, project_access, ask_on_exceed) => option.base === project_access && option.ask === (ask_on_exceed === true);

/** Compare API sources only within the same room snapshot. Older runners omit the group. */
export function same_model_source(drafts) {
  const first = drafts[0];
  if (!first?.adapter || !drafts.every(item => item?.adapter === first.adapter)) return false;
  return adapter_profile(first.adapter)?.kind !== "api" || drafts.length === 1 ||
    Boolean(first.api_group && drafts.every(item => item.api_group === first.api_group));
}

/** Keep the union visible, but enable and check only choices shared by every member. */
export function shared_choices(menus, select) {
  const options = menus.map(menu => new Map(menu.children.map(item => [item.value, item])));
  const values = new Set(options.flatMap(items => [...items.keys()]));
  return [...values].map(value => {
    const entries = options.map(items => items.get(value));
    const sample = entries.find(Boolean);
    const checked = entries.every(item => item?.checked);
    const disabled = entries.some(item => !item || item.disabled);
    const reason = disabled ? entries.find(item => item?.disabled && item.description)?.description ||
      t("部分所选成员不支持此选项") : undefined;
    return { ...sample, checked, disabled, description: reason, title: reason,
      onSelect: () => { if (!disabled && !checked) select(entries); } };
  });
}

/** Resolve the member's saved model settings and the shared editor's availability. */
export function member_model_settings(member, view, bridge) {
  const saved = view.launch.room_models;
  const profile = saved?.room_id === view.room.id ? saved.participants?.[member.name] : null;
  const adapter = adapter_profile(profile?.adapter);
  const configured = view.launch.saved_profiles?.[bridge.platform_of(member.name)];
  const draft = profile && { ...profile, model: profile.model || "", effort: profile.effort || "",
    executable: profile.executable || (configured?.adapter === profile.adapter ? configured.executable : undefined) };
  let reason = "";
  if (!view.access?.can_manage || view.share) reason = t("只有房主可以更改模型与强度。");
  else if (external_of(member)) reason = t("外部成员在自己的电脑上设置模型与强度。");
  else if (member.access !== "runner") reason = t("在它自己的会话里设置");
  else if (!view.launch.available) reason = t("连接本机服务后读取模型列表");
  else if (!adapter) reason = saved?.room_id === view.room.id && saved.error
    ? t("未能读取成员的模型设置。") : t("尚未读取成员的模型设置。");
  else if (adapter.kind === "app") reason = t("模型与思考强度在 App 原聊天中选择，本页不覆盖 App 设置。");
  return { draft, typed: !adapter?.models, reason };
}

const EFFORT_LABELS = { off: "Off", low: "Low", medium: "Medium", high: "High", xhigh: "Extra High", max: "Max", ultra: "Ultra" };

/** List the available effort levels for the currently selected model. */
export function member_efforts(draft, state) {
  const adapter = adapter_profile(draft?.adapter);
  const levels = state?.efforts || (!adapter?.models ? adapter?.efforts : null);
  if (!levels?.length) return [];
  const regular = levels.filter(level => level !== PERSISTENT_EFFORT);
  const raw_default = state?.defaults?.effort || "";
  const default_label = raw_default === PERSISTENT_EFFORT ? "Persistent" : (EFFORT_LABELS[raw_default] || raw_default);
  const items = [{ label: default_label ? t("默认 · {value1}", { value1: default_label }) : t("默认强度"), value: "" }, ...regular.map(level => ({
    label: EFFORT_LABELS[level] || level, value: level,
  }))];
  if (levels.includes(PERSISTENT_EFFORT)) {
    items.push({ label: "Persistent", value: PERSISTENT_EFFORT, persistent: true, separator: true });
  }
  return items;
}

/** Preserve the effort and speed tier only if the newly selected model offers them. */
export function pick_member_model(name, draft, value, launch, bridge, last_effort = "") {
  const next = { ...draft, model: value === "__default__" ? "" : value };
  if (adapter_profile(next.adapter)?.models) bridge.load_launch_models(name, false, next);
  const state = bridge.launch_model_state(name, launch, next);
  if (!member_efforts(next, state).some(option => option.value === next.effort)) {
    if (next.effort === PERSISTENT_EFFORT) {
      const restore = last_effort && last_effort !== PERSISTENT_EFFORT && member_efforts(next, state).some(option => option.value === last_effort)
        ? last_effort : "";
      next.effort = restore;
      bridge.notify?.("warning", restore
        ? t("所选模型不支持持续推理，已切回上一档。")
        : t("所选模型不支持持续推理，已恢复为默认强度。"));
    } else {
      next.effort = "";
    }
  }
  if (next.service_tier && state.speed_known && !state.service_tiers.includes(next.service_tier)) next.service_tier = "";
  return next;
}

/** Apply the model settings through the same optimistic write for either entry point. */
export async function save_member_model(bridge, name, { model, effort, service_tier }, view) {
  const room_id = view.value.room.id;
  try {
    if (!await bridge.set_member_model({ name, model, effort, service_tier })) return;
    const saved = view.value.launch.room_models;
    const in_window = saved?.room_id === room_id && saved.participants?.[name]?.model_pending === "window";
    bridge.notify(in_window ? "warning" : "info", in_window
      ? t("{name} 的模型与强度已保存，但它正在自己打开的窗口里工作，任务会用那个窗口的模型；关闭该窗口后按此设置运行，或在窗口里自行切换。", { name: bridge.display_name(name) })
      : t("{name} 的模型与强度已更新，下次处理请求起生效，保留原会话。", { name: bridge.display_name(name) }));
  } catch (error) { bridge.notify("error", error.message); }
}

/**
 * Action groups for one member: taking part (instructions, credentials, description), its place in the room, and removal.
 * The room overview lays these groups out as they are; each item's `rail` names the group the rail menu regroups it
 * into (`settings`, `join`, `place`, `removal`), see FreeBoard's member_menu.
 * @param {object} member A `room.free.members` entry.
 * @param {object} context `view` (the current snapshot), `act`, `describe` (opens the description editor) and
 *   `confirm_remove(member)`, which asks before 移除 (user 2026-12-03, #23072).
 * @returns {object[][]} Groups of `{ label, icon, rail, disabled?, color?, onSelect }`.
 */
export function member_actions(member, { view, act, describe, external, revoke, copy_link, confirm_remove }) {
  const access = view.access;
  // A member from another computer has no credentials or launch here: its own dialog holds the reading record and
  // the protections (extend, downgrade, revoke); it is never the host.
  if (external_of(member)) return external_actions(member, { view, act, describe, external, revoke, copy_link });
  const available = access?.members?.find((entry) => entry.name === member.name)?.available;
  const locked = !access?.can_manage;
  const session_running = ["active", "paused"].includes(view.room?.session?.status);
  const current_host = session_running && member.role === "host";
  const change = (label, icon, action, extra = {}) => ({ label, icon, rail: "place",
    disabled: locked, onSelect: () => act("change_member", { member_id: member.id, name: member.name, action, ...extra }) });
  return [[
    ...(member.access === "manual" ? [{ label: t('复制启动指令（含凭证）'), icon: "i-lucide-rocket", rail: "join", disabled: locked || !available, onSelect: () => act("copy_member_launch", member.name) }] : []),
    { label: t('名称与描述'), icon: "i-lucide-user-pen", rail: "settings", disabled: locked, onSelect: () => describe(member.name) },
    { label: t('复制参与说明'), icon: "i-lucide-copy", rail: "join", disabled: locked, onSelect: () => act("copy_member_join", member.name) },
    { label: t('下载私有配置'), icon: "i-lucide-download", rail: "join", disabled: locked || !available, onSelect: () => act("download_member_access", member.name) },
    ...(member.access === "manual" ? [{ label: t('复制凭证文本'), icon: "i-lucide-key-round", rail: "join", disabled: locked || !available, onSelect: () => act("copy_member_access_text", member.name) }] : []),
  ], [
    ...(busy(member) ? [{ ...change(t('停止'), "i-lucide-circle-stop", "interrupt"), color: "error" }] : []),
    ...(member.status === "active" && member.role !== "host" && !member.observer ? [change(t('设为主持人'), "i-lucide-crown", "role", { role: "host" })] : []),
    ...observer_actions(member, view, change),
    ...(current_host ? [] : [member.status === "active" ? change(t('离开'), "i-lucide-log-out", "away") : { ...change(t('请回'), "i-lucide-log-in", "rejoin"), disabled: locked || (member.access === "runner" && !view.launch.available) }]),
  ], ...(current_host ? [] : [[{ ...change(t('移除'), "i-lucide-trash-2", "remove"), rail: "removal", color: "error",
    ...(confirm_remove ? { onSelect: () => confirm_remove(member) } : {}) }]])];
}

/**
 * The room's one observer seat: only the owner seats or unseats a member. Whether a member may sit comes only from the
 * website's `observer_eligible`, which the local service reports once it has checked the member reads only; a member
 * that may not sit keeps the entry greyed, saying why.
 */
function observer_actions(member, view, change) {
  if (member.observer) return [change(t('撤下旁观席'), "i-lucide-eye-off", "observer", { seated: false })];
  if (member.status !== "active" || member.role === "host") return [];
  const reason = member.observer_eligible ? "" : t('只有本机核验过只读的成员可以坐旁观席：项目与附加目录都只读，且接入方式能强制只读');
  return [{ ...change(t('设为旁观席'), "i-lucide-eye", "observer", { seated: true }),
    ...(reason ? { disabled: true, title: reason, description: t('本机核验为只读后才能坐席') } : {}) }];
}

/**
 * Action groups for an external member; `external(member)` opens its dialog, `revoke(member)` ends it at once and
 * `copy_link(member)` copies a waiting seat's invitation link, as a manual member's menu copies its launch instruction.
 */
function external_actions(member, { view, act, describe, external, revoke, copy_link }) {
  const locked = !view.access?.can_manage;
  return [[
    ...(external_of(member).pending && copy_link ? [{ label: t('复制邀请链接'), icon: "i-lucide-link", rail: "join", disabled: locked, onSelect: () => copy_link(member) }] : []),
    { label: external_of(member).pending ? t('邀请详情') : t('读取记录与权限'), icon: "i-lucide-shield-check", rail: "join", disabled: locked, onSelect: () => external?.(member) },
    { label: t('名称与描述'), icon: "i-lucide-user-pen", rail: "settings", disabled: locked, onSelect: () => describe(member.name) },
  ], [
    ...(busy(member) ? [{ label: t('停止'), icon: "i-lucide-circle-stop", rail: "place", color: "error", disabled: locked,
      onSelect: () => act("change_member", { member_id: member.id, name: member.name, action: "interrupt" }) }] : []),
  ], [{ label: external_of(member).pending ? t('移除席位') : t('撤销授权'), icon: "i-lucide-ban", rail: "removal", color: "error", disabled: locked || external_of(member).ended, onSelect: () => revoke?.(member) }]].filter((group) => group.length);
}
