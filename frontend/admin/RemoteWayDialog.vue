<script setup>
/**
 * Turning an entry on or switching to it, then pairing a device, in one dialog (#36925): paste the access code, wait
 * while it binds, then the pairing QR code. A failure goes back to the first step with the pasted text kept. Opened at
 * the third step alone by "添加设备". The QR code is drawn here from the computer's own pairing link, as the local page's
 * device settings draw it.
 */
import { computed, inject, ref, watch } from "vue";
import { renderSVG } from "uqr";
import { call } from "./api.js";
import { t } from "../i18n.js";
import { format_datetime } from "../timezone.js";

const props = defineProps({
  open: Boolean,
  // The way chosen: "docker" or "cloudflare"; empty when opened only to pair.
  way: { type: String, default: "" },
  // "code" to bind (or switch) first, "pair" to pair only.
  start: { type: String, default: "code" },
});
const emit = defineEmits(["update:open"]);
const { state, reload, notify } = inject("panel");

const step = ref("code"), code = ref(""), busy = ref(false);
// Set once the switch failed to release a hosted account on an old entry that cannot be reached: it may then be forced.
const forceable = ref(false);
// Hosted accounts whose external experts were turned back on under the new entry: their new addresses must be sent on.
const reenabled = ref([]);
const temporary = ref(false), without_passkey = ref(false), invite = ref(null), inviting = ref(false);
const site = computed(() => state.value.online_site || "");
const kind = computed(() => (site.value ? state.value.remote?.kind || "cloudflare" : ""));
const official_url = computed(() => state.value.remote?.official_url || "https://app.codiscuss.com");
const switching = computed(() => Boolean(site.value) && props.start === "code");
const replacing_same = computed(() => switching.value && props.way === kind.value);
const is_official = computed(() => props.way === "official");
const TITLES = { official: t("官方中转"), docker: t("Docker 入口"), cloudflare: t("Cloudflare 入口") };
const title = computed(() => (step.value === "pair" ? t("添加设备") : replacing_same.value ? (is_official.value ? t("重新绑定{value1}", { value1: TITLES[props.way] }) : t("更换{value1}", { value1: TITLES[props.way] })) : switching.value ? t("切换到{value1}", { value1: TITLES[props.way] }) : t("启用{value1}", { value1: TITLES[props.way] })));
const HOW = {
  docker: t("在服务器上运行 docker exec 容器名 codiscuss-entry link，复制引号里的整段。"),
  cloudflare: t("在部署它的电脑上生成接入码；这台电脑就是部署电脑时，只填网站地址即可。"),
};
const ip_address = computed(() => {
  try { return /^(?:\d+(?:\.\d+){3}|\[[\da-f:]+\])$/i.test(new URL(site.value).hostname); } catch { return false; }
});
const can_pair = computed(() => !ip_address.value || without_passkey.value);
// Hosted accounts that invite external experts through the old entry stop when this computer leaves it.
const inviting_accounts = computed(() => state.value.remote?.accounts || []);

watch(() => props.open, (open) => {
  if (!open) return;
  step.value = props.start === "pair" ? "pair" : "code";
  code.value = "";
  forceable.value = false;
  reenabled.value = [];
  invite.value = null;
  if (step.value === "pair") make_invite();
}, { immediate: true });

/** Bind the pasted code (or claim one automatically for the official relay), then go on to pairing. */
async function bind() {
  busy.value = true;
  try {
    const result = is_official.value
      ? await call("site/official", { ...(switching.value ? { switch: true } : {}), ...(forceable.value ? { force: true } : {}) })
      : await call("site/connect", { site: code.value.trim(), kind: props.way, ...(switching.value ? { switch: true } : {}), ...(forceable.value ? { force: true } : {}) });
    notify("info", (result.replaced || switching.value) ? t("已切换到 {value1}", { value1: result.site || official_url.value }) : t("已启用 {value1}", { value1: result.site || official_url.value }));
    reenabled.value = result.reenabled_accounts || [];
    for (const failed of result.reenable_failed || []) notify("error", t("{name} 没能在新入口重新开启外部专家（{reason}），稍后会自动重试。", failed));
    await reload();
    step.value = "pair";
    make_invite();
  } catch (failure) {
    if (switching.value && failure.code === "release_failed") forceable.value = true;
    notify("error", failure.message);
  }
  finally { busy.value = false; }
}

/** A two-minute code and its QR link, as "添加设备" on the local page makes them. */
async function make_invite() {
  invite.value = null;
  if (!can_pair.value) return;
  inviting.value = true;
  try {
    const result = await call("site/pair", { temporary: temporary.value, without_passkey: without_passkey.value });
    invite.value = { ...result, svg: result.url ? renderSVG(result.url, { border: 1 }) : "" };
  } catch (failure) { notify("error", failure.message); }
  finally { inviting.value = false; }
}
watch([temporary, without_passkey], () => { if (step.value === "pair") invite.value = null; });

const close = (open) => { if (!open && !busy.value) emit("update:open", false); };
const date = (time) => format_datetime(time, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
async function copy_machine() {
  if (!invite.value?.machine) return;
  try {
    await navigator.clipboard.writeText(invite.value.machine);
    notify("info", t("已复制电脑编号"));
  } catch {
    notify("error", t("复制失败"));
  }
}
</script>

<template>
  <UModal :open="open" :title="title" :dismissible="!busy" @update:open="close">
    <template #body>
      <form v-if="step === 'code'" class="way-form" @submit.prevent="bind">
        <div v-if="switching" class="panel-note is-amber way-warning" role="note">
          <UIcon name="i-lucide-triangle-alert" />
          <ul>
            <li>{{ t('{value1} 台已配对设备不能再连到这台电脑，要在新入口重新扫码。', { value1: state.remote?.devices || 0 }) }}</li>
            <li>{{ t('已发出的外部专家邀请链接和接单链接指向旧入口，要重新生成并重发。') }}</li>
            <li v-if="inviting_accounts.length">{{ t('这些托管账号的外部专家地址会换成新入口的，切换后需把新地址重新发给他们：{value1}', { value1: inviting_accounts.join('、') }) }}</li>
            <li v-if="forceable">{{ t('旧入口连不上，托管账号没能释放。强制切换时本机照常移除这些账号的绑定，旧入口服务器上它们的记录会残留。') }}</li>
          </ul>
        </div>
        <p v-if="is_official" class="panel-note"><UIcon name="i-lucide-info" />{{ t('将自动向官方共享中转（{value1}）申请一次性接入码并绑定这台电脑。中转不保存房间正文；授权外部专家读取的文件会传到对方电脑与模型服务商。', { value1: official_url }) }}</p>
        <label v-else class="panel-field">{{ t('接入码') }}
          <textarea v-model="code" class="panel-input way-code" rows="3" :readonly="busy" placeholder="https://relay.example.com/#codiscuss-bind=…" autocomplete="off" spellcheck="false"></textarea>
          <small>{{ HOW[way] }}</small>
        </label>
        <div class="panel-form-foot">
          <button type="button" class="panel-button is-plain" :disabled="busy" @click="close(false)">{{ t('取消') }}</button>
          <button type="submit" class="panel-button is-primary" :disabled="(!is_official && !code.trim()) || busy">
            <UIcon v-if="busy" name="i-lucide-loader" class="animate-spin" />{{ forceable ? t('强制切换') : switching ? t('切换') : t('启用') }}</button>
        </div>
      </form>

      <div v-else class="way-form">
        <div class="way-pair">
          <!-- The QR box keeps its size while there is no code yet, so the text beside it does not move. -->
          <!-- eslint-disable-next-line vue/no-v-html -- an SVG this page rendered from the computer's own link -->
          <div v-if="invite?.svg" class="way-qr" :aria-label="t('配对二维码')" v-html="invite.svg" />
          <div v-else class="way-qr is-empty" :aria-label="t('配对二维码')">
            <span>{{ inviting ? t('正在生成…') : !can_pair ? t('请先勾选“免通行密钥”') : t('选项已变更，请点击“生成”') }}</span>
          </div>
          <div class="way-pair-text">
            <p>{{ t('用新设备的相机扫描二维码；没有摄像头就在新设备打开网站，输入电脑编号和配对码：') }}</p>
            <p class="way-pair-code" :class="{ invisible: !invite }">{{ invite?.code || 'XXXX-XXXX-XXXX' }}</p>
            <div class="way-pair-machine" :class="{ invisible: !invite?.machine }">
              <span class="fine-print">{{ t('电脑编号') }}</span>
              <div class="way-pair-machine-row">
                <code>{{ invite?.machine || '00000000000000000000000000000000' }}</code>
                <button type="button" class="panel-button is-plain is-small" :disabled="!invite?.machine" @click="copy_machine">{{ t('复制') }}</button>
              </div>
            </div>
            <p class="fine-print" :class="{ invisible: !invite }">{{ invite ? t('{value1} 前有效（2 分钟），只能用一次{value2}{value3}。', { value1: date(invite.expires_at), value2: invite.temporary ? t('；临时设备只授权 1 天') : '', value3: invite.without_passkey ? t('；允许不用通行密钥') : '' }) : '—' }}</p>
          </div>
        </div>
        <div class="way-pair-options">
          <UCheckbox v-model="without_passkey" :label="t('免通行密钥')" />
          <UCheckbox v-model="temporary" :label="t('临时设备')" />
          <button type="button" class="panel-button is-outline is-small" :disabled="inviting || !can_pair" :title="can_pair ? undefined : t('请先勾选“免通行密钥”')" @click="make_invite">
            <UIcon :name="inviting ? 'i-lucide-loader' : 'i-lucide-refresh-cw'" :class="{ 'animate-spin': inviting }" />{{ invite ? t('重新生成') : t('生成') }}</button>
        </div>
        <p v-if="reenabled.length" class="panel-note is-amber"><UIcon name="i-lucide-triangle-alert" />{{ t('这些托管账号的外部专家已在新入口重新开启，地址变了，请把新地址重新发给外部专家：{value1}', { value1: reenabled.join('、') }) }}</p>
        <p v-if="ip_address" class="fine-print way-ip-note">{{ t('此 IP 地址不支持通行密钥。请先勾选“免通行密钥”才能添加设备。此类设备无需每日确认，普通设备授权 30 天，临时设备 1 天，到期必须重新配对。拿到已解锁手机的人可以控制电脑。') }}</p>
        <div class="panel-form-foot">
          <button type="button" class="panel-button is-primary" @click="close(false)">{{ t('完成') }}</button>
        </div>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.way-form { display: flex; flex-direction: column; gap: 12px; }
.way-code { height: 72px; padding: 10px 14px; resize: none; font-family: ui-monospace, Consolas, monospace; font-size: 12px; word-break: break-all; }
.way-warning { align-items: flex-start; }
.way-warning ul { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 2px; }
.way-pair { display: flex; gap: 16px; align-items: flex-start; }
.way-qr { flex: none; width: 168px; height: 168px; border: 1px solid var(--panel-line); border-radius: 12px; background: var(--panel-tint); overflow: hidden; }
.way-qr.is-empty { display: flex; align-items: center; justify-content: center; padding: 14px; text-align: center; color: var(--panel-faint); font-size: 12px; line-height: 1.5; }
.way-qr :deep(svg) { display: block; width: 100%; height: 100%; background: #fff; }
.way-pair-text { display: flex; flex-direction: column; gap: 8px; min-width: 0; font-size: 13px; }
.way-pair-text p { margin: 0; }
.way-pair-code { font: 600 18px ui-monospace, Consolas, monospace; letter-spacing: 1px; }
.way-pair-machine { display: flex; flex-direction: column; gap: 2px; }
.way-pair-machine-row { display: flex; align-items: center; gap: 8px; }
.way-pair-machine-row code { font: 500 12px ui-monospace, Consolas, monospace; word-break: break-all; user-select: all; }
.way-pair-options { display: flex; flex-wrap: wrap; align-items: center; gap: 16px; }
.way-pair-options > button { margin-left: auto; }
.fine-print { color: var(--panel-faint); font-size: 12px; line-height: 1.6; }
.way-ip-note { margin: 0; }
@media (max-width: 480px) {
  .way-pair { flex-direction: column; align-items: center; }
}
</style>
