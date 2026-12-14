<script setup>
/** Clone a Git repository into a new project folder. Shows the repository, the project's folder name on disk and the full
 * target path before cloning; an administrator may change the parent folder, a hosted account only names the project inside
 * its own space. No `<form>`, so it can sit inside another form: Enter clones and never submits the outer one.
 * Emits `cloned` with the created project; a result that arrives after `reset()` (dialog closed or reopened) is dropped. */
import { computed, inject, ref } from "vue";
import { t } from "./i18n.js";

// `pick(start)` resolves to a chosen parent folder, or "" when cancelled; without it the location cannot be changed.
const props = defineProps({ pick: { type: Function, default: null } });
const emit = defineEmits(["cloned"]);
const { view, bridge } = inject("discussion");
const restricted = computed(() => view.value.launch.projects_restricted === true);
const draft = ref({ url: "", name: "", named: false, parent: "", saving: false });
let request = 0;

const url_valid = computed(() => /^https:\/\/[^\s/]+\/\S+$/i.test(draft.value.url.trim()));
const parent = computed(() => draft.value.parent || view.value.launch.clone_root || "");
const separator = computed(() => (parent.value.includes("\\") || /^[a-z]:/i.test(parent.value) ? "\\" : "/"));
const target = computed(() => {
  const name = draft.value.name.trim() || t("项目名称");
  if (restricted.value) return `${t("我的项目")} / ${name}`;
  return parent.value ? `${bridge.display_path(parent.value).replace(/[\\/]+$/, "")}${separator.value}${name}` : name;
});

/** The repository's last path segment, without `.git`, names the project until the user edits the name. */
function type_url(url) {
  draft.value.url = url;
  if (!draft.value.named) draft.value.name = String(url).trim().replace(/[?#].*$/, "").replace(/[\\/]+$/, "").replace(/\.git$/i, "").split("/").filter(Boolean).at(-1) || "";
}
const picking = ref(false);
async function change_parent() {
  picking.value = true;
  try {
    const path = await props.pick(parent.value);
    if (path) draft.value.parent = path;
  } catch (failure) { bridge.notify("error", failure.message); } finally { picking.value = false; }
}
async function clone() {
  const { url, name, saving } = draft.value;
  if (saving || !url_valid.value || !name.trim()) return;
  const mine = ++request;
  draft.value.saving = true;
  try {
    const project = await bridge.create_launch_project(name.trim(), url.trim(), restricted.value ? "" : draft.value.parent);
    if (mine !== request) return;
    draft.value = { url: "", name: "", named: false, parent: draft.value.parent, saving: false };
    emit("cloned", project);
  } catch (failure) {
    // The inputs stay for a retry; a form already reset still hears about the failure.
    bridge.notify("error", failure.message);
  } finally { if (mine === request) draft.value.saving = false; }
}
/** Start over; a clone still running then only refreshes the project list. */
function reset() {
  request++;
  draft.value = { url: "", name: "", named: false, parent: "", saving: false };
}
defineExpose({ reset, busy: computed(() => draft.value.saving) });
const enter = (event) => { if (!event.isComposing) clone(); };
</script>

<template>
  <div class="git-clone">
    <label class="git-clone-row">
      <span class="git-clone-label">{{ t("仓库地址") }}</span>
      <UInput :model-value="draft.url" :placeholder="t('例如 https://github.com/owner/repo.git')" class="w-full" autocomplete="off" spellcheck="false" :disabled="draft.saving"
        @update:model-value="type_url" @keydown.enter.prevent="enter" />
    </label>
    <label class="git-clone-row">
      <span class="git-clone-label">{{ t("项目名称") }}</span>
      <UInput v-model="draft.name" :placeholder="t('磁盘上的文件夹名')" :maxlength="80" class="w-full" :disabled="draft.saving"
        @update:model-value="draft.named = true" @keydown.enter.prevent="enter" />
    </label>
    <div class="git-clone-row">
      <span class="git-clone-label">{{ t("克隆到") }}</span>
      <div class="git-clone-target">
        <UPopover :content="{ align: 'start', sideOffset: 6, collisionPadding: 12 }">
          <button type="button" class="git-clone-preview">
            <code :class="{ 'is-path': !restricted }"><bdi>{{ target }}</bdi></code>
          </button>
          <template #content>
            <code class="git-clone-full-path"><bdi>{{ target }}</bdi></code>
          </template>
        </UPopover>
        <UButton v-if="!restricted && props.pick" :label="t('更改')" color="neutral" variant="ghost" size="xs" :loading="picking" :disabled="draft.saving" @click="change_parent" />
      </div>
    </div>
    <div class="git-clone-foot">
      <p v-if="draft.url.trim() && !url_valid" class="git-clone-note is-warning">{{ t("请填写以 https:// 开头的仓库地址") }}</p>
      <p v-else class="git-clone-note">{{ t("仅支持无需登录的 HTTPS 仓库地址") }}</p>
      <UButton :label="draft.saving ? t('正在克隆…') : t('克隆')" icon="i-lucide-git-branch-plus" color="primary" class="git-clone-button" :loading="draft.saving"
        :disabled="!url_valid || !draft.name.trim()" @click="clone" />
    </div>
  </div>
</template>

<style scoped>
.git-clone { display: flex; flex-direction: column; gap: 8px; }
.git-clone-row { display: grid; grid-template-columns: 64px minmax(0, 1fr); align-items: center; gap: 10px; }
.git-clone-label { color: var(--ui-text-muted); font-size: 12px; }
.git-clone-target { display: flex; align-items: center; gap: 6px; min-width: 0; min-height: 32px; padding: 0 4px 0 10px; border: 1px dashed var(--ui-border); border-radius: 6px; }
.git-clone-preview { flex: 1; min-width: 0; min-height: 30px; cursor: pointer; }
.git-clone-full-path { display: block; max-width: min(420px, 100vw - 32px); max-height: 40dvh; overflow: auto; padding: 12px; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; font-size: 12px; }
.git-clone-target code { display: block; overflow: hidden; color: var(--ui-text-highlighted); font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px;
  white-space: nowrap; text-overflow: ellipsis; text-align: left; }
/* A long path keeps its end in view: the project name matters more than the drive. */
.git-clone-target code.is-path { direction: rtl; }
.git-clone-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-top: 2px; }
.git-clone-note { margin: 0; color: var(--ui-text-dimmed); font-size: 12px; }
.git-clone-note.is-warning { color: var(--ui-warning); }
.git-clone-button { flex: none; justify-content: center; width: 120px; height: 34px; white-space: nowrap; }
@media (max-width: 600px) {
  .git-clone-row { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .git-clone-foot { flex-direction: column; align-items: stretch; }
  .git-clone-button { width: 100%; height: 40px; }
}
</style>
