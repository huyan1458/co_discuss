<script setup>
/**
 * Turning an entry on or switching to it, then pairing a device, in one dialog (#36925): paste the access code, wait
 * while it binds, then the pairing QR code. A failure goes back to the first step with the pasted text kept. Opened at
 * the third step alone by "添加设备". The QR code is drawn here from the computer's own pairing link, as the local page's
 * device settings draw it.
 */
import { computed, inject, onUnmounted, ref, watch } from "vue";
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
  // True when opened right after one-click official relay activation.
  justEnabled: { type: Boolean, default: false },
});
const emit = defineEmits(["update:open"]);
const { state, reload, notify } = inject("panel");

const step = ref("code"), code = ref(""), busy = ref(false);
// The authenticator-app and security section stays folded: scanning the one main QR code is all most people need.
const show_advanced = ref(false);
// Which value was just copied, so its button briefly shows a check mark.
const copied = ref("");
let copied_timer = null;
// Set once the switch failed to release a hosted account on an old entry that cannot be reached: it may then be forced.
const forceable = ref(false);
// Hosted accounts whose external experts were turned back on under the new entry: their new addresses must be sent on.
const reenabled = ref([]);
const temporary = ref(false), without_passkey = ref(false), invite = ref(null), inviting = ref(false);
const just_bound = ref(false);
let connect_poll = null;
// Local RFC 6238 TOTP (2FA Secret + real-time 6-digit code widget, computed entirely offline via WebCrypto HMAC-SHA1).
const TOTP_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const totp = ref(null), totp_busy = ref(false), totp_code_now = ref(""), totp_left = ref(30), totp_qr = ref("");
const confirm_regen_open = ref(false);
let totp_timer = null;

function base32_to_bytes(text) {
  const clean = String(text || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = TOTP_ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return new Uint8Array(out);
}
async function compute_totp_local(secret_raw, now_ms = Date.now()) {
  const key_bytes = base32_to_bytes(secret_raw);
  if (!key_bytes.length || !globalThis.crypto?.subtle) return "";
  const step = Math.floor(now_ms / 1000 / 30);
  const counter = new Uint8Array(8);
  let v = BigInt(step);
  for (let i = 7; i >= 0; i--) { counter[i] = Number(v & 0xffn); v >>= 8n; }
  const key = await crypto.subtle.importKey("raw", key_bytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, counter));
  const off = sig[sig.length - 1] & 0x0f;
  const bin = ((sig[off] & 0x7f) << 24) | ((sig[off + 1] & 0xff) << 16) | ((sig[off + 2] & 0xff) << 8) | (sig[off + 3] & 0xff);
  return String(bin % 1000000).padStart(6, "0");
}
function stop_totp_timer() {
  if (totp_timer) { clearInterval(totp_timer); totp_timer = null; }
}
async function tick_totp() {
  if (!totp.value?.secret_raw) return;
  const now = Date.now();
  totp_left.value = Math.max(1, 30 - (Math.floor(now / 1000) % 30));
  totp_code_now.value = await compute_totp_local(totp.value.secret_raw, now);
}
function start_totp_timer() {
  stop_totp_timer();
  void tick_totp();
  totp_timer = setInterval(() => { void tick_totp(); }, 1000);
}
function apply_totp(data) {
  totp.value = data;
  totp_qr.value = data?.otpauth_url ? renderSVG(data.otpauth_url, { border: 1 }) : "";
  totp_code_now.value = data?.code || "";
  totp_left.value = data?.remaining_seconds || 30;
  start_totp_timer();
}
async function load_totp() {
  try { apply_totp(await call("site/totp")); } catch { /* Optional */ }
}
async function regenerate_totp_secret() {
  confirm_regen_open.value = false;
  totp_busy.value = true;
  try {
    apply_totp(await call("site/totp", { action: "regenerate" }));
    notify("info", t("已重新生成 2FA Secret，旧密钥已立即失效"));
  } catch (failure) { notify("error", failure.message); }
  finally { totp_busy.value = false; }
}
async function update_totp_flag(patch) {
  totp_busy.value = true;
  try { apply_totp(await call("site/totp", { action: "update", ...patch })); }
  catch (failure) { notify("error", failure.message); }
  finally { totp_busy.value = false; }
}
const totp_code_display = computed(() => totp_code_now.value.length === 6 ? `${totp_code_now.value.slice(0, 3)} ${totp_code_now.value.slice(3)}` : "------");
const totp_pair_url = computed(() => {
  if (!totp.value?.enabled || !totp_code_now.value || !site.value) return "";
  const machine = totp.value.machine || "";
  const fp = totp.value.fingerprint || "";
  return `${site.value}/#pair=${totp_code_now.value}${machine ? `&machine=${machine}` : ""}${fp ? `&fp=${fp}` : ""}${totp.value.without_passkey ? "&nopk=1" : ""}`;
});
const totp_pair_qr = computed(() => totp_pair_url.value ? renderSVG(totp_pair_url.value, { border: 1 }) : "");
async function copy_text_ok(value, message, key = "") {
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    if (key) {
      copied.value = key;
      clearTimeout(copied_timer);
      copied_timer = setTimeout(() => { copied.value = ""; }, 1600);
    }
    notify("info", message);
  } catch { notify("error", t("复制失败")); }
}
// Grouped in fours so the 32-character ID can be read and typed on a phone.
const machine_grouped = computed(() => (totp.value?.machine || "").replace(/(.{4})(?=.)/g, "$1 "));
const site_host = computed(() => { try { return new URL(site.value).host; } catch { return site.value; } });
const RING = 2 * Math.PI * 9;
const ring_offset = computed(() => RING * (1 - totp_left.value / 30));
const expiring = computed(() => Boolean(totp.value?.enabled) && totp_left.value <= 5);
const site = computed(() => state.value.online_site || "");
const relay_connected = computed(() => state.value.relay_health?.state === "connected");
const show_ready_banner = computed(() => Boolean(site.value) && (props.justEnabled || just_bound.value));
const kind = computed(() => (site.value ? state.value.remote?.kind || "cloudflare" : ""));
const official_url = computed(() => state.value.remote?.official_url || "https://app.codiscuss.com");
const switching = computed(() => Boolean(site.value) && props.start === "code");
const replacing_same = computed(() => switching.value && props.way === kind.value);
const is_official = computed(() => props.way === "official");
const TITLES = { official: t("官方中转"), docker: t("Docker 入口"), cloudflare: t("Cloudflare 入口") };
const title = computed(() => (step.value === "pair" ? t("添加设备") : replacing_same.value ? (is_official.value ? t("重新绑定{value1}", { value1: TITLES[props.way] }) : t("更换{value1}", { value1: TITLES[props.way] })) : switching.value ? t("切换到{value1}", { value1: TITLES[props.way] }) : t("启用{value1}", { value1: TITLES[props.way] })));
const DOCKER_LINK_COMMAND = "docker exec codiscuss-entry codiscuss-entry link";
const HOW = {
  docker: t("在服务器上运行后复制引号里的整段；首次启动也可在 docker logs codiscuss-entry 里查看（若改过容器名，替换第一个 codiscuss-entry）。"),
  cloudflare: t("在部署它的电脑上生成接入码；这台电脑就是部署电脑时，只填网站地址即可。"),
};
const ip_address = computed(() => {
  try { return /^(?:\d+(?:\.\d+){3}|\[[\da-f:]+\])$/i.test(new URL(site.value).hostname); } catch { return false; }
});
const can_pair = computed(() => !ip_address.value || without_passkey.value);
// Hosted accounts that invite external experts through the old entry stop when this computer leaves it.
const inviting_accounts = computed(() => state.value.remote?.accounts || []);

function stop_connect_poll() {
  if (connect_poll) { clearInterval(connect_poll); connect_poll = null; }
}
function ensure_connect_poll() {
  stop_connect_poll();
  if (!props.open || step.value !== "pair" || !show_ready_banner.value || relay_connected.value) return;
  let attempts = 0;
  connect_poll = setInterval(async () => {
    attempts++;
    if (!props.open || relay_connected.value || attempts > 12) { stop_connect_poll(); return; }
    try { await reload(); } catch { /* Retry on next tick */ }
  }, 1500);
}
onUnmounted(() => { stop_connect_poll(); stop_totp_timer(); clearTimeout(copied_timer); });

watch(() => props.open, (open) => {
  stop_connect_poll();
  stop_totp_timer();
  if (!open) return;
  step.value = props.start === "pair" ? "pair" : "code";
  just_bound.value = false;
  code.value = "";
  forceable.value = false;
  reenabled.value = [];
  invite.value = null;
  show_advanced.value = false;
  if (step.value === "pair") {
    load_totp();
    ensure_connect_poll();
  }
}, { immediate: true });
watch(relay_connected, (ok) => { if (ok) stop_connect_poll(); });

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
    just_bound.value = true;
    step.value = "pair";
    show_advanced.value = false;
    load_totp();
    ensure_connect_poll();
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
async function copy_docker_command() {
  try {
    await navigator.clipboard.writeText(DOCKER_LINK_COMMAND);
    notify("info", t("已复制命令"));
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
          <div v-if="way === 'docker'" class="panel-secret way-cmd">
            <code>{{ DOCKER_LINK_COMMAND }}</code>
            <button type="button" class="panel-icon-button" :aria-label="t('复制命令')" :title="t('复制命令')" @click="copy_docker_command"><UIcon name="i-lucide-copy" /></button>
          </div>
          <small>{{ HOW[way] }}</small>
        </label>
        <div class="panel-form-foot">
          <button type="button" class="panel-button is-plain" :disabled="busy" @click="close(false)">{{ t('取消') }}</button>
          <button type="submit" class="panel-button is-primary" :disabled="(!is_official && !code.trim()) || busy">
            <UIcon v-if="busy" name="i-lucide-loader" class="animate-spin" />{{ forceable ? t('强制切换') : switching ? t('切换') : t('启用') }}</button>
        </div>
      </form>

      <div v-else class="way-form">
        <p v-if="show_ready_banner" class="panel-note" :class="relay_connected ? '' : 'is-amber'" role="status">
          <UIcon :name="relay_connected ? 'i-lucide-circle-check' : 'i-lucide-loader'" :class="{ 'animate-spin': !relay_connected }" />
          {{ relay_connected
            ? t('已连接到 {value1}，现在用手机扫描下方二维码即可完成配对。', { value1: site })
            : t('已启用 {value1}，正在建立中转连接… 稍候片刻即可扫码。', { value1: site }) }}
        </p>
        <section v-if="totp" class="pair" :aria-label="t('2FA 动态配对码')">
          <!-- The one thing to do: point a phone camera at this code. -->
          <div class="pair-stage" :class="{ 'is-off': !totp.enabled }">
            <template v-if="totp.enabled">
              <div class="pair-qr" :aria-label="t('配对二维码')">
                <!-- eslint-disable-next-line vue/no-v-html -- an SVG this page rendered from the computer's own live 2FA pairing link -->
                <div v-if="totp_pair_qr" class="pair-qr-svg" v-html="totp_pair_qr" />
                <div v-else class="pair-qr-svg is-loading"><UIcon name="i-lucide-loader" class="animate-spin" /></div>
              </div>
              <p class="pair-stage-title">{{ t('用手机相机扫码，即可连接这台电脑') }}</p>
              <p class="pair-stage-sub">{{ t('二维码随动态码每 30 秒自动刷新') }}</p>
            </template>
            <template v-else>
              <span class="pair-off-icon"><UIcon name="i-lucide-shield-off" /></span>
              <p class="pair-stage-title">{{ t('2FA 配对已停用') }}</p>
              <p class="pair-stage-sub">{{ t('启用后即可扫码添加设备') }}</p>
              <button type="button" class="panel-button is-primary is-small pair-stage-action" :disabled="totp_busy" @click="update_totp_flag({ enabled: true })">
                <UIcon name="i-lucide-shield-check" />{{ t('启用 2FA 配对') }}
              </button>
            </template>
          </div>

          <!-- Typed by hand on a device without a camera. -->
          <div v-if="totp.enabled" class="pair-manual">
            <p class="pair-caption"><UIcon name="i-lucide-keyboard" />{{ t('没有相机？打开 {site} 手动输入', { site: site_host }) }}</p>
            <dl class="pair-list">
              <div v-if="totp.machine" class="pair-row">
                <dt>{{ t('电脑编号') }}</dt>
                <dd class="pair-mono" :title="totp.machine">{{ machine_grouped }}</dd>
                <button type="button" class="pair-copy" :class="{ 'is-done': copied === 'machine' }" :aria-label="t('复制电脑编号')" :title="t('复制电脑编号')" @click="copy_text_ok(totp.machine, t('已复制电脑编号'), 'machine')">
                  <UIcon :name="copied === 'machine' ? 'i-lucide-check' : 'i-lucide-copy'" />
                </button>
              </div>
              <div class="pair-row">
                <dt>{{ t('动态码') }}</dt>
                <dd class="pair-code-cell">
                  <span class="pair-code" :class="{ 'is-expiring': expiring }" aria-live="polite">{{ totp_code_display }}</span>
                  <span class="pair-ring" :class="{ 'is-expiring': expiring }" role="timer" :aria-label="t('剩余 {n} 秒', { n: totp_left })">
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <circle class="pair-ring-track" cx="12" cy="12" r="9" />
                      <circle class="pair-ring-bar" cx="12" cy="12" r="9" :stroke-dasharray="RING" :stroke-dashoffset="ring_offset" />
                    </svg>
                    <span>{{ totp_left }}</span>
                  </span>
                </dd>
                <button type="button" class="pair-copy" :class="{ 'is-done': copied === 'code' }" :disabled="!totp_code_now" :aria-label="t('复制验证码')" :title="t('复制验证码')" @click="copy_text_ok(totp_code_now, t('已复制 2FA 验证码'), 'code')">
                  <UIcon :name="copied === 'code' ? 'i-lucide-check' : 'i-lucide-copy'" />
                </button>
              </div>
            </dl>
          </div>

          <!-- Everything else, folded: keeping codes in an authenticator app, and managing the secret. -->
          <div class="pair-more" :class="{ 'is-open': show_advanced }">
            <button type="button" class="pair-more-toggle" :aria-expanded="show_advanced" @click="show_advanced = !show_advanced">
              <span class="pair-more-icon"><UIcon name="i-lucide-smartphone" /></span>
              <span class="pair-more-text">
                <strong>{{ t('验证器 App 与安全') }}</strong>
                <small>{{ t('不在电脑前也能随时取动态码，或重新生成、停用') }}</small>
              </span>
              <UIcon name="i-lucide-chevron-down" class="pair-more-chevron" />
            </button>
            <div v-if="show_advanced" class="pair-more-body">
              <div v-if="totp.enabled && totp_qr" class="pair-auth">
                <!-- eslint-disable-next-line vue/no-v-html -- an SVG this page rendered from the computer's own otpauth URL -->
                <div class="pair-auth-qr" :aria-label="t('2FA 二维码')" v-html="totp_qr" />
                <div class="pair-auth-main">
                  <strong>{{ t('添加到验证器 App') }}</strong>
                  <p>{{ t('用 Google Authenticator、Apple 密码或 1Password 扫描左侧二维码；也可把下方 2FA Secret 粘贴到 2fa.cn。') }}</p>
                  <div class="pair-secret">
                    <code>{{ totp.secret }}</code>
                    <button type="button" class="pair-copy" :class="{ 'is-done': copied === 'secret' }" :aria-label="t('复制 2FA Secret')" :title="t('复制 2FA Secret')" @click="copy_text_ok(totp.secret_raw, t('已复制 2FA Secret'), 'secret')">
                      <UIcon :name="copied === 'secret' ? 'i-lucide-check' : 'i-lucide-copy'" />
                    </button>
                  </div>
                </div>
              </div>
              <div class="pair-setting">
                <div class="pair-setting-text">
                  <strong>{{ t('免通行密钥') }}</strong>
                  <small>{{ t('允许不支持通行密钥的浏览器配对；这类设备不再每天确认') }}</small>
                </div>
                <USwitch :model-value="totp.without_passkey" :disabled="totp_busy" :aria-label="t('免通行密钥')" @update:model-value="v => update_totp_flag({ without_passkey: Boolean(v) })" />
              </div>
              <div class="pair-actions">
                <button type="button" class="panel-button is-outline is-small" :disabled="totp_busy" @click="confirm_regen_open = true">
                  <UIcon name="i-lucide-refresh-cw" :class="{ 'animate-spin': totp_busy }" />{{ t('重新生成 Secret') }}
                </button>
                <button v-if="totp.enabled" type="button" class="panel-button is-danger is-small" :disabled="totp_busy" @click="update_totp_flag({ enabled: false })">
                  <UIcon name="i-lucide-power" />{{ t('停用 2FA 配对') }}
                </button>
              </div>
              <p class="pair-note"><UIcon name="i-lucide-lock" />{{ t('本机浏览器离线实时计算，不向第三方发送密钥。每个动态码仅限使用一次，连续输错 5 次锁定 5 分钟。') }}</p>
            </div>
          </div>
        </section>
        <p v-if="reenabled.length" class="panel-note is-amber"><UIcon name="i-lucide-triangle-alert" />{{ t('这些托管账号的外部专家已在新入口重新开启，地址变了，请把新地址重新发给外部专家：{value1}', { value1: reenabled.join('、') }) }}</p>
        <p v-if="ip_address" class="fine-print way-ip-note">{{ t('此 IP 地址不支持通行密钥。请先勾选“免通行密钥”才能添加设备。此类设备无需每日确认，普通设备授权 30 天，临时设备 1 天，到期必须重新配对。拿到已解锁手机的人可以控制电脑。') }}</p>
        <div class="panel-form-foot">
          <button type="button" class="panel-button is-primary" @click="close(false)">{{ t('完成') }}</button>
        </div>
      </div>
    </template>
  </UModal>
  <UModal v-model:open="confirm_regen_open" :title="t('确认重新生成 2FA Secret')" :dismissible="!totp_busy">
    <template #body>
      <div class="way-form">
        <p class="fine-print way-ip-note">{{ t('重新生成后，旧的 2FA Secret 与动态码会立即作废，需要重新导入验证器。') }}</p>
        <p class="fine-print way-ip-note">{{ t('已经配对的设备不受影响，仍可正常使用；如需踢出已配对设备，请在“管理设备”中单独解绑。') }}</p>
        <div class="panel-form-foot">
          <button type="button" class="panel-button is-plain" :disabled="totp_busy" @click="confirm_regen_open = false">{{ t('取消') }}</button>
          <button type="button" class="panel-button is-primary" :disabled="totp_busy" @click="regenerate_totp_secret">{{ t('确认重新生成') }}</button>
        </div>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.way-form { display: flex; flex-direction: column; gap: 14px; }
.way-code { height: 72px; padding: 10px 14px; resize: none; font-family: ui-monospace, Consolas, monospace; font-size: 12px; word-break: break-all; }
.way-cmd { font-size: 12px; letter-spacing: 0; }
.way-cmd code { font-family: ui-monospace, Consolas, monospace; overflow-wrap: anywhere; user-select: all; }
.way-warning { align-items: flex-start; }
.way-warning ul { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 2px; }
.fine-print { color: var(--panel-faint); font-size: 12px; line-height: 1.6; }
.way-ip-note { margin: 0; }

/* Pairing: one stage with the code to scan, a quiet card for typing by hand, and the rest folded below. */
.pair { display: flex; flex-direction: column; gap: 12px; }

.pair-stage {
  display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 22px 20px 18px;
  border: 1px solid var(--panel-line); border-radius: 18px;
  background: radial-gradient(120% 90% at 50% 0%, var(--panel-blue-soft) 0%, #fff 62%);
}
.pair-qr {
  padding: 10px; margin-bottom: 10px; border-radius: 16px; background: #fff;
  box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.06), 0 8px 24px -8px rgba(37, 99, 235, 0.22), 0 2px 6px rgba(15, 23, 42, 0.05);
}
.pair-qr-svg { width: 172px; height: 172px; }
.pair-qr-svg :deep(svg) { display: block; width: 100%; height: 100%; }
.pair-qr-svg.is-loading { display: grid; place-items: center; color: var(--panel-faint); }
.pair-qr-svg.is-loading > [class*="icon"] { width: 22px; height: 22px; }
.pair-stage-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--panel-text); letter-spacing: 0.01em; }
.pair-stage-sub { margin: 0; font-size: 12px; color: var(--panel-faint); }
.pair-stage.is-off { padding: 28px 20px 22px; background: var(--panel-tint); }
.pair-off-icon { display: grid; place-items: center; width: 44px; height: 44px; margin-bottom: 8px; border-radius: 14px; background: #fff; color: var(--panel-muted); box-shadow: 0 0 0 1px var(--panel-line); }
.pair-off-icon > [class*="icon"] { width: 20px; height: 20px; }
.pair-stage-action { margin-top: 12px; }

.pair-caption { display: flex; align-items: center; gap: 6px; margin: 0 0 6px; font-size: 12px; color: var(--panel-muted); }
.pair-caption > [class*="icon"] { width: 14px; height: 14px; color: var(--panel-faint); }
.pair-list { margin: 0; border: 1px solid var(--panel-line); border-radius: 14px; background: #fff; overflow: hidden; }
.pair-row { display: grid; grid-template-columns: 64px minmax(0, 1fr) auto; align-items: center; gap: 10px; min-height: 48px; padding: 6px 8px 6px 14px; }
.pair-row + .pair-row { border-top: 1px solid var(--panel-line); }
.pair-row dt { font-size: 12px; color: var(--panel-muted); }
.pair-row dd { margin: 0; min-width: 0; }
.pair-mono { font: 500 12.5px/1.5 ui-monospace, "SF Mono", Consolas, monospace; color: var(--panel-text); letter-spacing: 0.02em; word-spacing: 1px; user-select: all; }
.pair-code-cell { display: flex; align-items: center; gap: 10px; }
.pair-code { font: 650 22px/1 ui-monospace, "SF Mono", Consolas, monospace; letter-spacing: 0.08em; color: var(--panel-text); font-variant-numeric: tabular-nums; transition: color 0.2s ease; }
.pair-code.is-expiring { color: var(--panel-amber); }

.pair-ring { position: relative; display: grid; place-items: center; width: 26px; height: 26px; flex: none; }
.pair-ring svg { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg); }
.pair-ring-track { fill: none; stroke: var(--panel-tint); stroke-width: 2.5; }
.pair-ring-bar { fill: none; stroke: var(--panel-blue); stroke-width: 2.5; stroke-linecap: round; transition: stroke-dashoffset 0.9s linear, stroke 0.2s ease; }
.pair-ring > span { position: relative; font: 600 9.5px/1 ui-monospace, Consolas, monospace; color: var(--panel-muted); font-variant-numeric: tabular-nums; }
.pair-ring.is-expiring .pair-ring-bar { stroke: #f59e0b; }
.pair-ring.is-expiring > span { color: var(--panel-amber); }

.pair-copy {
  display: grid; place-items: center; width: 32px; height: 32px; flex: none; border: 0; border-radius: 9px;
  background: transparent; color: var(--panel-faint); cursor: pointer; transition: background-color 0.15s ease, color 0.15s ease;
}
.pair-copy:hover:not(:disabled) { background: var(--panel-tint); color: var(--panel-text); }
.pair-copy:focus-visible { outline: 2px solid var(--panel-blue); outline-offset: 1px; }
.pair-copy:disabled { opacity: 0.4; cursor: not-allowed; }
.pair-copy.is-done { color: var(--panel-green); background: var(--panel-green-soft); }
.pair-copy > [class*="icon"] { width: 15px; height: 15px; }

.pair-more { border: 1px solid var(--panel-line); border-radius: 14px; background: #fff; overflow: hidden; }
.pair-more-toggle { display: flex; align-items: center; gap: 12px; width: 100%; padding: 12px 14px; border: 0; background: transparent; text-align: left; cursor: pointer; transition: background-color 0.15s ease; }
.pair-more-toggle:hover { background: #fafafa; }
.pair-more-toggle:focus-visible { outline: 2px solid var(--panel-blue); outline-offset: -2px; }
.pair-more-icon { display: grid; place-items: center; width: 32px; height: 32px; flex: none; border-radius: 10px; background: var(--panel-blue-soft); color: var(--panel-blue); }
.pair-more-icon > [class*="icon"] { width: 16px; height: 16px; }
.pair-more-text { display: flex; flex-direction: column; gap: 1px; min-width: 0; flex: 1; }
.pair-more-text strong { font-size: 13px; font-weight: 600; color: var(--panel-text); }
.pair-more-text small { font-size: 12px; color: var(--panel-faint); }
.pair-more-chevron { width: 16px; height: 16px; flex: none; color: var(--panel-faint); transition: transform 0.2s ease; }
.pair-more.is-open .pair-more-chevron { transform: rotate(180deg); }
.pair-more-body { display: flex; flex-direction: column; gap: 14px; padding: 4px 14px 14px; border-top: 1px solid var(--panel-line); padding-top: 14px; animation: pair-reveal 0.18s ease-out; }
@keyframes pair-reveal { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }

.pair-auth { display: flex; gap: 14px; align-items: flex-start; }
.pair-auth-qr { flex: none; width: 92px; height: 92px; padding: 6px; border-radius: 12px; background: #fff; box-shadow: 0 0 0 1px var(--panel-line); }
.pair-auth-qr :deep(svg) { display: block; width: 100%; height: 100%; }
.pair-auth-main { display: flex; flex-direction: column; gap: 6px; min-width: 0; flex: 1; }
.pair-auth-main strong { font-size: 13px; font-weight: 600; color: var(--panel-text); }
.pair-auth-main p { margin: 0; font-size: 12px; line-height: 1.55; color: var(--panel-muted); }
.pair-secret { display: flex; align-items: center; gap: 6px; margin-top: 2px; padding: 4px 4px 4px 10px; border-radius: 10px; background: var(--panel-tint); }
.pair-secret code { flex: 1; min-width: 0; font: 500 12px/1.5 ui-monospace, "SF Mono", Consolas, monospace; letter-spacing: 0.02em; word-spacing: 1px; color: var(--panel-text); user-select: all; text-wrap: balance; }
.pair-secret .pair-copy:hover:not(:disabled) { background: #fff; }

.pair-setting { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding-top: 14px; border-top: 1px dashed var(--panel-line); }
.pair-setting-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.pair-setting-text strong { font-size: 13px; font-weight: 600; color: var(--panel-text); }
.pair-setting-text small { font-size: 12px; line-height: 1.5; color: var(--panel-faint); }
.pair-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.pair-note { display: flex; align-items: flex-start; gap: 6px; margin: 0; font-size: 11.5px; line-height: 1.55; color: var(--panel-faint); }
.pair-note > [class*="icon"] { flex: none; width: 12px; height: 12px; margin-top: 3px; }

@media (max-width: 480px) {
  .pair-qr-svg { width: 156px; height: 156px; }
  .pair-row { grid-template-columns: 56px minmax(0, 1fr) auto; }
  .pair-auth { flex-direction: column; align-items: center; text-align: center; }
  .pair-secret { width: 100%; text-align: left; }
}
</style>
