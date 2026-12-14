<script>
// Keep generated text across visits to the same computer and account.
let cache;
</script>

<script setup>
/** Account prompts for a member on the selected platform. Room card prompts are separate. */
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowReactive, watch } from "vue";
import { AI_PLATFORMS } from "../runner/adapters/profiles.mjs";
import { t } from "./i18n.js";
import { prompts, prompts_error, save_member_prompt } from "./system-prompts-store.js";

const props = defineProps({ focus: String, add: String, headTarget: String });
const emit = defineEmits(["focused", "options"]);
const { bridge, view } = inject("discussion");
const PROGRAM = "program", MAX_LENGTH = 4000, HIGHLIGHT_MS = 2000;
const scope = view.value.file_cache_scope;
if (!cache || cache.scope !== scope) cache = { scope, platforms: null, selected: "", results: new Map() };
const jump = props.add || props.focus;
const selected = ref(jump && jump !== PROGRAM ? jump : cache.selected);
const drafts = ref({}), pending = ref({}), highlighted = ref(""), expanded = ref({});
const configured = ref(cache.platforms);
const platform_label = name => name === "Custom" ? t("自定义 API") : bridge.platform_identity(name)?.label || name;
const label_of = key => key === PROGRAM ? t("所有成员") : platform_label(key);
const saved = key => (key === PROGRAM ? prompts.value?.program : prompts.value?.platforms?.[key]) || "";
// Keep previously written prompts editable even after the platform is disconnected.
const active = computed(() => configured.value ?? AI_PLATFORMS.filter(name => bridge.platform_configured(name)));
const platforms = computed(() => [...new Set([...active.value, ...AI_PLATFORMS.filter(name => saved(name) || name === selected.value)])]);
const platform = computed(() => selected.value || platforms.value[0] || "");
const groups = computed(() => [PROGRAM, platform.value].filter(Boolean));
const writing = computed(() => groups.value.some(key => pending.value[key]));
const revision = computed(() => JSON.stringify(groups.value.map(saved)));
const results = shallowReactive(cache.results);
const current = computed(() => active.value.includes(platform.value) && results.get(platform.value));
const preview = computed(() => current.value?.revision === revision.value ? current.value.segments : null);
const loading = computed(() => !prompts.value && !prompts_error.value && !preview.value);
const managed = computed(() => {
  if (current.value) return current.value.segments.find(item => item.kind === "managed");
  if (active.value.includes(platform.value) && prompts.value?.managed === cache.managed?.text) return cache.managed;
});
const fixed = computed(() => current.value?.segments?.filter(item => item.kind === "fixed_rule") || []);
const segment = key => preview.value?.find(item => key === PROGRAM ? item.kind === "program" :
  item.kind === "platform" && key === platform.value);
const text_of = key => pending.value[key] ? saved(key) : segment(key)?.text ?? saved(key);

let request = 0, active_page = true;
const current_page = () => active_page && scope === view.value.file_cache_scope;
onBeforeUnmount(() => { active_page = false; });
async function refresh() {
  const mine = ++request, name = platform.value;
  if (!current_page() || writing.value) return;
  try {
    // The service lists valid member targets. Its default may be a host, whose text must never appear here.
    const target = active.value.includes(name) ? { role: "member", platform: name } : undefined;
    let result;
    try {
      result = await bridge.read_prompt_preview(target);
    } catch (error) {
      // A previously selected platform may no longer be configured.
      if (!target || mine !== request || !current_page()) throw error;
      result = await bridge.read_prompt_preview();
      if (result.options.some(item => item.role === "member" && item.platform === name)) throw error;
    }
    if (mine !== request || !current_page()) return;
    const options = result.options || [];
    emit("options", options);
    configured.value = cache.platforms = options.filter(item => item.role === "member").map(item => item.platform);
    if (name !== platform.value || !configured.value.includes(name)) return;
    if (result.target?.role !== "member" || result.target.platform !== name) {
      if (!target) refresh();
      return;
    }
    cache.selected = selected.value = name;
    cache.managed = result.segments.find(item => item.kind === "managed");
    results.set(name, { revision: revision.value, segments: result.segments });
  } catch (error) {
    if (mine === request && current_page() && !preview.value) bridge.notify("error", error.message);
  }
}
watch([platform, revision, writing], refresh, { immediate: true });

const addable = computed(() => loading.value ? [] : [PROGRAM, ...active.value].filter(key => !text_of(key) && !(key in drafts.value) && !pending.value[key]));
const add_items = computed(() => [addable.value.map(key => ({ label: label_of(key), onSelect: () => start(key) }))]);

async function start(key) {
  if (!current_page()) return;
  if (key !== PROGRAM) selected.value = key;
  drafts.value[key] = text_of(key);
  await nextTick();
  if (!current_page()) return;
  document.getElementById("experience-member-" + key)?.querySelector("textarea")?.focus();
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
      <UDropdownMenu :items="add_items" :disabled="!addable.length" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
        <UButton icon="i-lucide-plus" :label="t('添加')" size="sm" class="channel-primary-button" :disabled="!addable.length" :title="addable.length ? undefined : t('都已添加')" />
      </UDropdownMenu>
    </Teleport>
    <label class="member-platform">
      {{ t("成员平台") }}
      <select class="experience-field" :value="platform" :disabled="!platforms.length" @change="selected = $event.target.value">
        <option v-if="!platforms.length" value="">{{ t("尚未配置平台") }}</option>
        <option v-for="name in platforms" :key="name" :value="name">{{ platform_label(name) }}</option>
      </select>
    </label>
    <p v-if="platform && configured && !configured.includes(platform)" class="experience-meta">{{ t("此平台未配置，仅显示已保存的提示。") }}</p>
    <article v-if="managed" class="experience-group experience-row">
      <div class="experience-row-main">
        <span class="experience-tag">{{ managed.label }}</span>
        <p class="experience-text">{{ managed.text }}</p>
      </div>
    </article>
    <div v-for="key in groups" :id="'experience-member-' + key" :key="key" class="experience-group experience-row"
      :class="{ 'is-highlighted': highlighted === key }" tabindex="-1">
      <div class="experience-row-main">
        <h2 class="experience-tag is-accent" :title="key === 'program' ? undefined : t('发给用它的成员，包括主持人')">
          {{ key === 'program' ? t("所有成员共用") : t("{platform} 平台专属", { platform: label_of(key) }) }}
        </h2>
        <form v-if="key in drafts" class="experience-editor" @submit.prevent="save(key, drafts[key])">
          <textarea v-model="drafts[key]" class="experience-field" rows="5" :maxlength="MAX_LENGTH" :aria-label="label_of(key)" />
          <div class="experience-actions">
            <UButton type="submit" size="sm" variant="soft" :label="t('保存')" :disabled="drafts[key].trim() === text_of(key)" />
            <UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="delete drafts[key]" />
          </div>
        </form>
        <USkeleton v-else-if="loading" class="h-5 w-2/3" />
        <template v-else>
          <span v-if="preview && !segment(key) && saved(key)" class="experience-meta">{{ t("已保存，当前平台未使用这段提示。") }}</span>
          <p v-if="text_of(key)" class="experience-text">{{ text_of(key) }}</p>
          <span v-else class="experience-meta">{{ t("未设置") }}</span>
        </template>
      </div>
      <div v-if="!(key in drafts) && !loading" class="experience-row-tools">
        <UDropdownMenu v-if="text_of(key)" :items="menu(key)" :content="{ align: 'end', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
          <UButton icon="i-lucide-ellipsis" size="xs" color="neutral" variant="ghost" :disabled="pending[key]" :aria-label="t('更多操作')" :title="t('更多操作')" />
        </UDropdownMenu>
        <UButton v-else icon="i-lucide-plus" size="xs" color="neutral" variant="ghost" :label="t('添加')" :disabled="pending[key]" @click="start(key)" />
      </div>
    </div>
    <div v-if="fixed.length" class="experience-group">
      <button type="button" class="experience-row experience-fixed-head" :aria-expanded="!!expanded[platform]" @click="expanded[platform] = !expanded[platform]">
        <span>{{ t("固定规则 · 只读 {count} 条", { count: fixed.length }) }}</span>
        <UIcon name="i-lucide-chevron-down" class="experience-fixed-chevron" :class="{ 'is-up': expanded[platform] }" />
      </button>
      <template v-if="expanded[platform]">
        <p v-for="rule in fixed" :key="rule.locator.rule_id" class="experience-row experience-text">{{ rule.text }}</p>
      </template>
    </div>
    <p class="experience-meta">{{ t("单个成员的专属提示词在房间的成员卡片中查看。工作流提示另算。") }}</p>
  </section>
</template>

<style scoped>
.member-prompts { grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; }
.member-platform { display: flex; align-items: center; gap: 10px; font-size: 13px; }
.member-platform select { flex: 1; min-width: 0; max-width: 340px; height: 34px; padding: 0 8px; line-height: normal; }
.experience-editor { width: 100%; min-width: 0; }
</style>
