<script setup>
import { icon_url } from "./icon-url.js";
/**
 * A listed expert to be borrowed with a code (invite dialog), on the shared turning frame (FlipCard.vue): it opens on
 * the back to paste the service link and the personal code, and to choose what the expert may see; the front sums it up.
 * The dialog's 邀请 borrows (`room-invite` with `service`): reserve, connect, check in.
 * `draft` holds `{ service, code, level, directories }`; reading opens all of `paths` (the room's project directories).
 */
import { computed, ref, useId, watch } from "vue";
import FlipCard from "./FlipCard.vue";
import { LEVELS, READ_EXCLUDED, full_text, parse_hire_text } from "./external-members.js";
import { locale, t } from "./i18n.js";

const emit = defineEmits(["remove"]);
const draft = defineModel("draft", { type: Object, required: true });
// `preview`: what the lender says the code borrows (`{ expert: { name, model, minutes }, full?, retry_after_sec? }`), null before.
const props = defineProps({ paths: { type: Array, default: () => [] }, preview: { type: Object, default: null } });
const text = ref(draft.value.text || "");
// Borrowed experts are for discussing unless the owner opens the project (#34493).
const level = ref(draft.value.level || "discuss");
const paths = computed(() => props.paths.filter(Boolean));
const parsed = computed(() => parse_hire_text(text.value));
watch([text, level, paths], () => {
  draft.value = { text: text.value, ...parsed.value, level: level.value, directories: [...paths.value] };
}, { immediate: true });
const shown_level = computed(() => level.value === "read" && !paths.value.length ? "discuss" : level.value);
const leaf = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path;
const host = computed(() => { try { return new URL(parsed.value.service).host; } catch { return ""; } });
const facts = computed(() => [
  props.preview ? props.preview.full ? { label: t("状态"), value: full_text(props.preview.retry_after_sec), tone: "danger", wrap: true }
    : { label: t("状态"), value: t("可借用，待确认"), tone: "ready", dot: true }
  : parsed.value.service && parsed.value.code ? { label: t("状态"), value: t("待借用"), tone: "warn", dot: true }
    : { label: t("状态"), value: t("待粘贴使用码"), tone: "danger" },
  ...props.preview ? [
    { label: t("专家"), value: props.preview.expert.name || "—" },
    { label: t("模型"), value: props.preview.expert.model || "—" },
    { label: t("时长"), value: t("{count} 分钟", { count: props.preview.expert.minutes }) },
  ] : [],
  { label: t("服务"), value: host.value || "—" },
  // With a preview the expert stands for the code; the code's tail shows only before it.
  ...props.preview ? [] : [{ label: t("码"), value: parsed.value.code ? `…${parsed.value.code.slice(-4)}` : "—" }],
  { label: t("开放"), value: LEVELS.find((option) => option.value === shown_level.value)?.label },
  ...shown_level.value === "read" ? [{ label: t("目录"), value: paths.value.map(leaf).join("、") }] : [],
]);
let saved = null;
function restore() { if (saved) { text.value = saved.text; level.value = saved.level; } }
const uid = useId();
// A preview is read on the front: the card turns to it as soon as it arrives (#34524 item 1).
const card = ref(null);
watch(() => props.preview, (preview) => { if (preview) card.value?.show_front(); });
</script>

<template>
  <FlipCard ref="card" :label="t('用使用码借用专家')" :title="t('使用码')" :subtitle="t('凭服务链接和使用码借用别人上架的专家')" :icon="icon_url('/icons/external-expert.svg')"
    :facts="facts" :style="locale === 'en' ? { '--flip-label': '5em' } : undefined" start-back @remove="emit('remove')" @open="saved = { text, level }" @cancel="restore">
    <template #back>
      <label class="expert-card-field is-top">
        <span :title="t('服务链接和使用码，可以是一整串，也可以分开粘贴')">{{ t("粘贴") }}</span>
        <UTextarea v-model="text" size="xs" :rows="3" autoresize :maxrows="4" :placeholder="t('服务链接和使用码')" />
      </label>
      <p v-if="text.trim() && !(parsed.service && parsed.code)" class="expert-card-empty">{{ !parsed.service ? t("没找到服务链接") : t("没找到使用码") }}</p>
      <div class="expert-card-field">
        <span :id="`${uid}-level`" :title="t('对方能看到')">{{ t("开放") }}</span>
        <div class="expert-card-modes" role="radiogroup" :aria-labelledby="`${uid}-level`">
          <button v-for="option in LEVELS" :key="option.value" type="button" role="radio" :title="option.description" :aria-checked="level === option.value" @click="level = option.value">{{ option.label }}</button>
        </div>
      </div>
      <p v-if="level === 'read'" class="expert-card-hint">{{ paths.length ? READ_EXCLUDED : t("还没有选项目目录，只能选“房间消息”。") }}</p>
      <p class="expert-card-warning" role="note"><UIcon name="i-lucide-triangle-alert" />{{ t("专家在上架方电脑上运行，消息会发给它") }}</p>
    </template>
  </FlipCard>
</template>
