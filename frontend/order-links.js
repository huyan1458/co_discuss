/**
 * Services (B2 §10, §0 "上架流程与交付方式"): a room template and a workflow listed for outside orders through one
 * public link, and the access codes handed out for it.
 * Everything lives on the computer (runner/order_links.mjs); the page reaches it with the local commands of §10.5
 * (`order-link-*`, `order-key-*`, `order-room-list`), which a paired device sends through the relay as any other
 * local command. Reads are cached here so the left column and the "已上架" management dialog show the last answer at once
 * and refresh quietly (Design_UI设计说明.md principle 12).
 */
import { reactive } from "vue";

export const order_links_state = reactive({
  /** Every link not revoked, newest first; null until first read. */
  links: null,
  /** Every code of every link, as last listed; null until first read. */
  codes: null,
  /** Every service room the codes opened (B2 §0.4), as last listed; null until first read. */
  rooms: null,
});

/** One local order command (for a room when `room_id` is given); the website (or the relay, for a paired device) adds the owner's credential. */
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
    return order_links_state.links;
  }).finally(() => { listing = null; });
  return listing;
}

/** Read the codes and the rooms of every link (no `link_id`: the owner's lists of all of them). */
export async function load_order_detail(bridge) {
  const [codes, rooms] = await Promise.all([order_command(bridge, "order-key-list", ""), order_command(bridge, "order-room-list", "")]);
  order_links_state.codes = codes.codes || [];
  order_links_state.rooms = rooms.rooms || [];
}
