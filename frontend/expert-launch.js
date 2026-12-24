/**
 * Handing an expert from the 专家 page to the new-room panel (用它开房间): the page names the preset here and asks the
 * workspace to open the panel; the panel adds it once it is open (CreateDiscussion.vue) and clears the name.
 */
import { ref } from "vue";

/** The roster key of the preset to add when the new-room panel opens next ("preset:<name>"), or "". */
export const pending_room_expert = ref("");

/** Open the new-room panel with this global preset already added. */
export function open_room_with_expert(name) {
  pending_room_expert.value = `preset:${name}`;
  document.dispatchEvent(new CustomEvent("discuss:create-room"));
}
