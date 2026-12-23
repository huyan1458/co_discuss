<script setup>
/**
 * 添加外部 Bot (`.dev/plans/MOSS外部Bot接入/`, user #27180: as few steps and as clear a guide as possible): three steps of
 * one dialog. 1) copy the remote MCP server's name, URL and header into the bot's app; 2) copy the line that makes the
 * bot's webhook routine, then its webhook key from the bot's desktop app; 3) paste the webhook URL and key and press
 * 测试并完成: the computer pings the webhook and waits for the bot to call back, both shown as lights, and on success the
 * bot's window is made and opened. With `bot` set it edits that bot: only step 3's fields and 测试并保存.
 * Every software-specific fact (name, platform) comes from the adapter layer (`kind: 'remote_bot'`), never a name.
 * v-model `open`; emits `created` with the new window's room id, `saved` after an edit.
 */
import { computed, inject, ref, watch } from "vue";
import { adapter_profile } from "../runner/adapters/profiles.mjs";
import { bot_config_state, bot_prompt_disabled_reason, bot_update_prompt, copy_bot_routine_prompt, load_moss_bots, moss_bot_request, moss_bot_test_error, moss_bots, moss_scope_state, remote_bot_adapters, use_moss_scope } from "./moss.js";
import AvatarCropModal from "./AvatarCropModal.vue";
import { t } from "./i18n.js";

const open = defineModel("open", { type: Boolean, default: false });
const props = defineProps({
  bot: { type: Object, default: null },
  startReconfigure: { type: Boolean, default: false },
});
const emit = defineEmits(["created", "saved"]);
const { view, bridge, act } = inject("discussion");
const scope = use_moss_scope(view);
const STEPS = 3;
const MAX_CUSTOM_PROMPT = 4000;

const step = ref(1);
const reconfigure = ref(false);
const adapters = computed(() => remote_bot_adapters());
const adapter = ref("");
const profile = computed(() => adapter_profile(adapter.value));
const platform = computed(() => profile.value?.platform || (profile.value ? t(profile.value.label) : ""));
// What the computer prepared for this bot (contract §2 `prepare`): kept while the dialog is open, read again on reopen.
const prepared = ref(null);
const preparing = ref(false);
const display_name = ref("");
const avatar = ref("");
const avatar_input = ref(null);
const avatar_loading = ref(false);
const crop_open = ref(false);
const crop_file = ref(null);
const custom_prompt = ref("");
const custom_prompt_dirty = ref(false);
const webhook_url = ref("");
const webhook_token = ref("");
// The two lights of 测试: idle, checking, ok or failed; `detail` says why one failed.
const test = ref({ webhook: "idle", mcp: "idle", detail: "" });
const busy = ref(false);
const testing = ref(false);
const editing = computed(() => Boolean(props.bot));
const is_wizard = computed(() => !editing.value || reconfigure.value);
const live_bot_entry = computed(() => (moss_bots.items || []).find((item) => item.bot_id === (props.bot?.bot_id || prepared.value?.bot_id || "")) || null);
const config_state = computed(() => editing.value ? bot_config_state(view.value, props.bot, live_bot_entry.value) : "ok");
const has_local_binding = computed(() => Boolean(live_bot_entry.value));

function reset() {
  adapter.value = props.bot?.adapter || adapters.value[0] || "";
  display_name.value = props.bot?.display_name || "";
  avatar.value = props.bot?.avatar || "";
  avatar_loading.value = false;
  crop_open.value = false;
  crop_file.value = null;
  const current = (moss_bots.items || []).find((item) => item.bot_id === props.bot?.bot_id) || props.bot;
  custom_prompt.value = typeof current?.custom_prompt === "string" ? current.custom_prompt : "";
  custom_prompt_dirty.value = false;
  webhook_url.value = "";
  webhook_token.value = "";
  test.value = { webhook: "idle", mcp: "idle", detail: "" };
  busy.value = false;
  testing.value = false;
  prepared.value = null;
  reconfigure.value = editing.value && (props.startReconfigure || config_state.value === "missing");
  step.value = is_wizard.value ? 1 : STEPS;
}

function enter_reconfigure() {
  if (!editing.value || reconfigure.value) return;
  reconfigure.value = true;
  step.value = 1;
  test.value = { webhook: "idle", mcp: "idle", detail: "" };
  prepared.value = null;
  prepare();
}

function choose_avatar(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  crop_file.value = file;
  crop_open.value = true;
}

async function confirm_avatar({ file, crop }) {
  avatar_loading.value = true;
  try {
    avatar.value = await bridge.admin.avatar_from_file(file, crop);
    crop_open.value = false;
    crop_file.value = null;
  } catch (error) { bridge.notify("error", error.message); }
  finally { avatar_loading.value = false; }
}
function reset_avatar() { avatar.value = ""; }

async function prepare() {
  if (!is_wizard.value || !adapter.value) return;
  const connection = moss_scope_state.generation, chosen = adapter.value;
  preparing.value = true;
  try {
    const body = {
      adapter: chosen,
      ...(editing.value && props.bot?.bot_id ? { bot_id: props.bot.bot_id } : {}),
      ...(display_name.value.trim() ? { display_name: display_name.value.trim() } : {}),
    };
    const result = await moss_bot_request(bridge, "/prepare", body);
    if (moss_scope_state.generation === connection && open.value && adapter.value === chosen) prepared.value = result;
  } catch (error) {
    if (moss_scope_state.generation === connection && open.value) bridge.notify("error", t("没能准备外部 Bot 的配置：{error}", { error: error.message }));
  } finally { if (moss_scope_state.generation === connection) preparing.value = false; }
}

watch(() => [open.value, scope.value], ([value]) => {
  if (!value) return;
  reset();
  if (editing.value) {
    load_moss_bots(bridge);
    if (reconfigure.value) prepare();
  } else {
    prepare();
  }
}, { immediate: true });
watch(config_state, (state) => {
  if (open.value && editing.value && state === "missing" && !reconfigure.value) enter_reconfigure();
});
watch(adapter, (value, previous) => { if (open.value && is_wizard.value && previous && value !== previous) { prepared.value = null; prepare(); } });

async function copy(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    bridge.notify("info", t("已复制{label}", { label }));
  } catch (error) { bridge.notify("error", t("复制失败：{error}", { error: error.message })); }
}

const mcp_rows = computed(() => prepared.value ? [
  { key: "name", label: t("名称"), value: prepared.value.mcp_name },
  { key: "url", label: t("服务器地址"), value: prepared.value.mcp_url },
  { key: "header_key", label: t("请求头 Key"), value: prepared.value.mcp_header_key },
  { key: "header_value", label: t("请求头 Value"), value: prepared.value.mcp_header_value, secret: true },
] : []);
const mask = (text) => text.replace(/(Bearer\s+)?(\S{4})\S+(\S{4})$/, (match, bearer = "", head, tail) => `${bearer}${head}••••${tail}`);

const has_webhook_input = computed(() => Boolean(webhook_url.value.trim() || webhook_token.value.trim()));
const has_both_webhook = computed(() => Boolean(webhook_url.value.trim() && webhook_token.value.trim()));
const partial_webhook = computed(() => editing.value && has_local_binding.value && has_webhook_input.value && !has_both_webhook.value);
const can_submit = computed(() => {
  if (busy.value || testing.value || avatar_loading.value) return false;
  if (editing.value && has_local_binding.value && !reconfigure.value) return !partial_webhook.value;
  if (editing.value && has_local_binding.value && reconfigure.value) return !partial_webhook.value && Boolean(prepared.value);
  return Boolean(has_both_webhook.value && prepared.value);
});
const bot_id = computed(() => props.bot?.bot_id || prepared.value?.bot_id || "");
const prompt_outdated = computed(() => Boolean(live_bot_entry.value?.prompt_outdated));
watch(() => live_bot_entry.value?.custom_prompt, (value) => {
  if (open.value && editing.value && !custom_prompt_dirty.value && typeof value === "string") custom_prompt.value = value;
});

/** Test the bot's saved Webhook credentials in place without saving or closing the dialog. */
async function test_saved_connection() {
  if (!editing.value || busy.value || testing.value || !bot_id.value) return;
  const connection = moss_scope_state.generation;
  testing.value = true;
  test.value = { webhook: "checking", mcp: "checking", detail: "" };
  try {
    const result = await moss_bot_request(bridge, "/test", { bot_id: bot_id.value });
    if (moss_scope_state.generation !== connection || !open.value) return;
    const webhook = result.webhook_accepted ? "ok" : "failed";
    test.value = { webhook, mcp: !result.webhook_accepted ? "idle" : result.mcp_received ? "ok" : "failed",
      detail: moss_bot_test_error(result.error, !result.webhook_accepted ? result.webhook_status : 0) };
    load_moss_bots(bridge, { fresh: true });
  } catch (error) {
    if (moss_scope_state.generation !== connection) return;
    test.value = { webhook: "failed", mcp: "idle", detail: error.message };
  } finally { if (moss_scope_state.generation === connection) testing.value = false; }
}

/** Save metadata directly when editing without changing Webhook; otherwise ping the webhook and wait for callback first. */
async function submit() {
  if (!can_submit.value) return;
  const connection = moss_scope_state.generation;
  const name = display_name.value.trim() || t(profile.value?.label || "") || bot_id.value;
  busy.value = true;
  try {
    if (editing.value && !has_webhook_input.value) {
      await moss_bot_request(bridge, `/${encodeURIComponent(bot_id.value)}`, { display_name: name, avatar: avatar.value, custom_prompt: custom_prompt.value }, "PATCH");
      if (moss_scope_state.generation !== connection) return;
      load_moss_bots(bridge, { fresh: true });
      await act("refresh", { quiet_history: true });
      emit("saved");
      open.value = false;
      return;
    }
    const fields = { webhook_url: webhook_url.value.trim(), webhook_token: webhook_token.value.trim() };
    test.value = { webhook: "checking", mcp: "checking", detail: "" };
    const result = await moss_bot_request(bridge, "/test", { bot_id: bot_id.value, ...fields });
    if (moss_scope_state.generation !== connection || !open.value) return;
    const webhook = result.webhook_accepted ? "ok" : "failed";
    test.value = { webhook, mcp: !result.webhook_accepted ? "idle" : result.mcp_received ? "ok" : "failed",
      detail: moss_bot_test_error(result.error, !result.webhook_accepted ? result.webhook_status : 0) };
    if (!result.webhook_accepted || !result.mcp_received) return;
    if (editing.value && has_local_binding.value) {
      await moss_bot_request(bridge, `/${encodeURIComponent(bot_id.value)}`, { display_name: name, avatar: avatar.value, custom_prompt: custom_prompt.value, ...fields }, "PATCH");
      if (moss_scope_state.generation !== connection) return;
      load_moss_bots(bridge, { fresh: true });
      await act("refresh", { quiet_history: true });
      emit("saved");
      open.value = false;
      return;
    }
    const rebind_room_id = editing.value ? props.bot?.room_id || view.value.room?.id || "" : "";
    const created = await moss_bot_request(bridge, "", {
      bot_id: bot_id.value,
      adapter: adapter.value,
      display_name: name,
      avatar: avatar.value,
      ...(rebind_room_id ? { rebind_room_id } : {}),
      ...fields,
    });
    if (moss_scope_state.generation !== connection) return;
    load_moss_bots(bridge, { fresh: true });
    if (rebind_room_id) {
      await act("refresh", { quiet_history: true });
      emit("saved");
      open.value = false;
      return;
    }
    open.value = false;
    if (created?.room_id) emit("created", created.room_id);
  } catch (error) {
    if (moss_scope_state.generation !== connection) return;
    if (test.value.webhook === "checking") test.value = { webhook: "failed", mcp: "idle", detail: error.message };
    else bridge.notify("error", error.message);
  } finally { if (moss_scope_state.generation === connection) busy.value = false; }
}

const LIGHTS = { idle: "i-lucide-circle", checking: "i-lucide-loader-circle", ok: "i-lucide-circle-check", failed: "i-lucide-circle-x" };
const title = computed(() => {
  if (!editing.value) return t("添加外部 Bot");
  const name = props.bot.display_name || props.bot.bot_id;
  return reconfigure.value ? t("重新配置「{name}」", { name }) : t("编辑「{name}」", { name });
});
const step_titles = computed(() => [t("添加 MCP 服务器"), t("创建 Webhook 任务"), t("测试并完成")]);
</script>

<template>
  <UModal v-model:open="open" :title="title" :content="{ onInteractOutside: (event) => event.preventDefault() }" :ui="{ content: 'glass-panel studio-modal moss-settings-modal moss-bot-modal', body: 'dialog-body' }">
    <template #body>
      <div class="moss-bot">
        <!-- The same step bar on every step, so nothing above the content moves when the step changes. -->
        <ol v-if="is_wizard" class="moss-bot-steps" :aria-label="t('步骤')">
          <li v-for="(name, index) in step_titles" :key="index" :class="{ 'is-current': step === index + 1, 'is-done': step > index + 1 }">
            <span class="moss-bot-step-number">{{ index + 1 }}</span><span class="moss-bot-step-name">{{ name }}</span>
          </li>
        </ol>
        <p v-if="!adapters.length" class="moss-bot-note is-warn">{{ t("这台电脑上的 CoDiscuss 版本还不支持外部 Bot，更新后再试。") }}</p>
        <template v-else-if="step === 1">
          <p v-if="reconfigure && !has_local_binding" class="moss-bot-note is-warn">{{ t("本机缺少该外部 Bot 的绑定记录（可能从其他电脑迁移不完整）。完成下面 3 步后会重新绑定到当前窗口，聊天记录保留不变。") }}</p>
          <p v-else-if="reconfigure" class="moss-bot-note">{{ t("重新配置会保留当前窗口和历史记录；若中途关闭，现有配置不受影响。") }}</p>
          <USelect v-if="!editing && adapters.length > 1" v-model="adapter" :items="adapters.map((id) => ({ label: t(adapter_profile(id).label), value: id }))" size="sm" class="w-full" :aria-label="t('外部 Bot 软件')" />
          <div class="moss-bot-howto">
            <p>{{ t("打开 {platform}，点左下角的四宫格加号图标 → Add MCP Server，把下面四项依次复制进去（Headers 的 Key 和 Value 分开填）。", { platform }) }}</p>
          </div>
          <ul class="moss-bot-copies" :aria-busy="!prepared || undefined">
            <template v-if="!prepared"><li v-for="row in 4" :key="row" class="moss-bot-copy" aria-hidden="true"><USkeleton class="h-3 w-16" /><USkeleton class="h-3 w-48" /></li></template>
            <li v-for="row in mcp_rows" v-else :key="row.key" class="moss-bot-copy">
              <span class="moss-bot-copy-label">{{ row.label }}</span>
              <code class="moss-bot-copy-value notranslate" translate="no">{{ row.secret ? mask(row.value) : row.value }}</code>
              <UButton icon="i-lucide-copy" size="xs" color="neutral" variant="soft" :label="t('复制')" @click="copy(row.value, row.label)" />
            </li>
          </ul>
          <p class="moss-bot-note">{{ t("请求头里是这台电脑为它生成的密钥，只保存在本机；不要发给别人。") }}</p>
          <p v-if="prepared && !prepared.relay_ready" class="moss-bot-note is-warn">{{ t("这台电脑还没有接通线上入口，{platform} 连不到上面的地址。先在“设置”里绑定线上站点并保持在线。", { platform }) }}</p>
        </template>
        <template v-else-if="step === 2">
          <div class="moss-bot-howto">
            <p>{{ t("在 {platform} 里新开一个对话，粘贴下面这段话发出，它会自己建好 Webhook 任务。", { platform }) }}</p>
          </div>
          <div class="moss-bot-prompt">
            <pre class="notranslate" translate="no">{{ prepared?.routine_prompt || "" }}</pre>
            <UButton icon="i-lucide-copy" size="sm" :label="t('复制口令')" :disabled="!prepared?.routine_prompt" @click="copy(prepared.routine_prompt, t('口令'))" />
          </div>
          <div class="moss-bot-alert" role="note">
            <UIcon name="i-lucide-key-round" />
            <p>{{ t("建好后，要到 {platform} 的桌面客户端里复制一次 Webhook 密钥，第 3 步会用到。还没装桌面客户端的先下载：", { platform }) }}
              <a v-if="prepared?.desktop_download_url" :href="prepared.desktop_download_url" target="_blank" rel="noopener noreferrer" class="moss-bot-link"><span>{{ t("下载桌面客户端") }}</span><UIcon name="i-lucide-external-link" aria-hidden="true" /></a></p>
          </div>
        </template>
        <template v-else>
          <div v-if="!editing" class="moss-bot-howto">
            <p>{{ t("在 {platform} 桌面客户端里点刚生成的 Routine 卡片（或点顶部 Bot 名称 → Routines 打开该任务），在右侧 Webhook 区域将 POST to 填入「Webhook 地址」、将 key（或 header）填入「Webhook 密钥」。", { platform }) }}</p>
          </div>
          <div class="moss-bot-identity">
            <UAvatar :src="avatar || undefined" :icon="avatar ? undefined : 'i-lucide-bot'" size="lg" class="channel-avatar" />
            <div class="moss-bot-identity-body">
              <UFormField :label="t('显示名称')">
                <UInput v-model="display_name" :placeholder="t(profile?.label || '')" size="sm" class="w-full" />
              </UFormField>
              <div class="moss-bot-avatar-actions">
                <input ref="avatar_input" type="file" accept="image/*" class="moss-bot-file" tabindex="-1" aria-hidden="true" @change="choose_avatar" />
                <UButton icon="i-lucide-image-up" size="xs" color="neutral" variant="outline" :label="t('更换头像')" :loading="avatar_loading" :disabled="busy" @click="avatar_input?.click()" />
                <UButton icon="i-lucide-rotate-ccw" size="xs" color="neutral" variant="ghost" :label="t('恢复默认头像')" :disabled="busy || avatar_loading || !avatar" @click="reset_avatar" />
              </div>
            </div>
          </div>
          <UFormField v-if="editing && has_local_binding" :label="t('专属提示词')" :hint="`${custom_prompt.length} / ${MAX_CUSTOM_PROMPT}`"
            :description="t('每次唤醒外部 Bot 时自动附在默认协作规则末尾，改完直接生效，无需更新 {platform} Routine', { platform })"
            :ui="{ hint: 'tabular-nums' }">
            <UTextarea v-model="custom_prompt" :maxlength="MAX_CUSTOM_PROMPT" :rows="3" autoresize :maxrows="7" size="sm" class="w-full" @update:model-value="custom_prompt_dirty = true" />
          </UFormField>
          <UFormField :label="t('Webhook 地址')" :description="editing && has_local_binding ? t('留空则保持当前配置不变。') : undefined">
            <UInput v-model="webhook_url" placeholder="https://" size="sm" class="w-full" autocomplete="off" />
          </UFormField>
          <UFormField :label="t('Webhook 密钥')" :description="editing && has_local_binding ? t('留空则保持当前配置不变；填入新密钥会替换旧的，带不带 Bearer 前缀都可以。') : t('带不带 Bearer 前缀都可以。')">
            <UInput v-model="webhook_token" type="password" size="sm" class="w-full" autocomplete="off" />
          </UFormField>
          <p v-if="partial_webhook" class="moss-bot-note is-warn">{{ t("更换 Webhook 时需要同时填写地址和密钥；若不更换请两项都留空。") }}</p>
          <!-- Both lights always shown, grey until tested, so the dialog does not grow when a test starts. -->
          <ul class="moss-bot-lights" role="status">
            <li :data-state="test.webhook"><UIcon :name="LIGHTS[test.webhook]" /><span>{{ t("Webhook 已受理") }}</span></li>
            <li :data-state="test.mcp"><UIcon :name="LIGHTS[test.mcp]" /><span>{{ test.mcp === "checking" ? t("等待 Bot 回传（最长 45 秒）…") : t("收到 Bot 回传") }}</span></li>
          </ul>
          <p v-if="test.detail" class="moss-bot-note is-warn">{{ test.detail }}</p>
          <div v-if="editing && !reconfigure" class="moss-bot-routine" :class="{ 'is-outdated': prompt_outdated }">
            <div class="moss-bot-routine-head">
              <strong>{{ t("{platform} 端任务指令", { platform }) }}</strong>
              <UButton icon="i-lucide-clipboard-copy" size="xs" :color="prompt_outdated ? 'warning' : 'neutral'" variant="soft" :label="t('复制指令')"
                :disabled="busy || !bot_update_prompt(live_bot_entry)"
                :title="!bot_update_prompt(live_bot_entry) ? bot_prompt_disabled_reason(config_state) : undefined"
                @click="copy_bot_routine_prompt(bridge, live_bot_entry)" />
            </div>
            <p v-if="prompt_outdated" class="moss-bot-routine-outdated" role="status">
              <UIcon name="i-lucide-info" aria-hidden="true" />
              <span>{{ t("检测到外部 Bot 仍在使用旧版指令骨架，建议复制最新版并按下方步骤更新") }}</span>
            </p>
            <p class="moss-bot-note">{{ t("仅在 CoDiscuss 升级外部 Bot 能力或重配时使用：点击复制后，打开 {platform} 右侧栏 Routines → 点对应任务 → 点「Ask for changes」→ 直接粘贴到输入框冒号后发送即可，无需额外补充说明。", { platform }) }}</p>
          </div>
        </template>
        <div v-if="adapters.length" class="moss-bot-actions">
          <UButton v-if="step < STEPS" icon="i-lucide-arrow-right" trailing :label="t('下一步')" :disabled="!prepared" :loading="preparing && !prepared" @click="step += 1" />
          <UButton v-else :icon="editing && has_local_binding && !has_webhook_input && !reconfigure ? 'i-lucide-check' : 'i-lucide-plug-zap'" :label="editing ? (has_webhook_input || !has_local_binding || reconfigure ? t('测试并保存') : t('保存')) : t('测试并完成')" :loading="busy" :disabled="!can_submit" @click="submit" />
          <UButton v-if="editing && has_local_binding && !has_webhook_input && !reconfigure" color="neutral" variant="soft" icon="i-lucide-plug-zap" :label="t('测试连接')" :loading="testing" :disabled="busy || !bot_id" @click="test_saved_connection" />
          <UButton v-if="editing && !reconfigure" color="neutral" variant="ghost" icon="i-lucide-refresh-cw" :label="t('重新配置')" :disabled="busy || testing" @click="enter_reconfigure" />
          <UButton v-if="step > 1 && is_wizard" color="neutral" variant="ghost" :label="t('上一步')" :disabled="busy" @click="step -= 1" />
        </div>
      </div>
    </template>
  </UModal>
  <AvatarCropModal v-model:open="crop_open" :file="crop_file" :busy="avatar_loading" @confirm="confirm_avatar" />
</template>

<style scoped>
.moss-bot { display: grid; gap: 12px; min-width: 0; }
.moss-bot-steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; margin: 0; padding: 0; list-style: none; }
.moss-bot-steps > li { display: flex; align-items: center; gap: 6px; min-width: 0; color: var(--ui-text-dimmed); font-size: 12px; }
.moss-bot-steps > li.is-current { color: var(--ui-text-highlighted); font-weight: 600; }
.moss-bot-steps > li.is-done { color: var(--ui-text-muted); }
.moss-bot-step-number { display: grid; flex-shrink: 0; place-items: center; width: 20px; height: 20px; border: 1px solid currentColor; border-radius: 50%; font-size: 11px; font-variant-numeric: tabular-nums; }
.moss-bot-steps > li.is-current .moss-bot-step-number { border-color: var(--ui-primary); background: var(--ui-primary); color: var(--ui-bg); }
.moss-bot-step-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.moss-bot-howto { padding: 10px 12px; border-radius: 10px; background: color-mix(in srgb, var(--ui-text) 4%, transparent); color: var(--ui-text-toned); font-size: 13px; line-height: 1.6; }
.moss-bot-howto > p { margin: 0; }
.moss-bot-copies { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.moss-bot-copy { display: grid; grid-template-columns: 6.5em minmax(0, 1fr) auto; align-items: center; gap: 8px; min-height: 32px; }
.moss-bot-copy:lang(en) { grid-template-columns: 7.5em minmax(0, 1fr) auto; }
.moss-bot-copy-label { color: var(--ui-text-muted); font-size: 12px; }
.moss-bot-copy-value { min-width: 0; overflow: hidden; color: var(--ui-text-highlighted); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.moss-bot-prompt { display: grid; gap: 8px; }
.moss-bot-prompt > pre { max-height: min(200px, 30dvh); margin: 0; padding: 10px 12px; overflow: auto; border-radius: 8px; background: color-mix(in srgb, var(--ui-text) 5%, transparent); color: var(--ui-text-toned); font-size: 12px; line-height: 1.6; white-space: pre-wrap; }
.moss-bot-prompt > button { justify-self: start; }
.moss-bot-alert { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--ui-warning) 40%, transparent); border-radius: 10px; background: color-mix(in srgb, var(--ui-warning) 10%, transparent); color: var(--ui-text-highlighted); font-size: 13px; line-height: 1.6; }
.moss-bot-alert > :deep(svg) { flex-shrink: 0; width: 16px; height: 16px; margin-top: 3px; color: var(--ui-warning); }
.moss-bot-alert > p { margin: 0; }
.moss-bot-alert a { color: var(--ui-primary); font-weight: 600; }
.moss-bot-link { display: inline-flex; align-items: center; gap: 3px; text-decoration: none; vertical-align: baseline; }
.moss-bot-link:hover { text-decoration: underline; }
.moss-bot-link > :deep(svg) { flex-shrink: 0; width: 13px; height: 13px; }
.moss-bot-lights { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; font-size: 13px; }
.moss-bot-lights > li { display: flex; align-items: center; gap: 8px; color: var(--ui-text-muted); }
.moss-bot-lights > li > :deep(svg) { flex-shrink: 0; width: 16px; height: 16px; color: var(--ui-text-dimmed); }
.moss-bot-lights > li[data-state="checking"] > :deep(svg) { color: var(--ui-primary); animation: spin 1s linear infinite; }
.moss-bot-lights > li[data-state="ok"] { color: var(--ui-text-highlighted); }
.moss-bot-lights > li[data-state="ok"] > :deep(svg) { color: var(--ui-success); }
.moss-bot-lights > li[data-state="failed"] > :deep(svg) { color: var(--ui-error); }
.moss-bot-note { margin: 0; color: var(--ui-text-muted); font-size: 12px; line-height: 1.6; }
.moss-bot-note.is-warn { color: var(--ui-warning); }
.moss-bot-identity { display: flex; align-items: flex-start; gap: 12px; }
.moss-bot-identity-body { flex: 1; display: grid; gap: 6px; min-width: 0; }
.moss-bot-avatar-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.moss-bot-file { display: none; }
.moss-bot-routine { display: grid; gap: 6px; padding: 10px 12px; border: 1px solid var(--ui-border-muted); border-radius: 10px; background: color-mix(in srgb, var(--ui-text) 3%, transparent); }
.moss-bot-routine.is-outdated { border-color: color-mix(in srgb, var(--ui-warning) 40%, transparent); background: color-mix(in srgb, var(--ui-warning) 6%, transparent); }
.moss-bot-routine-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.moss-bot-routine-head > strong { color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; }
.moss-bot-routine-outdated { display: flex; align-items: flex-start; gap: 6px; margin: 0; color: var(--ui-warning); font-size: 12px; line-height: 1.5; }
.moss-bot-routine-outdated > :deep(svg) { flex-shrink: 0; width: 14px; height: 14px; margin-top: 2px; }
.moss-bot-actions { display: flex; align-items: center; gap: 8px; }
</style>
