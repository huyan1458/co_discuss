<script setup>
/**
 * 任务交接 (#42822): defaults to generating a HANDOFF.md attachment and system handover card while keeping the host and
 * veteran members on their original sessions. A low-weight toggle switches to the legacy batch handover view (换一批接手,
 * #40449, #40468) that starts blank sessions. Both modes render at once from the room snapshot and read GET /handover
 * in the background for the revision and live preview; a 409 keeps every choice, rereads and asks again.
 * Props: `preselect`, member names checked when switching to the legacy batch view (the rail's multi-select).
 */
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import { t } from "./i18n.js";
import { external_of } from "./external-members.js";
import { busy, member_model_settings, ordered_roster_platforms, pick_member_model, access_choices, MAX_LABEL } from "./member-actions.js";
import ModelEffortPicker from "./ModelEffortPicker.vue";
import { handover_blocked } from "./handover.js";

const open = defineModel("open", { type: Boolean, default: false });
const props = defineProps({ preselect: { type: Array, default: () => [] } });
const { view, bridge } = inject("discussion");
const NOTE_MAX = 500;

const room = computed(() => view.value.room || {});
const mode = ref("doc");
const rows = ref([]);
const doc_rows = ref([]);
const host_key = ref("");
const note = ref("");
const ask_host = ref(true);
const preview = ref(null);
const preview_state = ref("idle");
const preview_open = ref(false);
const editing = ref("");
const sending = ref(false);
let submission_id = "";
let doc_submission_id = "";
let added = 0;
let read_token = 0;
let preview_timer = 0;

function clear_preview_timer() {
  if (!preview_timer) return;
  clearTimeout(preview_timer);
  preview_timer = 0;
}
onBeforeUnmount(clear_preview_timer);

/** Why this computer cannot hand over now; the entry buttons show the same reason. */
const blocked_reason = computed(() => handover_blocked(view.value));
const can_keep = member => !external_of(member) && Boolean(bridge.platform_of(member.name));

function member_row(member, checked) {
  const { draft } = member_model_settings(member, view.value, bridge);
  return { key: `m:${member.id}`, member_id: member.id, name: member.name, platform: bridge.platform_of(member.name),
    checked: checked && can_keep(member), keepable: can_keep(member), busy: busy(member), observer: Boolean(member.observer),
    runner: member.access === "runner", profile: draft ? { ...draft } : null, description: room.value.descriptions?.[member.name] || "" };
}

function doc_member_row(member) {
  const is_host = member.role === "host";
  return {
    key: `d:${member.id}`,
    member_id: member.id,
    name: member.name,
    platform: bridge.platform_of(member.name),
    is_host,
    external: external_of(member),
    busy: busy(member),
    observer: Boolean(member.observer),
    runner: member.access === "runner",
    selected: false,
    action: "away",
  };
}

/** Fill both views from the snapshot only when the dialog opens, so a live update never undoes a choice. */
function reset() {
  const members = (room.value.free?.members || []).filter(member => member.status === "active");
  const picked = new Set(props.preselect);
  mode.value = "doc";
  doc_rows.value = members.map(member => doc_member_row(member));
  rows.value = members.map(member => member_row(member, picked.size ? picked.has(member.name) : true));
  const host = members.find(member => member.role === "host");
  host_key.value = host ? `m:${host.id}` : "";
  ensure_host();
  note.value = "";
  ask_host.value = Boolean(host && host.access === "runner");
  editing.value = "";
  preview_open.value = false;
  submission_id = `handover-${crypto.randomUUID()}`;
  doc_submission_id = `handover-doc-${crypto.randomUUID()}`;
}

/** The crown follows the first checked row the computer can wake once its holder is unchecked (#40449 §二.2). */
function ensure_host() {
  const current = rows.value.find(row => row.key === host_key.value);
  if (current?.checked && current.runner !== false) return;
  host_key.value = rows.value.find(row => row.checked && row.runner !== false && !row.observer)?.key || "";
}

const active_host = computed(() => (room.value?.free?.members || []).find(member => member.role === "host" && member.status === "active") || null);
const active_host_name = computed(() => active_host.value ? bridge.display_name(active_host.value.name) : "");
const host_can_analyze = computed(() => Boolean(active_host.value && active_host.value.access === "runner"));

const doc_away_ids = computed(() => doc_rows.value.filter(row => row.selected && !row.is_host && row.action === "away").map(row => row.member_id));
const doc_remove_ids = computed(() => doc_rows.value.filter(row => row.selected && !row.is_host && row.action === "remove").map(row => row.member_id));
const doc_kept_count = computed(() => doc_rows.value.filter(row => row.is_host || !row.selected).length);
const doc_out_count = computed(() => doc_away_ids.value.length + doc_remove_ids.value.length);
const doc_stopping = computed(() => doc_rows.value.filter(row => row.selected && !row.is_host && row.busy).length);

const kept = computed(() => rows.value.filter(row => row.checked));
const host_row = computed(() => kept.value.find(row => row.key === host_key.value) || null);
const original_host = computed(() => active_host.value);

async function load_preview(quiet = false) {
  clear_preview_timer();
  const id = room.value.id, token = ++read_token;
  if (!id) return;
  if (!quiet || !preview.value) preview_state.value = "loading";
  const trimmed_note = note.value.trim().slice(0, NOTE_MAX);
  let path = "";
  if (mode.value === "doc") {
    const params = new URLSearchParams();
    if (doc_away_ids.value.length) params.set("away_ids", doc_away_ids.value.join(","));
    if (doc_remove_ids.value.length) params.set("remove_ids", doc_remove_ids.value.join(","));
    if (trimmed_note) params.set("owner_note", trimmed_note);
    const qs = params.toString();
    path = `/api/rooms/${encodeURIComponent(id)}/handover/doc${qs ? `?${qs}` : ""}`;
  } else {
    const params = new URLSearchParams({ new_count: String(kept.value.length) });
    if (trimmed_note) params.set("owner_note", trimmed_note);
    path = `/api/rooms/${encodeURIComponent(id)}/handover?${params}`;
  }
  try {
    const result = await bridge.request(path);
    if (token !== read_token) return;
    preview.value = result;
    preview_state.value = "ready";
  } catch (error) {
    if (token !== read_token) return;
    // A failed quiet refresh keeps what is shown.
    preview_state.value = preview.value ? "ready" : "error";
    if (preview.value && !quiet) bridge.notify("error", error.message);
  }
}

function schedule_preview() {
  if (!open.value) return;
  clear_preview_timer();
  preview_timer = setTimeout(() => {
    preview_timer = 0;
    void load_preview(true);
  }, 240);
}

watch(open, (value) => {
  clear_preview_timer();
  if (!value) return;
  preview.value = null;
  reset();
  void load_preview();
});
watch([mode, () => doc_away_ids.value.join(","), () => doc_remove_ids.value.join(","), () => kept.value.length, () => note.value.trim().slice(0, NOTE_MAX)], () => {
  if (open.value) schedule_preview();
});
watch(() => room.value?.id, () => { open.value = false; });

const host_moved = computed(() => original_host.value && host_row.value && host_row.value.member_id !== original_host.value.id);
const stopping = computed(() => rows.value.filter(row => row.member_id && row.busy).length);
const queued = computed(() => Number(preview.value?.queued_count) || 0);
const blockers = computed(() => (preview.value?.blockers || []).map(item => typeof item === "string" ? item : item?.text || item?.message || "").filter(Boolean));

const out_action_items = computed(() => [
  { label: t("离开（保留会话）"), value: "away" },
  { label: t("移除出房间"), value: "remove" },
]);

/** Platforms this computer has set up, for 添加专家. */
const platforms = computed(() => {
  const saved = view.value.launch?.saved_profiles || {};
  return ordered_roster_platforms(Object.keys(saved).filter(name => saved[name]?.adapter), view.value.launch?.roster_order || []);
});
const add_items = computed(() => platforms.value.map(platform => ({
  label: bridge.platform_identity(platform)?.label || platform, icon: undefined,
  onSelect: () => add_row(platform),
})));

function add_row(platform) {
  const saved = view.value.launch?.saved_profiles?.[platform] || {};
  const key = `n:${++added}`;
  rows.value.push({ key, name: platform, platform, checked: true, keepable: true, busy: false, observer: false, runner: true, added: true,
    profile: { ...saved, model: saved.model || "", effort: saved.effort || "" }, description: "" });
  ensure_host();
}

function remove_row(row) {
  rows.value = rows.value.filter(item => item !== row);
  ensure_host();
}

function toggle(row, value) {
  if (!row.keepable) return;
  row.checked = value;
  if (!value && editing.value === row.key) editing.value = "";
  ensure_host();
}

function toggle_doc_row(row, value) {
  if (row.is_host) return;
  row.selected = Boolean(value);
}

function crown(row) {
  if (row.checked && row.runner !== false && !row.observer) host_key.value = row.key;
}

const row_label = row => row.added ? (bridge.platform_identity(row.platform)?.label || row.platform) : bridge.display_name(row.name);
const row_summary = (row) => {
  if (!row.profile) return row.runner ? t("沿用当前设置") : t("在它自己的会话里设置");
  const access = access_choices(row.profile.adapter).find(option => option.base === (row.profile.project_access || "read") && !option.ask);
  return [row.profile.model || t("默认模型"), row.profile.effort || t("默认强度"), access ? t(access.label) : ""].filter(Boolean).join(" · ");
};
const access_items = row => access_choices(row.profile?.adapter, "", "", { ask: false })
  .map(option => ({ label: t(option.label), value: option.base, disabled: option.disabled }));

function set_model(row, value) {
  row.profile = pick_member_model(row.name, row.profile, value, view.value.launch, bridge);
}

/** Kept members take a new name with the next free number (#40468 默认项 1); added ones are named by the site. */
function next_label(row, taken) {
  if (row.added) return "";
  const base = bridge.display_name(row.name);
  let number = 2, label;
  do {
    const suffix = ` ${number++}`;
    label = [...base].slice(0, MAX_LABEL - suffix.length).join("") + suffix;
  } while (taken.has(label));
  taken.add(label);
  return label;
}

const doc_confirm_reason = computed(() => {
  if (blocked_reason.value) return blocked_reason.value;
  if (preview_state.value !== "ready" || !preview.value?.revision) return t("正在读取交接预览…");
  return "";
});

const batch_confirm_reason = computed(() => {
  if (blocked_reason.value) return blocked_reason.value;
  if (!kept.value.length) return t("至少勾选或添加一位专家");
  if (!host_row.value) return t("至少保留或添加一位由本机唤醒的主持人");
  if (preview_state.value !== "ready" || !preview.value?.revision) return t("正在读取交接预览…");
  return "";
});

const confirm_reason = computed(() => mode.value === "doc" ? doc_confirm_reason.value : batch_confirm_reason.value);

async function confirm_doc() {
  if (doc_confirm_reason.value || sending.value) return;
  sending.value = true;
  const plan = {
    revision: preview.value.revision,
    submission_id: doc_submission_id,
    owner_note: note.value.trim().slice(0, NOTE_MAX),
    away_ids: doc_away_ids.value,
    remove_ids: doc_remove_ids.value,
    ask_host: host_can_analyze.value && ask_host.value,
  };
  try {
    const result = await bridge.handover_room_doc(plan);
    open.value = false;
    bridge.notify("info", result?.message_id
      ? t("已生成交接文档 HANDOFF.md，交接卡片 #{id}", { id: result.message_id })
      : t("已生成交接文档 HANDOFF.md"));
  } catch (error) {
    if (error?.status === 409) {
      await load_preview(true);
      bridge.notify("warning", t("房间状态刚有变化，已刷新最新进度，请再次确认交接"));
    } else bridge.notify("error", error?.message || t("生成交接文档失败"));
  } finally { sending.value = false; }
}

async function confirm_batch() {
  if (batch_confirm_reason.value || sending.value) return;
  sending.value = true;
  const taken = new Set((room.value.members || []).flatMap(member => [member.name, bridge.display_name(member.name)]));
  const plan = {
    revision: preview.value.revision, submission_id,
    retire_ids: rows.value.filter(row => row.member_id && row.keepable).map(row => row.member_id),
    host_key: host_key.value, owner_note: note.value.trim().slice(0, NOTE_MAX),
    rows: kept.value.map(row => ({ key: row.key, platform: row.platform, label: next_label(row, taken), description: row.description,
      ...(row.member_id ? { from_member_id: row.member_id } : {}), profile: row.profile })),
  };
  try {
    const result = await bridge.handover_room(plan);
    open.value = false;
    bridge.notify("info", result?.message_id
      ? t("已换新一批专家接手，交接卡片 #{id}", { id: result.message_id })
      : t("已换新一批专家接手"));
  } catch (error) {
    if (error?.status === 409) {
      // Keep every choice and the note; the same submission is retried once the owner confirms again.
      await load_preview(true);
      bridge.notify("warning", t("房间状态刚有变化，已刷新最新进度，请再次确认交接"));
    } else bridge.notify("error", error?.message || t("本机启动请求失败"));
  } finally { sending.value = false; }
}

function confirm() {
  return mode.value === "doc" ? confirm_doc() : confirm_batch();
}
</script>

<template>
  <UModal :open="open" :title="mode === 'doc' ? t('生成交接文档（HANDOFF.md）') : t('任务交接')" :dismissible="!sending" :close="!sending"
    :content="{ onInteractOutside: event => event.preventDefault() }" :ui="{ content: 'glass-panel studio-modal handover-modal', body: 'dialog-body' }"
    @update:open="value => { if (!sending) open = value; }">
    <template #body>
      <div class="handover-body">
        <template v-if="mode === 'doc'">
          <header class="handover-intro">
            <strong v-if="active_host_name">{{ t("交接文档将由当前主持人 {name} 总结并补充任务与调度分析（如需更换，先用现有成员皇冠调整主持人）", { name: active_host_name }) }}</strong>
            <strong v-else>{{ t("当前没有在场主持人，将只生成 HANDOFF.md 初稿。") }}</strong>
            <p>{{ t("核心专家与主持人保留原会话不断上下文；文档保存为房间附件并显示在消息区，之后邀请的新专家首轮会自动收到最新 HANDOFF.md 引用。") }}</p>
          </header>

          <div class="handover-section-label">
            <span>{{ t("可选：移出不重要的执行专家（默认全部保留原会话）") }}</span>
            <small>{{ t("保留 {kept} 人 · 移出 {out} 人", { kept: doc_kept_count, out: doc_out_count }) }}</small>
          </div>
          <ul class="handover-list" role="list">
            <li v-for="row in doc_rows" :key="row.key" class="handover-row" :class="{ 'is-off': row.selected && !row.is_host, 'is-host-row': row.is_host }">
              <div class="handover-line">
                <UCheckbox :model-value="row.selected" :disabled="row.is_host || sending"
                  :aria-label="row.is_host ? t('{name} 是主持人，不能移出', { name: row_label(row) }) : t('移出 {name}', { name: row_label(row) })"
                  @update:model-value="toggle_doc_row(row, $event)" />
                <UAvatar :src="bridge.identities[row.name]?.icon || bridge.platform_identity(row.platform)?.icon" :text="bridge.identities[row.name]?.initials" :alt="row_label(row)" size="xs" class="channel-avatar" :class="bridge.identities[row.name]?.style" />
                <span class="handover-name"><bdi dir="auto">{{ row_label(row) }}</bdi></span>
                <span v-if="row.is_host" class="handover-crown is-host" :title="t('主持人 · 保留原会话')">
                  <UIcon name="i-lucide-crown" />
                </span>
                <span class="handover-flags">
                  <UBadge v-if="row.is_host" size="xs" color="warning" variant="soft">{{ t("主持人 · 保留原会话") }}</UBadge>
                  <UBadge v-if="row.selected && row.busy" size="xs" color="warning" variant="soft">{{ t("执行中，移出将停止") }}</UBadge>
                  <UBadge v-if="row.external && !row.is_host" size="xs" color="neutral" variant="soft">{{ t("外部专家") }}</UBadge>
                </span>
                <USelect v-if="row.selected && !row.is_host" v-model="row.action" :items="out_action_items" value-key="value" size="xs" class="handover-out-select" :disabled="sending" :aria-label="t('{name} 的移出方式', { name: row_label(row) })" />
              </div>
            </li>
          </ul>

          <label class="handover-ask-host">
            <UCheckbox v-model="ask_host" :disabled="!host_can_analyze || sending" :aria-label="t('让当前主持人分析房间任务与调度工作')" />
            <span>{{ t("让当前主持人分析房间任务与调度工作") }}</span>
            <small v-if="!host_can_analyze" class="handover-hint">{{ t("需在场且由本机唤醒的主持人") }}</small>
          </label>
        </template>

        <template v-else>
          <header class="handover-intro">
            <strong>{{ t("勾选要开新会话接班的专家（取消勾选移入“已离开”）") }}</strong>
            <p>{{ t("保留勾选将用新空白会话接替；取消勾选将移入“已离开”，历史发言保留。新团队靠交接卡片和房间记录接上进度。") }}</p>
          </header>

          <ul class="handover-list" role="list">
            <li v-for="row in rows" :key="row.key" class="handover-row" :class="{ 'is-off': !row.checked, 'is-disabled': !row.keepable }">
              <div class="handover-line">
                <UCheckbox :model-value="row.checked" :disabled="!row.keepable || sending" :aria-label="t('让 {name} 开新会话接班', { name: row_label(row) })" @update:model-value="toggle(row, $event)" />
                <UAvatar :src="bridge.identities[row.name]?.icon || bridge.platform_identity(row.platform)?.icon" :text="bridge.identities[row.name]?.initials" :alt="row_label(row)" size="xs" class="channel-avatar" :class="bridge.identities[row.name]?.style" />
                <span class="handover-name"><bdi dir="auto">{{ row_label(row) }}</bdi><small v-if="row.added">{{ t("新专家") }}</small></span>
                <button type="button" class="handover-crown" :class="{ 'is-host': row.key === host_key && row.checked }" :disabled="!row.checked || row.runner === false || row.observer || sending"
                  :title="row.key === host_key && row.checked ? t('主持人') : t('设为主持人')" :aria-pressed="row.key === host_key && row.checked" :aria-label="t('设 {name} 为主持人', { name: row_label(row) })" @click="crown(row)">
                  <UIcon name="i-lucide-crown" />
                </button>
                <span class="handover-flags">
                  <UBadge v-if="row.busy" size="xs" color="warning" variant="soft">{{ t("执行中，交接将停止") }}</UBadge>
                  <UBadge v-if="!row.keepable" size="xs" color="neutral" variant="soft" :title="t('外部专家在自己的电脑上，不能由本机开新会话；保持原席位')">{{ t("外部专家，保持原席位") }}</UBadge>
                </span>
                <UButton v-if="row.added" icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :aria-label="t('移除这一行')" :disabled="sending" @click="remove_row(row)" />
              </div>
              <div class="handover-settings">
                <button v-if="row.keepable && row.checked" type="button" class="handover-summary" :aria-expanded="editing === row.key" :disabled="!row.profile || sending" :title="t('改新会话的模型、强度与项目权限')" @click="editing = editing === row.key ? '' : row.key">
                  <span>{{ row_summary(row) }}</span><UIcon v-if="row.profile" name="i-lucide-chevron-down" />
                </button>
                <span v-else class="handover-summary is-static"><span>{{ row_summary(row) }}</span></span>
                <div v-if="row.keepable && row.checked && editing === row.key && row.profile" class="handover-editor expert-card-fields">
                  <ModelEffortPicker :name="row.name" :profile="row.profile" hide-speed @model="set_model(row, $event)" @effort="row.profile.effort = $event" @reset="row.profile = { ...row.profile, model: '', effort: '' }" />
                  <div class="expert-card-field">
                    <span>{{ t("项目权限") }}</span>
                    <USelect :model-value="row.profile.project_access || 'read'" :items="access_items(row)" value-key="value" size="xs" class="w-full" :aria-label="t('{name} 的项目权限', { name: row_label(row) })" @update:model-value="row.profile.project_access = $event" />
                  </div>
                </div>
              </div>
            </li>
          </ul>

          <div class="handover-add">
            <UDropdownMenu :items="add_items" :disabled="!add_items.length || sending">
              <UButton icon="i-lucide-plus" :label="t('添加专家')" size="sm" color="neutral" variant="outline" :disabled="!add_items.length || sending" :title="add_items.length ? undefined : t('本机还没有配置可用的软件')" />
            </UDropdownMenu>
            <span v-if="host_moved" class="handover-hint" role="status">{{ t("主持人将移交 {name}", { name: row_label(host_row) }) }}</span>
          </div>
        </template>

        <label class="handover-note">
          <span>{{ mode === "doc" ? t("补充嘱咐（可选）") : t("给新团队的嘱咐（可选）") }}</span>
          <UTextarea v-model="note" :rows="2" :maxlength="NOTE_MAX" autoresize :disabled="sending" :placeholder="t('例如：刚否决了方案 A，接下来只改适配层，别动后端表…')" class="w-full" />
          <small>{{ note.length }} / {{ NOTE_MAX }}</small>
        </label>

        <section class="handover-preview" :aria-busy="preview_state === 'loading'">
          <div class="handover-preview-head">
            <UIcon name="i-lucide-file-text" />
            <span v-if="preview_state === 'ready'">{{ mode === "doc"
              ? t("HANDOFF.md 初稿 {chars} 字 · 简报截止 #{until}", { chars: (preview.card_chars || 0).toLocaleString(), until: preview.state_until || preview.cutoff_id || "—" })
              : t("交接卡片 {chars} 字 · 简报截止 #{until} · 待移交 {count} 条", { chars: (preview.card_chars || 0).toLocaleString(), until: preview.state_until || preview.cutoff_id || "—", count: queued }) }}</span>
            <span v-else-if="preview_state === 'error'">{{ t("未能读取交接预览") }}</span>
            <span v-else>{{ t("正在读取交接预览…") }}</span>
            <button v-if="preview_state === 'error'" type="button" class="subtle-link" @click="load_preview()">{{ t("重试") }}</button>
            <button v-else type="button" class="handover-preview-toggle" :aria-expanded="preview_open" :disabled="preview_state !== 'ready' || !preview?.card_text" @click="preview_open = !preview_open">{{ preview_open ? t("收起") : t("预览内容") }}<UIcon name="i-lucide-chevron-down" class="handover-chevron" /></button>
          </div>
          <div v-if="preview_open && preview?.card_text" class="handover-preview-body markdown-body" v-html="bridge.render_room_markdown(preview.card_text)"></div>
        </section>

        <ul v-if="blockers.length && mode === 'batch'" class="handover-blockers">
          <li v-for="item in blockers" :key="item">{{ item }}</li>
        </ul>

        <footer class="handover-footer">
          <div class="handover-footer-meta">
            <button type="button" class="subtle-link handover-mode-switch" :disabled="sending" @click="mode = mode === 'doc' ? 'batch' : 'doc'">
              {{ mode === "doc" ? t("切换为全员重开空白会话") : t("返回生成交接文档") }}
            </button>
            <span v-if="confirm_reason" class="handover-impact">{{ confirm_reason }}</span>
            <span v-else-if="mode === 'doc' && doc_stopping" class="handover-impact">{{ t("将停止所选移出成员的 {n} 个进行中执行", { n: doc_stopping }) }}</span>
            <span v-else-if="mode === 'batch' && (stopping || queued)" class="handover-impact">{{ t("将停止 {n} 个进行中的执行，{m} 条待处理消息移交新主持人", { n: stopping, m: queued }) }}</span>
          </div>
          <UButton color="neutral" variant="ghost" :disabled="sending" :label="t('取消')" @click="open = false" />
          <UButton color="primary" :loading="sending" :disabled="Boolean(confirm_reason) || sending" :label="mode === 'doc' ? t('生成交接文档') : t('确认换批')" @click="confirm" />
        </footer>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.handover-body { display: grid; gap: 14px; min-width: 0; }
.handover-intro p { margin: 4px 0 0; color: var(--ui-text-muted); font-size: 13px; line-height: 20px; }
.handover-section-label { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--ui-text-muted); }
.handover-section-label small { color: var(--ui-text-dimmed); font-size: 12px; font-variant-numeric: tabular-nums; }
.handover-list { display: grid; gap: 6px; max-height: min(46vh, 420px); overflow-y: auto; margin: 0; padding: 0; list-style: none; }
.handover-row { display: grid; gap: 6px; padding: 8px 10px; border: 1px solid var(--ui-border); border-radius: 8px; background: var(--ui-bg); }
.handover-row.is-off { background: color-mix(in srgb, var(--ui-bg-muted) 55%, transparent); }
.handover-row.is-off .handover-name { color: var(--ui-text-muted); }
.handover-row.is-disabled { opacity: .75; }
.handover-row.is-host-row { border-color: color-mix(in srgb, var(--ui-warning) 35%, var(--ui-border)); }
.handover-line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-height: 28px; }
.handover-name { display: inline-flex; align-items: baseline; gap: 6px; min-width: 0; flex: 1 1 120px; overflow: hidden; color: var(--ui-text-highlighted); font-weight: 600; }
.handover-name bdi { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.handover-name small { color: var(--ui-text-dimmed); font-weight: 400; font-size: 11px; }
.handover-crown { display: inline-grid; place-items: center; inline-size: 28px; block-size: 28px; border-radius: 6px; color: var(--ui-text-dimmed); }
.handover-crown:not(:disabled):hover { background: var(--ui-bg-elevated); color: var(--ui-text); }
.handover-crown.is-host { color: var(--ui-warning); }
.handover-crown:disabled { cursor: default; opacity: .45; }
.handover-flags { display: inline-flex; flex-wrap: wrap; gap: 4px; }
.handover-out-select { min-width: 132px; }
.handover-ask-host { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; color: var(--ui-text); cursor: pointer; }
.handover-settings { display: grid; gap: 8px; padding-inline-start: 28px; }
.handover-summary { display: inline-flex; align-items: center; gap: 4px; justify-self: start; max-width: 100%; min-height: 18px; color: var(--ui-text-muted); font-size: 12px; line-height: 18px; }
.handover-summary.is-static { color: var(--ui-text-dimmed); }
.handover-summary span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.handover-summary:not(:disabled):hover { color: var(--ui-text); }
.handover-editor { display: grid; gap: 8px; padding: 8px; border-radius: 6px; background: var(--ui-bg-elevated); }
.handover-add { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.handover-hint { color: var(--ui-text-muted); font-size: 12px; }
.handover-note { display: grid; gap: 4px; font-size: 13px; }
.handover-note small { justify-self: end; color: var(--ui-text-dimmed); font-size: 11px; }
.handover-preview { border: 1px dashed var(--ui-border-accented); border-radius: 8px; }
.handover-preview-head { display: flex; align-items: center; gap: 8px; inline-size: 100%; min-height: 36px; padding: 6px 10px; color: var(--ui-text-muted); font-size: 12px; text-align: start; }
.handover-preview-head > span { flex: 1; min-width: 0; }
.handover-preview-toggle { display: inline-flex; align-items: center; gap: 2px; color: var(--ui-text-muted); }
.handover-preview-toggle:not(:disabled):hover { color: var(--ui-text); }
.handover-preview-toggle:disabled { opacity: .5; cursor: default; }
.handover-preview-toggle[aria-expanded="true"] .handover-chevron { transform: rotate(180deg); }
.handover-preview-body { max-height: 260px; overflow-y: auto; padding: 4px 12px 10px; border-top: 1px dashed var(--ui-border); font-size: 13px; }
.handover-blockers { margin: 0; padding: 8px 12px 8px 26px; border-inline-start: 3px solid var(--ui-warning); background: var(--ui-bg-elevated); border-radius: 4px; font-size: 12px; list-style: disc; }
.handover-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px; }
.handover-footer-meta { display: grid; gap: 2px; flex: 1 1 200px; min-width: 0; justify-items: start; }
.handover-mode-switch { padding: 0; font-size: 12px; color: var(--ui-text-dimmed); }
.handover-mode-switch:hover:not(:disabled) { color: var(--ui-text); }
.handover-impact { color: var(--ui-text-muted); font-size: 12px; line-height: 18px; }
@media (max-width: 700px) {
  .handover-settings { padding-inline-start: 0; }
  .handover-list { max-height: 42vh; }
  .handover-out-select { min-width: 118px; }
}
</style>
