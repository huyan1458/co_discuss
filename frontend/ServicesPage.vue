<script setup>
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { t } from "./i18n.js";
import { code_state, drop_link, hire_draft, hire_expert_name, hire_isolation, hire_member, keep_link, load_order_detail, load_order_links, order_command, order_links_state } from "./order-links.js";
import { picker_candidates } from "./workflow-categories.js";
import { use_workflow_library } from "./workflow-library.js";
import ConfirmDialog from "./ConfirmDialog.vue";
import ExpertCard from "./ExpertCard.vue";
import PlatformConfigDialog from "./PlatformConfigDialog.vue";
import RosterAdd from "./RosterAdd.vue";
import LimitPicker, { format_duration } from "./LimitPicker.vue";
import OrderServiceDetail from "./OrderServiceDetail.vue";
import ProjectDirectoryField from "./ProjectDirectoryField.vue";
import RoomTemplateBar from "./RoomTemplateBar.vue";
import WorkflowSelect from "./WorkflowSelect.vue";

const emit = defineEmits(["settings", "watch-room"]);
const { view, bridge } = inject("discussion");

const BRIEF_MAX = 2000;
// Lending one expert into the borrower's room ("进房"): defaults and bounds as the computer applies them (runner/order_links.mjs hire_settings).
const HIRE_LIMITS = [
  { key: "capacity", label: t("同时借出"), unit: t("份"), max: 1000 },
  { key: "minutes", label: t("每份最长"), unit: t("分钟"), max: 1440 },
  { key: "answers", label: t("每份回答"), unit: t("次"), max: 10000 },
];
const HIRE_ROOTS_MAX = 8;
// Only the isolation verdict blocks listing. Some caveats share codes with required checks.
const LENDING_REASONS = {
  unknown_adapter: t("本机不支持所选软件"),
  lockdown_unsupported: t("无法为这次借出单独限制软件权限"),
  no_desktop: t("当前环境没有可用的桌面文件沙箱"),
  bound_session: t("已有会话沿用原权限，请改用新会话"),
  dpapi_current_user: t("Windows 沙箱使用其他系统账号，无法读取当前账号加密保存的房间密钥"),
  shell_not_confined: t("此软件无法将命令限制在允许的范围内"),
  host_context_inherited: t("此软件仍会加载本机个人规则、技能或记忆"),
  not_verified: t("本机尚无当前版本和启动配置通过全部隔离测试的记录"),
  reads_unconfined: t("此软件无法把读取限制在指定目录"),
  writes_unconfined: t("此软件无法把写入限制在临时目录"),
  shell_codiscuss_only: t("此软件仍可运行 codiscuss 命令"),
  shell_not_disabled: t("此软件无法关闭命令行工具"),
  web_no_ssrf_guard: t("此软件联网时无法拦截内网地址"),
  web_uncontrolled: t("此软件无法按开关关闭联网"),
  session_not_isolated: t("此软件无法保证每次借用都用新会话"),
  env_not_whitelisted: t("此软件无法只传白名单环境变量"),
  cleanup_partial: t("借用结束后只能部分清理此软件的会话记录"),
  cleanup_none: t("借用结束后无法清理此软件的会话记录"),
  no_secret_filter: t("此软件无法逐个文件过滤密钥，请勿在资料目录放凭据"),
};
const TIMEOUT_DEFAULT = 30;
const CHECK_DELAY_MS = 400;
const CHECKS = {
  template: { label: t("模板里的成员都能由本机直接启动"), target: "create" },
  workflow: { label: t("工作流已启用，每张卡片的成员都能用"), target: "workflows" },
  site: { label: t("电脑已接入线上站点"), target: "remote" },
};
const CHANNELS = [{ value: "site", label: t("网站"), icon: "i-lucide-globe" },
  { value: "hire", label: t("借出专家"), icon: "i-lucide-log-in" },
  { value: "api", label: t("接口"), icon: "i-lucide-plug", reason: t("还不支持，下一批再做") },
  { value: "bot", label: t("机器人"), icon: "i-lucide-bot", reason: t("还不支持，下一批再做") }];
// Why a check failed, one sentence per problem the computer named (runner/order_links.mjs `link_check`).
const PROBLEMS = {
  not_found: () => t("找不到这个房间模板"),
  workflow_missing: () => t("还没有选工作流"),
  workflow_off: () => t("这个工作流没有启用"),
  card_unready: (item) => t("卡片「{card}」的成员「{member}」还没配好", item),
  workflow_unreadable: (item) => t("工作流读不出来：{message}", { message: item.message || "" }),
  unassigned: (item) => t("卡片「{card}」还没有指定成员", item),
  member_unfit: (item) => t("卡片「{card}」的成员「{member}」不能进服务房间", item),
  no_host: () => t("模板里没有能当主持人的成员"),
  host_unfit: (item) => t("主持人「{member}」不能进服务房间", item),
  manual: (item) => t("「{member}」是手动接入，服务房间要由本机直接启动", item),
  own_window: (item) => t("「{member}」接的是原窗口，服务房间要由本机直接启动", item),
  project_preset: (item) => t("「{member}」用的是项目预设，服务房间在空目录里跑，用不了", item),
  project_files: (item) => t("「{member}」的软件不能在服务房间的空目录里工作", item),
  subscription_cli: (item) => t("「{member}」的接入方式不能进服务房间", item),
  unavailable: (item) => t("「{member}」现在用不了：{message}", { member: item.member, message: item.message || "" }),
  site_unbound: () => t("这台电脑还没有接入线上站点，对方打不开链接"),
};
const problem_text = (item) => PROBLEMS[item.rule]?.(item) || item.message || item.rule;

const current = ref("");
const submitting = ref(false);
const loading = ref(false);
const creating = ref(false);
const service_list = ref(null);
const blank_form = () => ({ title: "", intro: "", contact: "", template_id: "", workflow: null, brief: "", service_note: "", expert: "", member: null, channel: "site", mode: "time",
  timeout_minutes: TIMEOUT_DEFAULT, hire: { capacity: 2, minutes: 60, answers: 30, public_web: false, lender_read_roots: [] } });
const form = ref(blank_form());
const deleting_link = ref(null);

const links = computed(() => order_links_state.links || []);
// Unlisted services fold into one group under the listed ones; deleting one is for good.
const unlisted_links = computed(() => order_links_state.unlisted || []);
const unlisted_open = ref(false);
const codes_of = (link_id) => (order_links_state.codes || []).filter((code) => code.link_id === link_id);
// A card counts usable codes from the codes read here, else the computer's count, and the rooms working or queued now.
const usable_count = (link) => order_links_state.codes ? codes_of(link.link_id).filter((code) => code_state(code) === "active").length : link.codes ?? 0;
const working_count = (link) => (order_links_state.rooms || []).filter((room) => room.link_id === link.link_id && (room.state === "working" || room.state === "queued")).length;
const lent_count = (link) => (link.leases || []).filter((lease) => lease.state === "reserved" || lease.state === "active").length;

const selected = computed(() => links.value.find(item => item.link_id === current.value) || links.value[0]);
const detail_open = ref(false);
function open_service(link) {
  creating.value = false;
  current.value = link.link_id;
  detail_open.value = true;
}
watch(selected, (link) => {
  if (!link) detail_open.value = false;
  current.value = link?.link_id || "";
}, { immediate: true });
// ---- Listing a website or lending one expert ----
const workflow_library = use_workflow_library();
const workflow_candidates = computed(() => picker_candidates(workflow_library.all_list.value
  ? [...workflow_library.all_project.value, ...workflow_library.all_global.value] : workflow_library.global_workflows.value));
const workflow_listed = computed(() => Boolean(workflow_library.all_list.value));
const workflow_open = ref(false);
// Time rows (#31037): a value that opens its wheels in place, one row open at a time; an open wheel settles before sending.
const span_open = ref("");
const span_pickers = {};
const span_text = (minutes) => format_duration(minutes, { days: true });
async function toggle_span(key, event) {
  if (span_open.value) span_pickers[span_open.value]?.settle();
  span_open.value = span_open.value === key ? "" : key;
  if (!span_open.value) return;
  await nextTick();
  event?.target?.closest(".order-span")?.scrollIntoView({ block: "nearest" });
}
function settle_spans() {
  for (const picker of Object.values(span_pickers)) picker?.settle();
}
function choose_workflow(item) {
  form.value.workflow = { id: item.id, scope: item.scope || "global", ...(item.scope === "project" ? { project_id: item.project_id } : {}), label: item.label };
  workflow_open.value = false;
}
// What the check and the listing are made of; the revision binds the two (red line 1).
const setup = computed(() => {
  const { template_id, workflow, brief, channel, mode, timeout_minutes, hire, member, service_note } = form.value;
  if (channel === "hire") return { channel, member: hire_member(member), service_note,
    hire: { ...hire, lender_read_roots: hire.lender_read_roots.map((root) => root.trim()).filter(Boolean) } };
  return { ...(template_id ? { template_id } : {}), workflow: workflow ? { id: workflow.id, scope: workflow.scope, ...(workflow.project_id ? { project_id: workflow.project_id } : {}) } : null,
    brief, channel, delivery: { mode, timeout_minutes } };
});
const hiring = computed(() => form.value.channel === "hire");
const configuring = ref("");
function expert_item(platform, preset) {
  const value = preset ? "preset:" + preset.name : platform;
  const name = preset ? preset.label || preset.name : bridge.default_name(platform);
  return {
    value, name, platform, preset, ...bridge.identities[platform], selected: form.value.expert === value,
    title: preset && (preset.description || t("专家预设")),
    aria_label: preset ? t("添加预设 {name}", { name }) : t("派 {name} 加入", { name }),
    ...(bridge.platform_configured(platform) ? {} : { unconfigured: true, title: t("未配置，点击配置"), aria_label: t("配置 {value1}", { value1: name }) }),
  };
}
const experts = computed(() => view.value && [
  ...Object.keys(bridge.launch_clients).map(platform => expert_item(platform)),
  ...bridge.expert_presets().map(preset => ({ ...expert_item(bridge.platform_of(preset.name), preset), row: t("预设") })),
]);
function choose_expert(value) {
  const item = experts.value.find(option => option.value === value);
  if (!item || form.value.expert === value) return;
  if (item.unconfigured) { configuring.value = item.platform; return; }
  form.value.expert = value;
  const { profiles, api_providers } = view.value.launch;
  form.value.member = hire_draft(item.platform, profiles[item.platform], item.preset, item.name, api_providers?.[item.platform]);
  bridge.load_launch_models(item.platform);
}
const isolation = computed(() => hire_isolation(check.value));
const caveats = computed(() => (check.value?.setup?.guarantees?.caveats || [])
  .filter(code => !isolation.value.missing.includes(code)).map(code => LENDING_REASONS[code] || code));
function set_limit(key, value) {
  const limit = HIRE_LIMITS.find((item) => item.key === key);
  form.value.hire[key] = Math.min(limit.max, Math.max(1, Math.round(Number(value) || 1)));
}
const check = ref(null);
const checking = ref(false);
const checks = computed(() => {
  const rows = (hiring.value ? ["template", "site"] : Object.keys(CHECKS)).map(id => ({
    id, ...CHECKS[id], ...(hiring.value && id === "template" ? { label: t("本机能直接启动这位专家") } : {}),
    ...(check.value?.checks || []).find(item => item.item === id),
  }));
  if (hiring.value) rows.push({ id: "isolation", label: t("借出隔离检查"), ...isolation.value });
  return rows;
});
const ready = computed(() => check.value?.ready && (!hiring.value || isolation.value.ok));
function isolation_hints(id) {
  const members = check.value?.checks?.find(item => item.item === id)?.unisolated || [];
  const global_context = members.flatMap(item => typeof item === "string" ? [item] : item.warnings.includes("global_context") ? [item.member] : []);
  const outside_reads = members.filter(item => item.warnings?.includes("outside_reads")).map(item => item.member);
  return [
    global_context.length && t("无法屏蔽本机全局指令、记忆或技能的成员：{members}", { members: global_context.join(", ") }),
    outside_reads.length && t("无法限制读取房间目录外文件的成员：{members}", { members: outside_reads.join(", ") }),
  ].filter(Boolean);
}
const create_reason = computed(() => hiring.value && !setup.value.member ? t("请先选择一位专家")
  : !form.value.title.trim() && hiring.value ? t("请填写服务名称")
  : !form.value.title.trim() && !form.value.workflow ? t("没选工作流时要填名称")
  : checking.value || !check.value ? t("正在检查…")
  : hiring.value && !isolation.value.ok ? t("隔离检查未通过") : !ready.value ? t("先完成未通过的检查") : "");
let check_timer = null, check_serial = 0;
/** Check the setup as it is now; a later edit makes an earlier answer stale, so only the latest is kept. */
async function run_check() {
  const serial = ++check_serial;
  checking.value = true;
  try {
    const result = await order_command(bridge, "order-link-check", "", setup.value);
    if (serial === check_serial) check.value = result;
  } catch (failure) { if (serial === check_serial) { check.value = null; bridge.notify("error", failure.message); } }
  finally { if (serial === check_serial) checking.value = false; }
}
watch([creating, setup], ([, next], [, previous]) => {
  check_serial++;
  clearTimeout(check_timer);
  if (!creating.value) return;
  if (next.channel !== previous?.channel || next.member?.platform !== previous?.member?.platform || next.member?.adapter !== previous?.member?.adapter) check.value = null;
  if (hiring.value && !next.member) { checking.value = false; return; }
  checking.value = true;
  if (!check.value) run_check();
  else check_timer = setTimeout(run_check, CHECK_DELAY_MS);
});
function start_creating() {
  creating.value = true;
  form.value = blank_form(); check.value = null; span_open.value = "";
  workflow_library.load_all();
}

// ---- Reading and acting ----
async function refresh() {
  loading.value = true;
  try { await Promise.all([load_order_links(bridge), load_order_detail(bridge)]); }
  catch (failure) { bridge.notify("error", failure.message); }
  finally { loading.value = false; }
}
onMounted(refresh);
onBeforeUnmount(() => { clearTimeout(check_timer); check_serial++; });

/** Submit only the checked setup. A later selection takes precedence over the response. */
async function create_link() {
  settle_spans();
  await nextTick();
  if (submitting.value || create_reason.value) return;
  submitting.value = true;
  const submitted = form.value;
  try {
    const { title, intro, contact } = submitted;
    const result = await order_command(bridge, "order-link-create", "", { ...setup.value, revision: check.value.revision, title, intro, contact });
    keep_link(result.link);
    if (creating.value && form.value === submitted) {
      open_service(result.link);
      service_list.value?.scrollTo({ top: 0 });
    }
    bridge.notify("info", t("已上架，服务链接可以发给对方了"));
  } catch (failure) {
    bridge.notify("error", failure.message);
    if (creating.value && form.value === submitted && ["setup_changed", "not_ready", "turn_changed"].includes(failure.code)) run_check();
  } finally { submitting.value = false; }
}
/** Delete an unlisted service with its codes: gone from here at once; put back by a fresh read if the computer refuses. */
async function delete_link(link) {
  drop_link(link.link_id);
  try { await order_command(bridge, "order-link-delete", "", { link_id: link.link_id }); }
  catch (failure) { bridge.notify("error", failure.message); refresh(); }
}
</script>

<template>
  <div class="services-page">
    <div class="services-layout" :class="{ 'show-detail': detail_open }">
      <div class="order-manage" :aria-busy="loading">
        <div class="order-manage-bar">
          <strong class="order-manage-name">{{ t("{count} 项服务", { count: links.length }) }}</strong>
          <div class="order-manage-tools">
            <UButton size="sm" color="primary" variant="soft" icon="i-lucide-plus" :label="t('上架服务')" aria-haspopup="dialog" @click="start_creating" />
            <UButton v-if="!selected" icon="i-lucide-refresh-cw" size="sm" color="neutral" variant="ghost" :loading="loading" :aria-label="t('刷新')" :title="t('刷新')" @click="refresh" />
          </div>
        </div>
        <div ref="service_list" class="order-manage-panel">
          <p v-if="!links.length" class="order-link-empty">{{ order_links_state.links ? t("暂无已上架的服务。") : t("正在读取…") }}</p>
          <article v-for="link in links" :key="link.link_id" class="order-manage-card is-link" :aria-pressed="selected === link" :class="{ selected: selected === link }" role="button" tabindex="0" :aria-label="t('打开服务「{name}」', { name: link.title })"
            @click="open_service(link)" @keydown.space.self.prevent="open_service(link)" @keydown.enter.self="open_service(link)">
            <div class="order-manage-card-head">
              <strong class="order-manage-name">{{ link.title }}</strong>
              <UBadge class="shrink-0 whitespace-nowrap" size="sm" variant="soft" :color="link.state === 'paused' ? 'neutral' : 'success'">{{ link.state === "paused" ? t("已暂停") : t("服务中") }}</UBadge>
            </div>
            <small class="order-manage-meta">{{ link.channel === "hire" ? t("{codes} 个可用码 · 借出 {busy}/{capacity}", { codes: usable_count(link), busy: lent_count(link), capacity: link.hire?.capacity ?? 0 })
              : t("{codes} 个可用码 · {rooms} 间房工作中", { codes: usable_count(link), rooms: working_count(link) }) }}</small>
            <small v-if="!link.intro?.trim()" class="order-manage-missing">{{ t("没写对外简介") }}</small>
          </article>
          <button v-if="unlisted_links.length" type="button" class="order-key-more order-code-fold" :aria-expanded="unlisted_open" @click="unlisted_open = !unlisted_open">
            <UIcon :name="unlisted_open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" />{{ t("已下架 {count}", { count: unlisted_links.length }) }}
          </button>
          <ul v-if="unlisted_open && unlisted_links.length" class="order-link-list">
            <li v-for="link in unlisted_links" :key="link.link_id" class="order-link-row">
              <span class="order-link-row-main">
                <strong>{{ link.title }}<UBadge size="sm" variant="soft" color="neutral">{{ t("已下架") }}</UBadge></strong>
                <small v-if="link.channel === 'hire'">{{ t("专家 {template}", { template: hire_expert_name(link) }) }}</small>
                <small v-else>{{ t("模板 {template} · 工作流 {workflow} · {rooms} 间房", { template: link.template_name || t("默认"), workflow: link.workflow || t("不用"), rooms: link.rooms ?? 0 }) }}</small>
              </span>
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-trash-2" :aria-label="t('删除服务')" :title="t('删除服务')" @click="deleting_link = link" />
            </li>
          </ul>
        </div>
      </div>
      <OrderServiceDetail v-if="selected" :key="selected.link_id" :link-id="selected.link_id"
        :loading="loading" @refresh="refresh" @back="detail_open = false" @watch-room="emit('watch-room', $event.room_id)" />
      <div v-else-if="order_links_state.links" class="services-empty">
        <p class="order-link-empty">{{ t("上架服务后可以发使用码。") }}</p>
        <UButton size="sm" color="primary" variant="soft" icon="i-lucide-plus" :label="t('上架服务')" aria-haspopup="dialog" @click="start_creating" />
      </div>
    </div>
  </div>
  <UModal v-model:open="creating" :title="t('上架服务')"
    :ui="{ content: 'glass-panel studio-modal channel-folder-modal order-new-dialog', body: 'dialog-body order-new-body' }">
    <template #body>
      <div class="order-manage-new">
        <fieldset class="order-new-step">
          <legend><span class="order-new-num">0</span>{{ t("上架方式") }}</legend>
          <div class="order-new-choices" role="radiogroup" :aria-label="t('上架方式')">
            <span v-for="item in CHANNELS" :key="item.value" :title="item.reason">
              <UButton size="sm" color="neutral" :variant="form.channel === item.value ? 'solid' : 'outline'" :icon="item.icon" :label="item.label"
                role="radio" :aria-checked="form.channel === item.value" :disabled="Boolean(item.reason)" @click="form.channel = item.value" />
            </span>
          </div>
          <div class="order-channel-hint">
            <small class="order-new-hint" :class="{ invisible: hiring }">{{ t("对方在浏览器里打开服务链接，在这台电脑上开房间。") }}</small>
            <small class="order-new-hint" :class="{ invisible: !hiring }">{{ t("对方凭使用码把这位专家作为外部成员拉进自己电脑上的房间。") }}</small>
          </div>
        </fieldset>
        <fieldset class="order-new-step">
          <legend><span class="order-new-num">1</span>{{ t("名称与描述") }}</legend>
          <div class="order-link-form">
            <label class="order-link-field is-wide">{{ t("名称") }}<UInput v-model="form.title" :maxlength="80" :placeholder="!hiring && form.workflow ? t('默认用工作流名称') : t('必填')" /></label>
            <label class="order-link-field is-wide is-key"><strong>{{ t("对外简介") }}</strong><span class="order-link-field-note">{{ t("访客进门第一眼看的就是这段，写清服务做什么、需要对方准备什么。") }}</span><UTextarea v-model="form.intro" :maxlength="1000" :rows="2" :placeholder="!hiring && form.workflow ? t('默认用工作流说明') : t('可不填')" /></label>
            <label class="order-link-field is-wide">{{ t("联系方式") }}<UTextarea v-model="form.contact" :maxlength="200" :rows="1" :placeholder="t('可不填')" /></label>
          </div>
        </fieldset>
        <fieldset v-if="hiring" class="order-new-step">
          <legend><span class="order-new-num">2</span>{{ t("专家") }}</legend>
          <PlatformConfigDialog v-model="configuring" />
          <RosterAdd :label="t('派哪个 AI')" :items="experts" @add="choose_expert" @configure="choose_expert" />
          <small v-if="!experts.length" class="order-new-hint">{{ t("这台电脑还没有可派出的 AI 软件，请先在设置里配置。") }}</small>
          <ExpertCard v-if="form.member" :key="form.expert" v-model:preset="form.member" :name="form.member.platform" mode="cli" class="order-hire-card"
            joining settings-only :status="{ text: t('已配置本机软件'), tone: 'ready' }" />
        </fieldset>
        <fieldset v-else class="order-new-step">
          <legend><span class="order-new-num">2</span>{{ t("房间模板") }}</legend>
          <RoomTemplateBar v-model="form.template_id" />
          <small class="order-new-hint">{{ t("访客新建的房间按此模板配置成员与主持人。") }}</small>
          <small v-for="hint in isolation_hints('template')" :key="hint" class="order-new-hint">{{ hint }}</small>
        </fieldset>
        <fieldset v-if="!hiring" class="order-new-step">
          <legend><span class="order-new-num">3</span>{{ t("工作流") }}</legend>
          <WorkflowSelect v-model:open="workflow_open" wide :selected="form.workflow" :items="workflow_candidates" :listed="workflow_listed" :empty-label="t('不用工作流（通用房间）')"
            @pick="choose_workflow">
            <template v-if="form.workflow" #panel-top>
              <button type="button" class="order-new-workflow-clear" @click="form.workflow = null; workflow_open = false"><UIcon name="i-lucide-x" />{{ t("不用工作流") }}</button>
            </template>
          </WorkflowSelect>
          <small class="order-new-hint">{{ t("选填。主持人按所选工作流推进房间；未选择时为通用房间。") }}</small>
          <small class="order-new-hint">{{ t("工作流内容对成员可见，存在被访客获取的风险。") }}</small>
          <small v-for="hint in isolation_hints('workflow')" :key="hint" class="order-new-hint">{{ hint }}</small>
        </fieldset>
        <fieldset class="order-new-step">
          <legend><span class="order-new-num">{{ hiring ? 3 : 4 }}</span>{{ hiring ? t("给这位专家的说明") : t("给主持人的服务说明") }}</legend>
          <UTextarea v-if="hiring" v-model="form.service_note" :maxlength="BRIEF_MAX" :rows="3" :placeholder="t('可不填')" />
          <UTextarea v-else v-model="form.brief" :maxlength="BRIEF_MAX" :rows="3" :placeholder="t('例：仅承接室内效果图；预算未明确时先行确认；交付前核对尺寸')" />
          <small v-if="!hiring" class="order-new-hint">{{ t("仅用于本服务的房间，不对访客显示。") }}</small>
          <small v-else class="order-new-hint">{{ t("对方可能从回答中读到专属提示词和这段说明，请勿填写敏感内容。") }}</small>
          <small v-if="hiring" class="order-new-hint">{{ t("即使只记录风险，判别模型也会收到专家名、提问及是否配置了专属提示词或服务说明。检查回答或提案时，还可能收到相关内容、标识、路径及提示词和说明的摘录。") }}</small>
        </fieldset>
        <fieldset v-if="hiring" class="order-new-step">
          <legend><span class="order-new-num">4</span>{{ t("借出设置") }}</legend>
          <div class="order-hire-limits">
            <label v-for="limit in HIRE_LIMITS" :key="limit.key" class="order-link-field">{{ limit.label }}
              <UInput :model-value="form.hire[limit.key]" type="number" :min="1" :max="limit.max" @update:model-value="set_limit(limit.key, $event)"><template #trailing><span class="order-days-unit">{{ limit.unit }}</span></template></UInput>
            </label>
          </div>
          <div class="order-link-field">{{ t("只读资料目录") }}
            <ProjectDirectoryField v-for="(root, index) in form.hire.lender_read_roots" :key="index" :model-value="root" compact :placeholder="t('资料目录的完整路径')"
              @update:model-value="form.hire.lender_read_roots[index] = $event">
              <template #actions><UButton icon="i-lucide-x" color="neutral" variant="ghost" size="xs" class="self-center" :aria-label="t('移除目录 {path}', { path: root })" @click="form.hire.lender_read_roots.splice(index, 1)" /></template>
            </ProjectDirectoryField>
            <button v-if="form.hire.lender_read_roots.length < HIRE_ROOTS_MAX" type="button" class="order-key-more" @click="form.hire.lender_read_roots.push('')"><UIcon name="i-lucide-plus" />{{ t("添加目录") }}</button>
            <small class="order-new-hint">{{ t("只读仅限制修改。对方可以通过专家读走目录里的资料，请勿添加含敏感内容的目录。") }}</small>
          </div>
          <USwitch v-model="form.hire.public_web" size="sm" :label="t('允许联网')" :description="t('只能访问公网，内网和本机地址一律拒绝。')" />
          <ul v-if="caveats.length" class="order-hire-caveats" :aria-label="t('此软件保证不了的项')">
            <li v-for="item in caveats" :key="item"><UIcon name="i-lucide-triangle-alert" />{{ item }}</li>
          </ul>
        </fieldset>
        <fieldset v-else class="order-new-step">
          <legend><span class="order-new-num">5</span>{{ t("计费方式") }}</legend>
          <div class="order-new-choices" role="radiogroup" :aria-label="t('计费方式')">
            <UButton size="sm" color="neutral" :variant="form.mode === 'time' ? 'solid' : 'outline'" icon="i-lucide-timer" :label="t('按时间')" role="radio" :aria-checked="form.mode === 'time'" @click="form.mode = 'time'" />
            <UButton size="sm" color="neutral" :variant="form.mode === 'count' ? 'solid' : 'outline'" icon="i-lucide-hash" :label="t('按条数')" role="radio" :aria-checked="form.mode === 'count'" @click="form.mode = 'count'" />
          </div>
          <div class="order-link-form order-new-delivery">
            <div class="order-spans">
              <div class="order-span">
                <span>{{ t("单任务最长") }}</span>
                <button type="button" class="order-span-value" :class="{ 'is-open': span_open === 'limit' }" :aria-expanded="span_open === 'limit'" @click="toggle_span('limit', $event)">{{ span_text(form.timeout_minutes) }}</button>
              </div>
              <div v-if="span_open === 'limit'" class="order-span-wheel">
                <LimitPicker :ref="(picker) => { span_pickers.limit = picker; }" inline :duration="form.timeout_minutes" :duration-label="t('单任务最长')" @update:duration="form.timeout_minutes = $event" />
              </div>
            </div>
            <small class="order-new-hint">{{ form.mode === "time" ? t("时长在发放使用码时设定，自访客首条消息起计，期间不限条数。") : t("条数在发放使用码时设定，访客每发送一条消息计一条（含问候）。") }}</small>
          </div>
        </fieldset>
        <ul class="order-link-checks">
          <li v-for="item in checks" :key="item.id" :class="{ 'has-reasons': check && item.missing?.length }">
            <UIcon :name="!check ? 'i-lucide-circle-dashed' : item.ok ? 'i-lucide-circle-check' : 'i-lucide-circle-x'" class="order-link-check-icon" :class="{ 'is-ok': check && item.ok, 'is-bad': check && !item.ok }" />
            <span class="order-link-check-text"><strong>{{ item.label }}</strong>
              <template v-if="check && !item.ok">
                <small v-for="code in item.missing" :key="code" class="order-isolation-reason">{{ LENDING_REASONS[code] || t("未通过的检查项：{code}", { code }) }}</small>
                <small v-if="item.problems?.length">{{ item.problems.map(problem_text).join("；") }}</small>
              </template>
            </span>
            <UButton v-if="item.target" size="xs" color="neutral" variant="soft" :label="t('去设置')" :disabled="!check || item.ok" :title="!check || item.ok ? t('这一项已通过') : ''" @click="creating = false; emit('settings', item.target)" />
          </li>
        </ul>
        <p class="order-link-note">{{ t("访客与房间之间的消息经 Cloudflare 中转，与远程访问相同。") }}</p>
      </div>
    </template>
    <template #footer>
      <div class="order-manage-actions">
        <small v-if="create_reason" class="order-link-reason">{{ create_reason }}</small>
        <UButton size="sm" color="neutral" variant="ghost" :label="t('取消')" @click="creating = false" />
        <UButton color="primary" size="sm" icon="i-lucide-link" :label="t('上架')" :loading="submitting || checking" :disabled="Boolean(create_reason)" :title="create_reason" @click="create_link" />
      </div>
    </template>
  </UModal>
  <ConfirmDialog :open="Boolean(deleting_link)" :title="t('删除这项服务')" :description="t('连同它的使用码一起彻底删除，不能恢复；这些码开的房间也不再列在这里。对方再输入这些码会提示使用码不对。')"
    :confirm-label="t('删除')" danger @update:open="(value) => { if (!value) deleting_link = null; }" @confirm="delete_link(deleting_link)" />
</template>

<style scoped>
.services-page { flex: 1; min-width: 0; container: services / inline-size; }
.services-layout {
  --service-list-width: 260px;
  max-width: calc(var(--service-list-width) + var(--channel-reading-width));
  margin-inline: auto;
  height: 100%;
  display: grid;
  grid-template-columns: var(--service-list-width) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
}
.order-manage { display: grid; grid-template-rows: auto minmax(0, 1fr); gap: 10px; padding: 14px; border-right: 1px solid var(--ui-border); min-width: 0; }
.order-manage-card.selected { background: color-mix(in srgb, var(--channel-accent) 10%, transparent); border-color: var(--channel-accent); }
.services-empty { padding: 24px; display: grid; justify-items: start; align-content: start; gap: 12px; }
@container services (max-width: 820px) {
  .services-layout { grid-template-columns: minmax(0, 1fr); }
  .services-layout.show-detail > .order-manage, .services-layout:not(.show-detail) > :not(.order-manage) { display: none; }
}
/* The count of services on the left, listing a new one and refresh on the right, on one row at every width. */
.order-manage-bar { display: flex; align-items: center; gap: 6px 10px; min-height: 40px; }
.order-manage-name { min-width: 0; overflow: hidden; font-size: 14px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.order-manage-bar > .order-manage-name { flex: 1; }
.order-manage-tools { display: flex; flex: none; align-items: center; justify-content: flex-end; gap: 6px; }
@media (max-width: 480px) {
  .order-manage-bar { gap: 4px; }
  .order-manage-tools { gap: 2px; }
}
/* Rows keep their full height when the panel overflows; a squeezed row let the wrapped status chips stick out above it. */
.order-manage-panel { display: grid; grid-auto-rows: max-content; align-content: start; gap: 10px; min-height: 0; overflow: auto; padding-right: 2px; }
.order-manage-actions { display: flex; width: 100%; align-items: center; justify-content: flex-end; gap: 8px; }
.order-link-reason { min-width: 0; margin-inline-end: auto; overflow-wrap: anywhere; }
.order-link-check-text .order-isolation-reason { display: list-item; margin-inline-start: 1.2em; list-style: disc; overflow-wrap: anywhere; }
.order-manage-new { display: grid; align-content: start; gap: 14px; min-width: 0; }
.order-manage-card { display: grid; gap: 6px; padding: 10px; border: 1px solid var(--ui-border); border-radius: 8px; }
.order-manage-card-head .order-manage-name { flex: 1; }
.order-manage-card-head { display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 14px; }
.order-manage-card.is-link { cursor: pointer; }
.order-manage-card.is-link:hover, .order-manage-card.is-link:focus-visible { border-color: var(--ui-border-accented); background: var(--ui-bg-elevated); }
.order-manage-meta { color: var(--ui-text-muted); font-size: 12px; }
.order-link-checks, .order-link-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.order-link-checks li, .order-link-row { display: flex; align-items: center; gap: 8px; min-height: 40px; }
.order-link-row { padding: 6px 0; border-bottom: 1px solid var(--ui-border); }
.order-link-check-icon { flex: none; width: 18px; height: 18px; color: var(--ui-text-dimmed); }
.order-link-checks .has-reasons .order-link-check-icon { align-self: flex-start; margin-top: 1px; }
.order-link-check-icon.is-ok { color: var(--ui-success); }
.order-link-check-icon.is-bad { color: var(--ui-error); }
.order-link-check-text, .order-link-row-main { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.order-link-check-text strong, .order-link-row-main strong { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; font-weight: 500; }
.order-link-check-text small, .order-link-row-main small, .order-link-note, .order-link-reason, .order-link-empty { color: var(--ui-text-muted); font-size: 12px; }
.order-link-form { display: grid; grid-template-columns: 1fr 160px; gap: 10px; }
.order-key-more { display: inline-flex; align-items: center; gap: 4px; justify-self: start; color: var(--ui-text-muted); font-size: 12px; }
.order-new-step { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; min-width: 0; margin: 0; padding: 0 0 10px; border: 0; border-bottom: 1px solid var(--ui-border); }
.order-new-step legend { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; padding: 0; font-size: 13px; font-weight: 600; }
.order-new-num { display: inline-grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: var(--ui-bg-accented); font-size: 12px; font-weight: 600; }
.order-new-hint { color: var(--ui-text-muted); font-size: 12px; }
.order-new-choices { display: flex; gap: 6px; flex-wrap: wrap; }
.order-new-delivery { align-items: end; }
.order-new-delivery .order-new-hint { grid-column: 1 / -1; }
.order-spans { display: grid; grid-column: 1 / -1; border: 1px solid var(--ui-border); border-radius: 8px; }
.order-spans > .order-span + .order-span-wheel, .order-spans > * + .order-span { border-top: 1px solid var(--ui-border); }
.order-spans > .order-span { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 60px; padding: 6px 12px; font-size: 13px; }
.order-span-value { padding: 2px 10px; border-radius: 8px; background: color-mix(in srgb, var(--ui-text) 8%, transparent); color: var(--ui-text-highlighted); font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1.4; white-space: nowrap; }
.order-span-value.is-open { color: var(--channel-accent); }
.order-span-value.is-field { display: flex; align-items: center; height: 40px; padding: 0 10px; font-size: 14px; font-weight: 500; }
.order-span-wheel { padding: 0 12px 8px; }
.order-span-wheel.is-wide { grid-column: 1 / -1; padding: 0; }
.order-link-field { display: grid; gap: 4px; font-size: 12px; color: var(--ui-text-muted); }
.order-link-field.is-wide { grid-column: 1 / -1; }
/* The visitor reads this first (B2 §0.6a), so it stands out from the optional fields around it. */
.order-link-field.is-key > strong { color: var(--ui-text-highlighted); font-size: 13px; font-weight: 650; }
.order-link-field-note { color: var(--ui-text-dimmed); font-size: 12px; line-height: 18px; }
.order-manage-missing { display: block; color: var(--ui-text-dimmed); font-size: 12px; }
.order-link-note, .order-link-empty { margin: 0; }
.order-link-room-go { flex-shrink: 0; color: var(--ui-text-dimmed); }
.order-new-workflow-clear { display: flex; align-items: center; gap: 6px; width: 100%; padding: 8px 10px; border-bottom: 1px solid var(--ui-border); color: var(--ui-text-muted); font-size: 13px; text-align: left; }
.order-new-workflow-clear:hover { background: var(--ui-bg-elevated); color: var(--ui-text-highlighted); }
.order-hire-card { width: min(272px, 100%); }
.order-channel-hint { display: grid; }
.order-channel-hint > small { grid-area: 1 / 1; }
.order-hire-limits { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.order-days-unit { color: var(--ui-text-muted); font-size: 12px; }
.order-hire-caveats { display: grid; gap: 4px; margin: 0; padding: 8px 10px; list-style: none; border-radius: 8px; background: color-mix(in srgb, var(--ui-warning) 10%, transparent); color: var(--ui-text-toned); font-size: 12px; }
.order-hire-caveats li { display: flex; align-items: center; gap: 6px; }
.order-hire-caveats li > span { flex: none; width: 14px; height: 14px; color: var(--ui-warning); }
@media (max-width: 640px) {
  .order-link-form { grid-template-columns: 1fr 1fr; }
  .order-hire-limits { grid-template-columns: 1fr; }
  .order-link-row { flex-wrap: wrap; }
  .order-link-row-main { flex-basis: 100%; }
}
</style>

<style>
html[data-theme^="channel"] .channel-folder-modal.order-new-dialog { background: var(--ui-bg) !important; max-width: 700px; max-height: calc(100dvh - 32px); display: flex; flex-direction: column; }
html[data-theme^="channel"] .order-new-dialog .order-new-body { min-height: 0; overflow-y: auto; }
html[data-theme^="channel"] .order-new-dialog [data-slot="footer"] { padding: 12px 24px; }
</style>
