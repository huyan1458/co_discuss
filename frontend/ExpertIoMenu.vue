<script setup>
/**
 * 导入导出专家 (2026-11-22), shared by the new-room panel's member picker and the 专家 page: one menu that imports an
 * expert (.md, zip or folder) into the current project or the global presets and exports any listed preset. An import
 * that meets an existing preset or this computer's own knowledge waits beside the menu while the user decides.
 *
 * Props: `roots` (writable project roots `{ id, name }`, the first one offered as 导入到当前项目), `projectPresets`
 * (project presets to offer for export), `globalOnly` (offer only the global presets: the 专家 page lists no project).
 * Emits: `imported` (the saved preset, once an import went through).
 */
import { computed, inject, ref } from "vue";
import { download_expert, expert_files_from_folder, expert_files_from_md, expert_files_from_zip } from "./workflow-files.js";
import { t } from "./i18n.js";

const props = defineProps({
  roots: { type: Array, default: () => [] },
  projectPresets: { type: Array, default: () => [] },
  globalOnly: Boolean,
});
const emit = defineEmits(["imported"]);
const { view, bridge } = inject("discussion");

const inputs = { md: ref(null), zip: ref(null), folder: ref(null) };
const pending = ref(null);
const target = ref({ scope: "global", project_id: "" });
function trigger(kind, next) {
  target.value = next || { scope: "global", project_id: "" };
  inputs[kind].value?.click();
}
const import_rows = (next) => [
  { label: t("导入专家（.md）"), icon: "i-lucide-file-text", onSelect: () => trigger("md", next) },
  { label: t("导入专家（压缩包）"), icon: "i-lucide-file-archive", onSelect: () => trigger("zip", next) },
  { label: t("导入专家（文件夹）"), icon: "i-lucide-folder-input", onSelect: () => trigger("folder", next) },
];
const items = computed(() => {
  const roots = props.globalOnly ? [] : props.roots;
  const global = { scope: "global", project_id: "" };
  const import_groups = roots.length
    ? [
      [{ type: "label", label: t("导入到当前项目（{name}）", { name: roots[0].name }) }, ...import_rows({ scope: "project", project_id: roots[0].id })],
      [{ type: "label", label: t("导入到全局") }, ...import_rows(global)],
    ]
    : [import_rows(global)];
  const project_exports = (props.globalOnly ? [] : props.projectPresets).map((preset) => ({
    label: t("导出「{value1}」（项目）", { value1: preset.label || preset.name }),
    icon: "i-lucide-download",
    onSelect: () => export_preset(preset),
  }));
  const global_exports = (view.value ? bridge.expert_presets() : []).map((preset) => ({
    label: t("导出「{value1}」", { value1: preset.label || preset.name }),
    icon: "i-lucide-download",
    onSelect: () => export_preset(preset),
  }));
  return [...import_groups, project_exports, global_exports].filter((group) => group.length);
});

async function export_preset(preset) {
  const is_project = preset?.scope === "project";
  const cwd = view.value.launch.workspace?.cwd || "";
  try {
    download_expert(await bridge.local_request("workflows", {
      action: "export-expert",
      preset: preset.name,
      scope: is_project ? "project" : "global",
      ...(is_project && preset.project_id ? { project_id: preset.project_id } : {}),
      ...(is_project && cwd ? { cwd } : {}),
    }));
  }
  catch (error) { bridge.notify("error", error.message); }
}

/** Read the chosen files, then import; a conflict stays open for the user to choose. */
async function read(kind, event) {
  const list = [...event.target.files || []];
  event.target.value = "";
  if (!list.length) return;
  const chosen = target.value;
  const cwd = view.value.launch.workspace?.cwd || "";
  try {
    const files = kind === "md" ? await expert_files_from_md(list[0]) : kind === "zip" ? await expert_files_from_zip(list[0]) : await expert_files_from_folder(list);
    await import_files({
      files,
      scope: chosen.scope || "global",
      ...(chosen.scope === "project" && chosen.project_id ? { project_id: chosen.project_id } : {}),
      ...(chosen.scope === "project" && cwd ? { cwd } : {}),
      ...(chosen.scope === "project" && view.value.launch.workspace?.extra_directories?.length ? { extra_directories: view.value.launch.workspace.extra_directories } : {}),
    });
  } catch (error) { bridge.notify("error", error.message); }
}

async function import_files(input) {
  try {
    const result = await bridge.import_expert(input);
    const notes = [t("已导入专家「{value1}」", { value1: result.preset.label || result.preset.name })];
    if (result.ignored?.length) notes.push(t("已忽略：{value1}", { value1: result.ignored.join("、") }));
    // Imported either way; until fixed, the preset's chip is greyed (software) or its card is marked (model).
    if (result.needs_platform) notes.push(t("本机未配置它的软件，点它的按钮去配置后才能加入"));
    else if (result.unknown_model) notes.push(t("本机这个软件没有模型 {value1}，加入后在卡片背面改成列表里的模型并“更新预设”", { value1: result.unknown_model }));
    bridge.notify(result.ignored?.length || result.needs_platform || result.unknown_model ? "warning" : "info", notes.join("；"));
    pending.value = result.knowledge === "kept" ? { input, kind: "knowledge", name: result.preset.name } : null;
    emit("imported", { scope: input.scope || "global", ...result.preset });
  } catch (error) {
    if (error.code === "expert_preset_exists") pending.value = { input, kind: "preset", message: error.message };
    else { pending.value = null; bridge.notify("error", error.message); }
  }
}
</script>

<template>
  <div class="expert-io">
    <UDropdownMenu :items="items" :ui="{ content: 'channel-menu' }"><slot><UButton :label="t('导入导出专家')" icon="i-lucide-arrow-down-up" size="xs" color="neutral" variant="ghost" /></slot></UDropdownMenu>
    <input :ref="inputs.md" type="file" accept=".md,text/markdown" hidden @change="read('md', $event)" />
    <input :ref="inputs.zip" type="file" accept=".zip,application/zip" hidden @change="read('zip', $event)" />
    <input :ref="inputs.folder" type="file" webkitdirectory hidden @change="read('folder', $event)" />
    <div v-if="pending" class="expert-io-conflict" role="alert">
      <span>{{ pending.kind === 'preset' ? pending.message : t('本机已有这位专家的知识库，已保留本机的') }}</span>
      <UButton v-if="pending.kind === 'preset'" :label="t('覆盖')" size="xs" color="error" variant="soft" @click="import_files({ ...pending.input, overwrite_preset: true })" />
      <UButton v-else :label="t('用导入的替换（原来的会备份）')" size="xs" color="warning" variant="soft" @click="import_files({ ...pending.input, overwrite_preset: true, replace_knowledge: true })" />
      <UButton :label="pending.kind === 'preset' ? t('取消') : t('保留本机的')" size="xs" color="neutral" variant="ghost" @click="pending = null" />
    </div>
  </div>
</template>

<style scoped>
.expert-io { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.expert-io-conflict { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 13px; color: var(--ui-text-muted); }
</style>
