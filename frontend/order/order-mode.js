/**
 * Visitor mode of the site's own page (B2 §0.6): the page opened at `/o/<computer>/<token>` is the room interface
 * itself, its reads answered from the visitor session (guest-room.js) the way a share page answers from what it carries.
 * web/app.js reads `window.discuss_order`; the Vue parts import `order_mode`. Elsewhere it is null.
 */
import { computed, ref, watch } from "vue";
import { create_order_session, normal_code, read_address, take_code_fragment } from "./order-session.js";
import { guest_answer } from "./guest-room.js";

const ORDER_PATH = /^\/o\//;

function start(address) {
  const session = create_order_session(address, { prefill: take_code_fragment() });
  const ready = session.start();
  // Before a code is accepted (and while the service is first read, or the link is broken) the page is the entry page
  // alone, without the room shell (B2 §0.6a item 3); App.vue swaps between the two.
  const started = ref(false);
  ready.finally(() => { started.value = true; });
  const gated = computed(() => session.link.invalid || !started.value || !session.code.value);
  // Anything shown changed: web/app.js reads the room list and the open room again.
  const changed = () => document.dispatchEvent(new Event("discuss:order-changed"));
  watch([session.rooms, session.details, session.job, () => session.link.paused, () => session.link.unlisted, () => session.link.online], changed);
  // A link pasted into this tab that differs only in `#code=` does not reload the page by itself: open it again so the
  // new code waits for "开始" the way a fresh link does. The code already in use only leaves the address; other fragment
  // changes are not ours.
  window.addEventListener("hashchange", () => {
    const params = new URLSearchParams(location.hash.slice(1));
    if (!params.has("code")) return;
    if (normal_code(params.get("code")) === session.code.value) take_code_fragment();
    else session.reopen();
  });
  window.discuss_order = { ready, answer: (path) => guest_answer(session, path), first_room: () => session.rooms.value[0]?.id || "",
    title: () => session.job.value?.title || "" };
  return { session, ready, started, gated };
}

/** The visitor session of this page, or null when this is not a visitor page. */
export const order_mode = typeof location !== "undefined" && ORDER_PATH.test(location.pathname) ? start(read_address()) : null;
