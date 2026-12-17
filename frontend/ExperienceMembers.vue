<script>
// Keep the configured platforms and fixed rules across visits to the same computer and account.
let cache;
</script>

<script setup>
/** Account prompts for members: the shared one plus one card per platform that has a prompt. Room card prompts are separate. */
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowReactive, watch } from "vue";
import { AI_PLATFORMS } from "../runner/adapters/profiles.mjs";
import { t } from "./i18n.js";
import { prompts, prompts_error, save_member_prompt } from "./system-prompts-store.js";

const props = defineProps({ focus: String, add: String, headTarget: String });
const emit = defineEmits(["focused", "options", "outline"]);
const { bridge, view } = inject("discussion");
const PROGRAM = "program", MAX_LENGTH = 4000, HIGHLIGHT_MS = 2000;
const scope = view.value.file_cache_scope;
if (!cache || cache.scope !== scope) cache = { scope, platforms: null, fixed: new Map() };
const drafts = ref({}), pending = ref({}), highlighted = ref(""), expanded = ref({});
const configured = ref(cache.platforms);
const fixed = shallowReactive(cache.fixed);
const platform_label = name => name === "Custom" ? t("自定义 API") : bridge.platform_identity(name)?.label || name;
const label_of = key => key === PROGRAM ? t("所有成员") : platform_label(key);
const saved = key => (key === PROGRAM ? prompts.value?.program : prompts.value?.platforms?.[key]) || "";
const active = computed(() => configured.value ?? AI_PLATFORMS.filter(name => bridge.platform_configured(name)));
const loading = computed(() => !prompts.value && !prompts_error.value);
// Cards on the page are exactly the prompts that exist (plus one being written), so the count in the header matches.
const groups = computed(() => [PROGRAM, ...AI_PLATFORMS.filter(name => saved(name) || name in drafts.value || pending.value[name])]);
// The experience page lists the groups in its outline: `{ id, label }`, the id being the group's element.
watch(groups, keys => emit("outline", keys.map(key => ({ id: "experience-member-" + key, label: label_of(key) }))), { immediate: true });
// Platforms without a prompt yet, the ones set up on this computer first.
const addable = computed(() => {
  if (loading.value) return [];
  const open = key => !saved(key) && !(key in drafts.value) && !pending.value[key];
  return [[PROGRAM].filter(open), active.value.filter(open), AI_PLATFORMS.filter(name => !active.value.includes(name) && open(name))];
});
const add_count = computed(() => addable.value.flat().length);
const add_items = computed(() => addable.value.filter(keys => keys.length)
  .map(keys => keys.map(key => ({ label: label_of(key), onSelect: () => start(key) }))));

let active_page = true;
const current_page = () => active_page && scope === view.value.file_cache_scope;
onBeforeUnmount(() => { active_page = false; });

/** Learn which member platforms this computer can run; the parent also needs the host options. */
async function read_options() {
  try {
    const result = await bridge.read_prompt_preview();
    if (!current_page()) return;
    const options = result.options || [];
    emit("options", options);
    configured.value = cache.platforms = options.filter(item => item.role === "member").map(item => item.platform);
  } catch (error) {
    if (current_page() && !configured.value) bridge.notify("error", error.message);
  }
}
read_options();

/** Built-in rules differ by software, so they are read for one platform when its card opens them. */
async function toggle_fixed(key) {
  expanded.value[key] = !expanded.value[key];
  if (!expanded.value[key] || fixed.has(key)) return;
  try {
    const result = await bridge.read_prompt_preview({ role: "member", platform: key });
    if (!current_page()) return;
    fixed.set(key, (result.segments || []).filter(item => item.kind === "fixed_rule"));
  } catch (error) {
    if (current_page()) { expanded.value[key] = false; bridge.notify("error", error.message); }
  }
}

async function start(key) {
  if (!current_page()) return;
  drafts.value[key] = saved(key);
  await nextTick();
  if (!current_page()) return;
  const card = document.getElementById("experience-member-" + key);
  card?.scrollIntoView({ block: "nearest" });
  card?.querySelector("textarea")?.focus();
}

async function save(key, text) {
  if (!current_page()) return;
  pending.value[key] = true;
  const draft = drafts.value[key];
  delete drafts.value[key];
  const ok = await save_member_prompt(bridge, key, text.trim());
  if (!current_page()) return;
  delete pending.value[key];
  if (!ok && draft !== undefined) drafts.value[key] = draft;
}

function menu(key) {
  return [[{ label: t("编辑"), icon: "i-lucide-pencil", onSelect: () => start(key) },
    { label: t("清空"), icon: "i-lucide-eraser", color: "error", onSelect: () => save(key, "") }]];
}

async function focus_group(key) {
  await nextTick();
  if (!current_page()) return;
  document.getElementById("experience-member-" + key)?.scrollIntoView({ block: "center" });
  highlighted.value = key;
  setTimeout(() => { if (highlighted.value === key) highlighted.value = ""; }, HIGHLIGHT_MS);
  emit("focused");
}
if (props.add) start(props.add);
else if (props.focus) focus_group(props.focus);
</script>

<template>
  <section class="experience-section member-prompts">
    <Teleport defer :to="headTarget || 'body'" :disabled="!headTarget">
      <UDropdownMenu :items="add_items" :disabled="!add_count" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
        <UButton icon="i-lucide-plus" :label="t('添加')" size="sm" class="channel-primary-button justify-self-end" :disabled="!add_count" :title="add_count ? undefined : t('都已添加')" />
      </UDropdownMenu>
    </Teleport>
    <article v-if="prompts?.managed" class="experience-group experience-row">
      <div class="experience-row-main">
        <span class="experience-tag">{{ t("管理员") }}</span>
        <p class="experience-text">{{ prompts.managed }}</p>
      </div>
    </article>
    <div v-for="key in groups" :id="'experience-member-' + key" :key="key" class="experience-group" tabindex="-1">
      <div class="experience-row" :class="{ 'is-highlighted': highlighted === key }">
        <div class="experience-row-main">
          <div class="member-prompt-head">
            <h2 class="experience-tag is-accent" :title="key === PROGRAM ? undefined : t('发给用它的成员，包括主持人')">
              {{ key === PROGRAM ? t("所有成员共用") : t("{platform} 平台专属", { platform: label_of(key) }) }}
            </h2>
            <span v-if="key !== PROGRAM && configured && !configured.includes(key)" class="experience-tag" :title="t('此平台未配置，仅显示已保存的提示。')">{{ t("未配置") }}</span>
          </div>
          <form v-if="key in drafts" class="experience-editor" @submit.prevent="save(key, drafts[key])">
            <textarea v-model="drafts[key]" class="experience-field" rows="5" :maxlength="MAX_LENGTH" :aria-label="label_of(key)" />
            <div class="experience-actions">
              <UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="drafts[key].trim() === saved(key)" />
              <UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="delete drafts[key]" />
            </div>
          </form>
          <USkeleton v-else-if="loading" class="h-5 w-2/3" />
          <p v-else-if="saved(key)" class="experience-text">{{ saved(key) }}</p>
          <span v-else class="experience-meta">{{ t("未设置") }}</span>
        </div>
        <div v-if="!(key in drafts) && !loading && saved(key)" class="experience-row-tools">
          <UDropdownMenu :items="menu(key)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
            <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :disabled="pending[key]" :aria-label="t('更多操作')" :title="t('更多操作')" />
          </UDropdownMenu>
        </div>
      </div>
      <template v-if="key !== PROGRAM && active.includes(key)">
        <button type="button" class="experience-row experience-fixed-head" :aria-expanded="!!expanded[key]" @click="toggle_fixed(key)">
          <span>{{ fixed.has(key) ? t("固定规则 · 只读 {count} 条", { count: fixed.get(key).length }) : t("固定规则 · 只读") }}</span>
          <UIcon name="i-lucide-chevron-down" class="experience-fixed-chevron" :class="{ 'is-up': expanded[key] }" />
        </button>
        <template v-if="expanded[key]">
          <p v-if="!fixed.has(key)" class="experience-row experience-meta">{{ t("读取中…") }}</p>
          <p v-for="rule in fixed.get(key) || []" :key="rule.locator.rule_id" class="experience-row experience-text">{{ rule.text }}</p>
        </template>
      </template>
    </div>
    <p class="experience-meta">{{ t("单个成员的专属提示词在房间的成员卡片中查看。工作流提示另算。") }}</p>
  </section>
</template>

<style scoped>
.member-prompts { grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; }
.member-prompt-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.experience-editor { width: 100%; min-width: 0; }
</style>
