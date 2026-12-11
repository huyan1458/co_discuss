/**
 * Order links (B2 §10): a room opened for outside orders through one public link and the usage codes handed out for it.
 * Everything lives on the computer (runner/order_links.mjs); the page reaches it with the local commands of §10.5
 * (`order-link-*`, `order-key-*`, `order-list|view|decide`), which a paired device sends through the relay as any other
 * local command. Reads are cached here so the left column and the "接单" management dialog show the last answer at once
 * and refresh quietly (Design_UI设计说明.md principle 12).
 */
import { reactive } from "vue";

export const order_links_state = reactive({
  /** Every link not revoked, newest first; null until first read. */
  links: null,
  /** room id -> whether the room registered on this computer has a workflow enabled; null until first read. */
  rooms: null,
  /** room id -> the last pre-check answer: { checks, revision, defaults }. */
  checks: {},
  /** Every code of every link, as last listed; null until first read. */
  codes: null,
  /** Every order of every link, as last listed; null until first read. */
  orders: null,
});

/** One local order command for a room; the website (or the relay, for a paired device) adds the owner's credential. */
export function order_command(bridge, action, room_id, payload = {}) {
  return bridge.local_request(action, { ...(room_id ? { room_id } : {}), ...payload });
}

/** Replace or add one link in the shared list (a revoked one leaves it). */
export function keep_link(link) {
  if (!link) return;
  const others = (order_links_state.links || []).filter((item) => item.link_id !== link.link_id);
  order_links_state.links = link.state === "revoked" ? others : [link, ...others];
}

let listing = null;
/** Read every open link again; one read at a time, later callers share it. */
export function load_order_links(bridge) {
  listing ||= order_command(bridge, "order-link-list", "", {}).then((result) => {
    order_links_state.links = (result.links || []).filter((link) => link.state !== "revoked");
    if (result.rooms) order_links_state.rooms = Object.fromEntries(result.rooms.map((room) => [room.room_id, Boolean(room.workflow)]));
    return order_links_state.links;
  }).finally(() => { listing = null; });
  return listing;
}

/** The open link of one room, if any. */
export const room_link = (room_id) => (order_links_state.links || []).find((link) => link.room_id === room_id) || null;

/** Read a room's pre-checks: { ready, checks: [{ item, ok, problems: [{ rule, card?, member?, message? }] }], revision, link? }. */
export async function check_order_link(bridge, room_id) {
  const result = await order_command(bridge, "order-link-check", room_id);
  order_links_state.checks[room_id] = result;
  return result;
}

/** Read the codes and the orders of every link (no `link_id`: the owner's lists of all of them). */
export async function load_order_detail(bridge) {
  const [codes, orders] = await Promise.all([order_command(bridge, "order-key-list", ""), order_command(bridge, "order-list", "")]);
  order_links_state.codes = codes.codes || [];
  order_links_state.orders = orders.orders || [];
}

/**
 * What an order waits for from the owner (`waiting`: the input to take or not, or the result to release or send back),
 * on its current turn (`turn`), with the decisions it takes; null when nothing waits.
 */
export const DECISIONS = { input: ["accept", "decline"], result: ["release", "return"] };
export const waiting_decisions = (order, turn) => order.waiting && turn.seq === order.turn ? DECISIONS[order.waiting] || null : null;
