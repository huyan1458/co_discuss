/**
 * Services (B2 §10, §0 "上架流程与交付方式"): a room template and a workflow listed for outside orders through one
 * public link, and the access codes handed out for it.
 * Everything lives on the computer (runner/order_links.mjs); the page reaches it with the local commands of §10.5
 * (`order-link-*`, `order-key-*`, `order-room-list`), which a paired device sends through the relay as any other
 * local command. Reads are cached here so the left column and the services page show the last answer at once
 * and refresh quietly (Design_UI设计说明.md principle 12).
 */
import { reactive } from "vue";
import { locale, t } from "./i18n.js";

/** Copy only card choices. Omitted preset settings follow software defaults, not the last room. */
export function hire_draft(platform, profile, preset, label, provider) {
  // The picker has already checked platform_configured. Keep the key on the computer.
  const use_provider = !profile?.adapter && provider?.base_url;
  if (use_provider) profile = { adapter: "api", base_url: provider.base_url, api_protocol: provider.api_protocol };
  if (!profile?.adapter) return null;
  const choices = preset || profile;
  const default_model = profile.adapter === "api" && provider && profile.base_url === provider.base_url ? provider.models?.[0] : "";
  return {
    ...(use_provider ? profile : {}),
    platform, adapter: profile.adapter, label: preset?.label || preset?.name || label,
    model: choices.model || (profile.adapter === "api" ? profile.model : "") || default_model || "",
    effort: choices.effort || "", service_tier: choices.service_tier || "",
    system_prompt: preset?.system_prompt ?? preset?.prompt ?? "",
  };
}

/** A legacy check without an explicit isolation verdict cannot authorize lending. */
export function hire_isolation(check) {
  const item = check?.checks?.find(entry => entry.item === "isolation");
  const missing = item?.missing ?? item?.problems?.map(problem => problem.rule) ?? [];
  if (!item?.ok && !missing.length) return { ok: false, missing: ["not_verified"] };
  return { ok: item?.ok === true && !missing.length, missing };
}

/** Keep local launch credentials and session settings out of service requests. */
export function hire_member(profile) {
  if (!profile?.adapter) return null;
  const fields = ["platform", "adapter", "model", "effort", "service_tier", "label", "prompt"];
  const member = Object.fromEntries(fields.filter(key => typeof profile[key] === "string").map(key => [key, profile[key]]));
  if (profile.system_prompt) member.prompt = profile.system_prompt;
  return member;
}

/** Old listings may only have the template name. */
export function hire_expert_name(link) {
  const member = link?.member;
  return [member?.label || member?.adapter || link?.template_name || "—", member?.model].filter(Boolean).join(" · ");
}

// The guest and speech settings use the singular “Service”.
export const services_title = locale === "en" ? t("服务列表") : t("服务");

// Why a check failed, one sentence per problem the computer named (runner/order_links.mjs `link_check`).
const CHECK_PROBLEMS = {
  not_found: () => t("找不到这个房间模板"),
  workflow_missing: () => t("还没有选工作流"),
  workflow_off: () => t("这个工作流没有启用"),
  card_unready: (item) => t("卡片「{card}」的成员「{member}」还没配好", item),
  workflow_unreadable: (item) => t("工作流读不出来：{message}", { message: item.message || "" }),
  unassigned: (item) => t("卡片「{card}」还没有指定成员", item),
  member_unfit: (item) => t("卡片「{card}」的成员「{member}」不能进服务房间", item),
  no_host: () => t("模板里没有能当主持人的成员"),
  host_unfit: (item) => t("主持人「{member}」不能进服务房间", item),
  manual: (item) => t("「{member}」是手动接入，服务房间要由本机直接启动", item),
  own_window: (item) => t("「{member}」接的是原窗口，服务房间要由本机直接启动", item),
  project_preset: (item) => t("「{member}」用的是项目预设，服务房间在空目录里跑，用不了", item),
  project_files: (item) => t("「{member}」的软件不能在服务房间的空目录里工作", item),
  subscription_cli: (item) => t("「{member}」的接入方式不能进服务房间", item),
  unavailable: (item) => t("「{member}」现在用不了：{message}", { member: item.member, message: item.message || "" }),
  site_unbound: () => t("这台电脑还没有接入线上站点，对方打不开链接"),
};
export const check_problem_text = (item) => CHECK_PROBLEMS[item.rule]?.(item) || item.message || item.rule;

export const order_links_state = reactive({
  /** Every link not revoked, newest first; null until first read. */
  links: null,
  /** The unlisted links, kept until deleted (owner #31235), newest first; null until first read. */
  unlisted: null,
  /** Every code of every link, as last listed; null until first read. */
  codes: null,
  /** Every service room the codes opened (B2 §0.4), as last listed; null until first read. */
  rooms: null,
});

/** One local order command (for a room when `room_id` is given); the website (or the relay, for a paired device) adds the owner's credential. */
export function order_command(bridge, action, room_id, payload = {}) {
  return bridge.local_request(action, { ...(room_id ? { room_id } : {}), ...payload });
}

/**
 * Replace or add one link in the shared list. A revoked one moves to the unlisted group, and its codes read as no longer
 * valid at once, as the computer lists them (runner/order_links.mjs code_view), without waiting for the next read.
 */
export function keep_link(link) {
  if (!link) return;
  listing = null;
  const others = (order_links_state.links || []).filter((item) => item.link_id !== link.link_id);
  order_links_state.links = link.state === "revoked" ? others : [link, ...others];
  if (link.state !== "revoked") return;
  detail_revision++;
  order_links_state.unlisted = [link, ...(order_links_state.unlisted || []).filter((item) => item.link_id !== link.link_id)];
  if (order_links_state.codes) order_links_state.codes = order_links_state.codes.map((code) => code.link_id === link.link_id && code.state !== "revoked"
    ? { ...code, state: "invalid", reason: "unlisted" } : code);
}

/** Take a deleted link out of every list here, with its codes and their rooms. */
export function drop_link(link_id) {
  listing = null;
  detail_revision++;
  const other = (item) => item.link_id !== link_id;
  if (order_links_state.unlisted) order_links_state.unlisted = order_links_state.unlisted.filter(other);
  if (order_links_state.codes) order_links_state.codes = order_links_state.codes.filter(other);
  if (order_links_state.rooms) order_links_state.rooms = order_links_state.rooms.filter(other);
}

const pending_jev = reactive(new Map());

/** Show an in-flight choice even if a background listing arrives before the save. */
export function hire_jev_mode(link) {
  const settings = link?.hire?.jev;
  return pending_jev.get(link?.link_id) ?? (settings?.enabled === false ? "off" : settings?.block ? "block" : "record");
}

/** Save one service's monitoring mode without replacing unrelated fields or reordering services. */
export async function set_hire_jev(bridge, link_id, mode) {
  if (pending_jev.has(link_id)) return;
  pending_jev.set(link_id, mode);
  try {
    const jev = { enabled: mode !== "off", block: mode === "block" };
    const result = await order_command(bridge, "order-link-jev", "", { link_id, jev });
    listing = null;
    const current = order_links_state.links?.find(item => item.link_id === link_id);
    if (current?.hire) current.hire.jev = result.link.hire.jev;
  } finally {
    pending_jev.delete(link_id);
  }
}

let listing = null;
let detail_revision = 0;
/** Read every open link again; one read at a time, later callers share it. */
export function load_order_links(bridge) {
  if (listing) return listing;
  const request = order_command(bridge, "order-link-list", "", {}).then((result) => {
    if (listing !== request) return order_links_state.links;
    order_links_state.links = (result.links || []).filter((link) => link.state !== "revoked");
    order_links_state.unlisted = (result.links || []).filter((link) => link.state === "revoked");
    return order_links_state.links;
  }).finally(() => { if (listing === request) listing = null; });
  listing = request;
  return listing;
}

/** Read the codes and the rooms of every link (no `link_id`: the owner's lists of all of them). */
export async function load_order_detail(bridge) {
  const revision = ++detail_revision;
  const [codes, rooms] = await Promise.all([order_command(bridge, "order-key-list", ""), order_command(bridge, "order-room-list", "")]);
  if (revision !== detail_revision) return;
  order_links_state.codes = codes.codes || [];
  order_links_state.rooms = rooms.rooms || [];
}

/** A code's state as the owner reads it: a count code with nothing left is spent, though the computer still calls it active. A distribution code has no count (`remaining: null`). */
export function code_state(code) {
  return code.state === "active" && code.mode !== "time" && code.remaining !== null && code.remaining <= 0 ? "spent" : code.state;
}
