<script>
// Kept per origin/machine/account across openings and page reloads, so Settings opens with the last device list in place instead of reflowing.
const DEVICE_CACHE_STORAGE = "codiscuss.paired-devices.scoped";
const DEVICE_CACHE_LIMIT = 6;
const memory_cache = new Map();

function read_storage_entries() {
  try { return JSON.parse(localStorage.getItem(DEVICE_CACHE_STORAGE) || "{}") || {}; } catch { return {}; }
}

function read_cached_devices(scope) {
  if (!scope) return null;
  if (memory_cache.has(scope)) return memory_cache.get(scope);
  const entry = read_storage_entries()[scope];
  if (!Array.isArray(entry?.devices)) return null;
  memory_cache.set(scope, entry);
  return entry;
}

function write_cached_devices(scope, entry) {
  if (!scope || !Array.isArray(entry?.devices)) return;
  memory_cache.set(scope, entry);
  const entries = read_storage_entries();
  entries[scope] = entry;
  for (const old of Object.keys(entries).sort((a, b) => (entries[a]?.at || 0) - (entries[b]?.at || 0)).slice(0, -DEVICE_CACHE_LIMIT)) {
    delete entries[old];
  }
  try { localStorage.setItem(DEVICE_CACHE_STORAGE, JSON.stringify(entries)); } catch { /* Storage unavailable; memory cache stays active. */ }
}

function clear_cached_devices(scope) {
  if (!scope) return;
  memory_cache.delete(scope);
  const entries = read_storage_entries();
  if (!(scope in entries)) return;
  delete entries[scope];
  try { localStorage.setItem(DEVICE_CACHE_STORAGE, JSON.stringify(entries)); } catch { /* Ignore storage errors. */ }
}

function normalize_device_snapshot(result, at = Date.now()) {
  if (!Array.isArray(result?.devices)) return null;
  return {
    devices: result.devices,
    audit: Array.isArray(result.audit) ? result.audit : [],
    origins: Array.isArray(result.origins) ? result.origins : [],
    has_suffix: Boolean(result.rules ? result.rules.some(rule => rule.subdomains) : result.has_suffix),
    relay_offline: Boolean(result.relay_offline),
    relay_site: String(result.relay_site || ""),
    at,
  };
}
</script>

<script setup>
import { format_datetime } from "./timezone.js";
/** Paired devices: pair this browser with a code from a trusted screen, add another device by QR code, create or renew this
 * device's passkey, and revoke devices or their remote write grants. The paired computer decides; this only asks it. */
import { computed, inject, onUnmounted, ref, watch } from "vue";
import { renderSVG } from "uqr";
import ConfirmDialog from "./ConfirmDialog.vue";
import { cache_scope, create_latest_guard } from "./latest-guard.js";
import { use_qr_camera } from "./qr-scan.js";
import { t } from './i18n.js';

const { view, bridge } = inject("discussion");
const source = computed(() => cache_scope(view.value));
const local = computed(() => view.value.admin.local);
// Another device reaches the computer through the relay; the computer's own page asks its local service.
const remote = computed(() => !local.value && view.value.launch.available && view.value.launch.remote);
const machine_key = computed(() => local.value ? "local" : view.value.launch.relay?.id || "");
const device = computed(() => view.value.device);
const reads = create_latest_guard();
const devices = ref(null);
const audit = ref([]);
const audit_open = ref("");
const busy = ref("");
const code = ref("");
const machineId = ref("");
const origins = ref([]), origin = ref(''), custom_origin = ref(''), has_suffix = ref(false);
const relay_offline = ref(false), relay_site = ref('');
const pairing_address = computed(() => origin.value === 'custom' ? custom_origin.value.trim() : origin.value);
const ip_address = computed(() => {
  try { return /^(?:\d+(?:\.\d+){3}|\[[\da-f:]+\])$/i.test(new URL(pairing_address.value).hostname); }
  catch { return false; }
});
const invite = ref(null), changing = ref(false), confirm_reset = ref(false);
const now = ref(Date.now());
const left = computed(() => Math.min(30, Math.max(0, Math.ceil(((invite.value?.expires_at || 0) - now.value) / 1000))));
const ready = computed(() => Boolean(invite.value?.enabled && left.value && invite.value.svg && invite.value.code));
const expanded = ref(false), copied = ref(""), retrying = ref(false);
let refresh_timer, copy_timer, generation = 0;

function close_pairing() {
  generation++;
  clearTimeout(copy_timer);
  copied.value = "";
  expanded.value = retrying.value = false;
  clearTimeout(refresh_timer);
  clearInterval(invite_timer);
  invite.value = null;
  changing.value = confirm_reset.value = false;
}
watch([source, local, pairing_address], close_pairing, { flush: "sync" });

async function show_totp(patch = {}) {
  const version = ++generation;
  clearTimeout(refresh_timer);
  const previous = invite.value;
  const background = Boolean(previous && !patch.action);
  let timeout;
  if (!background) changing.value = true;
  if (patch.action === "update") invite.value = { ...previous, ...patch, svg: patch.enabled ? "" : previous.svg };
  try {
    const request = bridge.device.totp({ origin: pairing_address.value || undefined, ...patch });
    const result = background ? await Promise.race([request, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(t('刷新动态码超时，将自动重试。'))), 10000);
    })]) : await request;
    if (version !== generation) return;
    now.value = Date.now();
    const expired = result.enabled && !(result.expires_at > now.value);
    if (background && expired) {
      if (!retrying.value) bridge.notify("warning", t('动态码已过期，将自动重试。'));
      retrying.value = true;
      return;
    }
    retrying.value = Boolean(expired);
    invite.value = { ...result, svg: result.url ? renderSVG(result.url, { border: 3 }) : "",
      auth: result.otpauth_url ? renderSVG(result.otpauth_url, { border: 3 }) : "" };
    if (!previous) watch_invite(devices.value?.length || 0);
  } catch (error) {
    if (version !== generation) return;
    invite.value = previous;
    if (!background || !retrying.value) bridge.notify("error", error.message);
    retrying.value = true;
  } finally {
    clearTimeout(timeout);
    if (version === generation) {
      if (!background) changing.value = false;
      now.value = Date.now();
      if (invite.value?.enabled) {
        // Retry reads only. Never replay an update or a secret reset.
        refresh_timer = setTimeout(tick, left.value ? Math.min(1000, invite.value.expires_at - now.value) : 3000);
      }
    }
  }
}
function tick() {
  now.value = Date.now();
  if (left.value) refresh_timer = setTimeout(tick, Math.min(1000, invite.value.expires_at - now.value));
  else void show_totp();
}
async function copy_pairing(field, value) {
  try {
    await navigator.clipboard.writeText(value);
    clearTimeout(copy_timer);
    copied.value = field;
    copy_timer = setTimeout(() => { copied.value = ""; }, 1600);
    bridge.notify("info", t('已复制'));
  } catch { bridge.notify("error", t('复制失败')); }
}
// The device waiting for the user to confirm unbinding it.
const unbinding = ref(null);
const unbinding_open = ref(false);
const RENEW_SOON_MS = 7 * 86400000;
const INVITE_POLL_MS = 3000;
let invite_timer = null;

watch(() => device.value.pairing_code, (value) => { if (value) code.value = value; }, { immediate: true });

function apply_snapshot(snapshot, persist = false, scope = source.value) {
  devices.value = snapshot.devices;
  audit.value = snapshot.audit;
  origins.value = snapshot.origins;
  has_suffix.value = snapshot.has_suffix;
  relay_offline.value = Boolean(snapshot.relay_offline);
  relay_site.value = snapshot.relay_site || '';
  if (!(has_suffix.value && origin.value === 'custom') && !origins.value.includes(origin.value)) origin.value = origins.value[0] || '';
  if (persist) write_cached_devices(scope, snapshot);
}

function preloaded_snapshot() {
  const preloaded = device.value.list;
  if (!preloaded || !machine_key.value || preloaded.machine !== machine_key.value) return null;
  return normalize_device_snapshot(preloaded.data, preloaded.at || Date.now());
}

function restore_cached(scope) {
  const stored = read_cached_devices(scope);
  const preloaded = preloaded_snapshot();
  if (preloaded && (!stored || preloaded.at >= (stored.at || 0))) {
    apply_snapshot(preloaded, true, scope);
  } else if (stored) {
    apply_snapshot(stored, false, scope);
  } else {
    devices.value = null;
    audit.value = [];
    origins.value = [];
    has_suffix.value = false;
    relay_offline.value = false;
    relay_site.value = '';
  }
}

async function run(name, task, success = "") {
  if (busy.value) return false;
  busy.value = name;
  try {
    await task();
    if (success) bridge.notify("info", success);
    return true;
  } catch (error) {
    if (!error.cancelled && !error.need) bridge.notify("error", error.message);
    return false;
  } finally { busy.value = ""; }
}

/** Read the device list in the background, leaving the buttons usable; an unpaired browser learns here that it must pair first. */
async function load() {
  if (!local.value && !remote.value) return;
  const ticket = reads.next();
  const target_scope = source.value;
  try {
    const result = await bridge.device.request("device-list");
    if (!reads.is_current(ticket) || source.value !== target_scope) return;
    const snapshot = normalize_device_snapshot(result);
    if (snapshot) apply_snapshot(snapshot, true, target_scope);
  } catch (error) {
    if (!reads.is_current(ticket) || source.value !== target_scope) return;
    if (!error.cancelled && !error.need && !devices.value) bridge.notify("error", error.message);
  }
}

watch([source, local, remote], ([current, is_local, is_remote], [previous] = []) => {
  if (previous === undefined || current !== previous) {
    reads.invalidate();
    restore_cached(current);
  }
  if (is_local || is_remote) void load();
}, { immediate: true, flush: "sync" });

watch(() => device.value.list, () => {
  if (devices.value !== null) return;
  const preloaded = preloaded_snapshot();
  if (preloaded) apply_snapshot(preloaded, true, source.value);
});

const current = computed(() => devices.value?.find((item) => item.current));
// The computer said this browser is not paired (or no longer is): show the code form even before settings load. A
// self-hosted site offers it to the signed-in administrator once a computer is bound.
const needs_pairing = computed(() => {
  const admin = view.value.admin;
  if (local.value) return false;
  return admin.devices ? !admin.logged_in : Boolean(admin.pairing && admin.logged_in && !admin.paired && admin.machines?.length);
});
const renew_due = computed(() => current.value?.passkeys > 0 && !current.value.temporary && current.value.expires_at - Date.now() < RENEW_SOON_MS);

async function pair() {
  if (await run("pair", () => bridge.device.pair(code.value, device.value.pairing_machine || machineId.value))) await load();
}

// Scanning in the page: the camera frames are read here until a pairing link shows up, then pairing starts at once.
const { scanning, camera_ready, has_camera, video, scan, stop_scan } = use_qr_camera({
  accept(text) {
    const scanned = bridge.device.take_scanned(text);
    if (!scanned) return false;
    code.value = scanned;
    pair();
    return true;
  },
  denied: () => bridge.notify("error", t('无法打开相机：请允许本网站使用相机，或用系统相机扫码')),
});

/** While a code is shown, read the list again: close the code once a new device pairs, and let the timer refresh the code. */
function watch_invite(known) {
  clearInterval(invite_timer);
  invite_timer = setInterval(async () => {
    if (!invite.value) return clearInterval(invite_timer);
    try {
      const target_scope = source.value;
      const result = await bridge.device.request("device-list");
      if (source.value !== target_scope || !invite.value) return;
      const snapshot = normalize_device_snapshot(result);
      if (snapshot) apply_snapshot(snapshot, true, target_scope);
      if (result.devices.length > known) {
        close_pairing();
        bridge.notify("info", t('新设备已配对'));
      }
    } catch { /* The next tick tries again; the code expires on its own. */ }
  }, INVITE_POLL_MS);
}
onUnmounted(() => { reads.invalidate_all(); close_pairing(); stop_scan(); });

function ask_unbind(item) {
  unbinding.value = item;
  unbinding_open.value = true;
}
const unbind_items = computed(() => unbinding.value?.current
  ? [t('这台设备会立即退出，要再用须回到电脑前重新扫码配对。'), t('已经在运行的工作和已改动的文件不会撤回。')]
  : [t('该设备会立即无法访问房间，要再用须在电脑前重新扫码配对。'), t('已经在运行的工作和已改动的文件不会撤回。')]);

/** Revoke a device on the computer; the website drops it with the next signed device list, which is sent at once. */
async function revoke(item) {
  const done = await run("revoke", () => bridge.device.request("device-revoke", { device_id: item.id }), item.current ? t('这台设备已解绑') : t('该设备已解绑'));
  if (done && item.current) { clear_cached_devices(source.value); bridge.device.forget(); }
  else if (done) await load();
}


// What the computer recorded about other devices: trust changes and remote writes, never their content.
const AUDIT_EVENTS = { "device.paired": t('配对了新设备'), "device.revoked": t('解绑了设备'), "device.renewed": t('设备续期'), "device.unlocked": t('确认解锁'),
  "totp.created": t('创建了 2FA 密钥'), "totp.updated": t('更新了 2FA 配对设置'), "totp.regenerated": t('重置了 2FA 密钥'),
  "passkey.registered": t('创建了通行密钥'), "write.granted": t('开启远程可写'), "write.revoked": t('撤销远程可写') };
const device_name = (id) => !id ? t('电脑本机') : devices.value?.find((item) => item.id === id)?.label || t('已解绑的设备（{value1}）', { value1: id.slice(0, 6) });
/** One record line; `with_device` names the device for lists that mix several (revoked devices). */
function audit_text(entry, with_device) {
  const prefix = with_device ? `${device_name(entry.device)} ` : "";
  if (entry.event === "command") return t('{value1}远程执行 {value2}{value3}{value4}', { value1: prefix, value2: entry.action, value3: entry.route ? ` ${entry.route}` : "", value4: entry.status >= 400 ? t('（被拒绝）') : "" });
  const paired = entry.event === "device.paired" && entry.temporary ? t('（临时）') : "";
  return `${prefix}${AUDIT_EVENTS[entry.event] || entry.event}${paired}${entry.room ? ` · ${room_title(entry.room)}` : ""}`;
}
// Generating a code changes nothing by itself; the list shows only what changed trust or reached the computer.
const shown_audit = computed(() => audit.value.filter((entry) => entry.event !== "pairing.started"));
// Each paired device shows its own records; records of devices no longer paired are kept together below the list.
const device_audit = (id) => shown_audit.value.filter((entry) => entry.device === id);
const revoked_audit = computed(() => shown_audit.value.filter((entry) => !devices.value?.some((item) => item.id === entry.device)));
const toggle_audit = (key) => { audit_open.value = audit_open.value === key ? "" : key; };
const room_title = (room_id) => view.value.rooms?.find((room) => room.id === room_id)?.title || room_id;
const date = (time) => format_datetime(time, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
</script>

<template>
  <section v-if="local || remote || needs_pairing || device.needs" class="device-settings" aria-labelledby="device-heading">
    <h4 id="device-heading">{{ needs_pairing ? t('配对这台设备') : t('已配对的设备') }}</h4>
    <!-- One block: the way to scan beside the instruction, then labelled fields, the code sharing its line with "配对". -->
    <form v-if="needs_pairing" class="dialog-form device-pair" :aria-label="t('配对这台设备')" @submit.prevent="pair">
      <div class="device-pair-intro">
        <p class="fine-print">{{ t('扫描电脑本机网页 设置 → 添加设备 的二维码，或输入 6 位 2FA 动态码。') }}</p>
        <UButton :label="t('扫码')" icon="i-lucide-scan-line" color="neutral" variant="outline" size="sm" class="pb-action" :title="has_camera ? t('扫码') : t('这台设备没有相机，请输入配对码')" :disabled="Boolean(busy) || scanning || !has_camera" :loading="scanning && !camera_ready" @click="scan" />
      </div>
      <div v-if="scanning" class="device-scan">
        <video ref="video" muted playsinline :aria-label="t('相机画面')" />
        <p v-if="!camera_ready" class="fine-print device-camera-status flex items-center gap-1.5" role="status"><UIcon name="i-lucide-loader-circle" class="animate-spin shrink-0" aria-hidden="true" />{{ t('正在打开相机…') }}</p>
        <UButton :label="t('取消')" color="neutral" variant="soft" size="xs" @click="stop_scan" />
      </div>
      <div class="device-pair-fields">
        <!-- A scanned link already names the computer, so only the code is left to type. -->
        <template v-if="!device.pairing_machine">
          <label for="device-pair-machine">{{ t('电脑编号') }}</label>
          <UInput id="device-pair-machine" v-model="machineId" autocomplete="off" spellcheck="false" class="device-pair-machine w-full" />
        </template>
        <label for="device-pair-code">{{ t('6 位 2FA 动态码') }}</label>
        <UInput id="device-pair-code" v-model="code" placeholder="123456" autocomplete="one-time-code" inputmode="numeric" class="w-full" />
        <UButton type="submit" :label="t('配对')" class="channel-primary-button" :loading="busy === 'pair'" :disabled="Boolean(busy) || !/^\d{6}$/.test(code.trim())" />
      </div>
    </form>

    <p v-else-if="device.needs === 'renew'" class="account-message is-error" role="status"> {{ t('这台设备的授权已到期。') }}<UButton :label="t('用通行密钥续期')" color="neutral" variant="soft" size="xs" :loading="busy === 'renew'" :disabled="Boolean(busy)" @click="run('renew', async () => { await bridge.device.renew(); await load(); })" />
    </p>
    <template v-else>
      <div class="device-actions">
        <UButton v-if="remote && renew_due" :label="t('续期这台设备')" color="neutral" variant="soft" size="sm" :loading="busy === 'renew'" :disabled="Boolean(busy)" @click="run('renew', async () => { await bridge.device.renew(); await load(); })" />
        <label v-if="local && (origins.length > 1 || has_suffix)">{{ t('配对地址') }}
          <select v-model="origin"><option v-for="url in origins" :key="url">{{ url }}</option><option v-if="has_suffix" value="custom">{{ t('填写地址') }}</option></select>
          <input v-if="origin === 'custom'" v-model="custom_origin" type="url" placeholder="https://relay.example.com">
        </label>
        <UButton v-if="local" :label="invite ? t('关闭') : t('添加设备')" :icon="invite ? 'i-lucide-x' : 'i-lucide-qr-code'" color="neutral" variant="outline" size="sm" :loading="changing && !invite"
          :disabled="changing || (devices !== null && !origins.length) || (origin === 'custom' && !pairing_address)"
          :title="devices !== null && !origins.length ? t('请先在管理面板“远程访问”启用官方中转或自建入口') : undefined" @click="invite ? close_pairing() : show_totp()" />
      </div>
      <p v-if="local && devices !== null && !origins.length" class="fine-print" role="status">{{ t('尚未开启远程访问。打开电脑管理面板“远程访问”，点“官方中转 → 启用”即可一键开通并扫码配对（也可接入自建 Docker 或 Cloudflare 入口）。') }}</p>
      <p v-if="local && relay_offline" class="account-message is-error" role="status">{{ t('当前远程入口 {site} 无法连接，新设备扫码后将提示电脑不在线；请先在管理面板“远程访问”更换入口或重新绑定。', { site: relay_site }) }}</p>
      <section v-if="local && invite" class="device-invite">
        <div class="pair-main">
          <div class="device-qr" :class="{ inactive: !ready }">
            <div v-if="ready" :aria-label="t('配对二维码')" v-html="invite.svg" />
            <template v-else>
              <UIcon :name="invite.enabled ? 'i-lucide-refresh-cw' : 'i-lucide-shield-off'" />
              <span>{{ !invite.enabled ? t('2FA 配对已停用') : ip_address && !invite.without_passkey ? t('此 IP 地址需要开启免通行密钥') : retrying ? t('稍后自动重试') : t('正在刷新') }}</span>
            </template>
          </div>
          <dl class="pair-fields">
            <div class="pair-row">
              <dt>{{ t('电脑编号') }}</dt>
              <dd><code>{{ invite.machine }}</code></dd>
              <button type="button" class="pair-copy" :class="{ done: copied === 'id' }" :aria-label="t('复制电脑编号')" @click="copy_pairing('id', invite.machine)">
                <UIcon :name="copied === 'id' ? 'i-lucide-check' : 'i-lucide-copy'" />
              </button>
            </div>
            <div class="pair-row" :class="{ expiring: ready && left <= 5 }">
              <dt>{{ t('动态码') }}</dt>
              <dd>
                <code class="pair-code">{{ ready ? invite.code.slice(0, 3) + ' ' + invite.code.slice(3) : '— — —' }}</code>
                <span class="pair-ring" role="timer" :aria-label="t('剩余 {n} 秒', { n: ready ? left : 0 })">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <circle cx="12" cy="12" r="10" />
                    <circle cx="12" cy="12" r="10" pathLength="30" stroke-dasharray="30" :stroke-dashoffset="ready ? 30 - left : 30" />
                  </svg>{{ ready ? left : '–' }}
                </span>
              </dd>
              <button type="button" class="pair-copy" :disabled="!ready" :class="{ done: copied === 'code' }" :aria-label="t('复制验证码')" @click="copy_pairing('code', invite.code)">
                <UIcon :name="copied === 'code' ? 'i-lucide-check' : 'i-lucide-copy'" />
              </button>
            </div>
          </dl>
          <div class="pair-option">
            <div><strong>{{ t('免通行密钥') }}</strong><p>{{ t('允许不支持通行密钥的浏览器配对；这类设备不再每天确认') }}</p></div>
            <USwitch :model-value="invite.without_passkey" :disabled="changing" :aria-label="t('免通行密钥')" @update:model-value="v => show_totp({ action: 'update', without_passkey: Boolean(v) })" />
          </div>
        </div>
        <p v-if="invite.locked_until > now">{{ t('已锁定至 {time}', { time: date(invite.locked_until) }) }}</p>
        <div class="pair-security">
          <button type="button" class="pair-toggle" :aria-expanded="expanded" @click="expanded = !expanded">
            <UIcon name="i-lucide-shield-check" />{{ t('验证器 App 与安全') }}<UIcon class="pair-arrow" name="i-lucide-chevron-down" />
          </button>
          <div v-if="expanded" class="pair-body">
            <div class="pair-auth">
              <div class="auth-qr" :aria-label="t('2FA 二维码')" v-html="invite.auth" />
              <div>
                <strong> {{ t('2FA Secret') }} </strong>
                <p>{{ t('仅用验证器扫码。请勿分享密钥或二维码。') }}</p>
                <div class="pair-secret">
                  <code>{{ invite.secret }}</code>
                  <button type="button" class="pair-copy" :class="{ done: copied === 'secret' }" :aria-label="t('复制 2FA Secret')" @click="copy_pairing('secret', invite.secret_raw)">
                    <UIcon :name="copied === 'secret' ? 'i-lucide-check' : 'i-lucide-copy'" />
                  </button>
                </div>
              </div>
            </div>
            <div class="pair-actions">
              <UButton size="sm" icon="i-lucide-refresh-cw" color="neutral" variant="outline" :disabled="changing" @click="confirm_reset = true">{{ t('重新生成 Secret') }}</UButton>
              <UButton size="sm" :icon="invite.enabled ? 'i-lucide-power' : 'i-lucide-shield-check'" :color="invite.enabled ? 'error' : 'primary'" variant="soft" :disabled="changing" @click="show_totp({ action: 'update', enabled: !invite.enabled })">{{ invite.enabled ? t('停用 2FA 配对') : t('启用 2FA 配对') }}</UButton>
            </div>
          </div>
        </div>
        <ConfirmDialog v-model:open="confirm_reset" :title="t('确认重新生成 2FA Secret')" :items="[t('旧密钥将立即失效，请重新设置验证器。')]" :confirm-label="t('重新生成 Secret')" danger @confirm="show_totp({ action: 'regenerate' })" />
      </section>
      <ul v-if="devices" class="account-device-list">
        <li v-for="item in devices" :key="item.id">
          <div class="device-row">
            <span>
              <strong>{{ item.label }}<template v-if="item.current"> {{ t('· 当前设备') }}</template><template v-if="item.temporary"> {{ t('· 临时') }}</template></strong>
              <small>{{ item.expires_at > Date.now() ? t('授权至 {value1}', { value1: date(item.expires_at) }) : t('授权已到期') }}{{ item.passkeys ? "" : t(' · 未创建通行密钥') }}</small>
            </span>
            <UButton v-if="device_audit(item.id).length" icon="i-lucide-history" :color="audit_open === item.id ? 'primary' : 'neutral'" variant="ghost" size="xs" :aria-label="t('使用记录')" :title="t('使用记录')" :aria-expanded="audit_open === item.id" @click="toggle_audit(item.id)" />
            <UButton icon="i-lucide-unlink" color="error" variant="ghost" size="xs" :aria-label="t('解绑')" :title="item.current ? t('解绑这台设备') : t('解绑')" :disabled="Boolean(busy)" @click="ask_unbind(item)" />
          </div>
          <div v-if="audit_open === item.id" class="device-audit">
            <ul :aria-label="t('{value1} 的记录', { value1: item.label })">
              <li v-for="(entry, index) in device_audit(item.id)" :key="index"><small>{{ date(entry.at) }}</small> {{ audit_text(entry, false) }}</li>
            </ul>
            <p class="fine-print">{{ t('记录由电脑保存。看到不是你做的操作，立即解绑这台设备。') }}</p>
          </div>
        </li>
        <li v-if="!devices.length" class="device-empty">{{ t('还没有配对的设备') }}</li>
        <li v-if="revoked_audit.length" class="device-revoked">
          <div class="device-row">
            <span><small>{{ t('已解绑设备的记录') }}</small></span>
            <UButton icon="i-lucide-history" :color="audit_open === 'revoked' ? 'primary' : 'neutral'" variant="ghost" size="xs" :aria-label="t('使用记录')" :title="t('使用记录')" :aria-expanded="audit_open === 'revoked'" @click="toggle_audit('revoked')" />
          </div>
          <div v-if="audit_open === 'revoked'" class="device-audit">
            <ul :aria-label="t('已解绑设备的记录')">
              <li v-for="(entry, index) in revoked_audit" :key="index"><small>{{ date(entry.at) }}</small> {{ audit_text(entry, true) }}</li>
            </ul>
          </div>
        </li>
      </ul>
      <ul v-else-if="local || remote" class="account-device-list" role="status" :aria-label="t('正在读取已配对的设备…')">
        <li class="device-loading" aria-hidden="true">
          <div class="device-row">
            <span>
              <USkeleton class="h-3.5 w-32" />
              <USkeleton class="mt-1 h-3 w-44" />
            </span>
          </div>
        </li>
      </ul>
      <ConfirmDialog v-model:open="unbinding_open" :title="unbinding?.current ? t('解绑这台设备') : t('解绑「{value1}」', { value1: unbinding?.label || '' })" :items="unbind_items"
        :confirm-label="t('解绑')" danger @confirm="revoke(unbinding)" />
    </template>
  </section>
</template>

<style scoped>
.device-settings { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.device-settings h4 { margin: 0; color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; }
.device-pair { width: 100%; }
/* Tighter than other dialog forms: the pairing block reads as one unit. */
.device-settings .device-pair.dialog-form { display: flex; flex-direction: column; gap: 10px; }
.account-device-list { display: flex; flex-direction: column; gap: 4px; width: 100%; margin: 0; padding: 0; list-style: none; }
.account-device-list > li { padding: 6px 8px; border: 1px solid var(--ui-border-muted); border-radius: 8px; }
.device-row { display: flex; align-items: center; gap: 4px; min-height: 28px; }
.device-row > span { display: flex; flex: 1; flex-direction: column; gap: 2px; min-width: 0; }
.device-row > button { flex-shrink: 0; }
.device-row strong { color: var(--ui-text-highlighted); font-size: 13px; font-weight: 500; }
.device-row small { color: var(--ui-text-muted); font-size: 11px; }
/* A device's records open inside its own card, under a divider. */
.device-audit { margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--ui-border-muted); }
.device-audit ul { display: flex; flex-direction: column; gap: 2px; max-height: 220px; margin: 0 0 6px; padding: 0; overflow-y: auto; list-style: none; font-size: 12px; }
.device-audit small { color: var(--ui-text-muted); }
.device-empty { color: var(--ui-text-dimmed); font-size: 12px; }
.device-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
/* Another device has nothing to add here, and an empty row would still take a gap. */
.device-actions:empty { display: none; }
.device-invite {
  container-type: inline-size;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  width: 100%;
  margin-block: 4px;
  color: var(--ui-text-highlighted);
  font-size: 13px;
}
.pair-main, .pair-security {
  border: 1px solid var(--ui-border);
  background: var(--ui-bg-elevated);
  border-radius: 14px;
}
.pair-main { display: grid; grid-template-columns: 152px minmax(0, 1fr); align-items: center; gap: 20px; padding: 16px; }
.device-qr, .auth-qr { border-radius: 10px; background: #fff; padding: 4px; box-shadow: 0 0 0 1px var(--ui-border); }
.device-qr { width: 152px; height: 152px; }
.device-qr.inactive {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px;
  background: var(--ui-bg-muted); color: var(--ui-text-muted); text-align: center; font-size: 12px;
}
.device-qr.inactive > :first-child { width: 28px; height: 28px; }
.device-qr:not(.inactive) > div, .device-qr:not(.inactive) :deep(svg), .auth-qr :deep(svg) { display: block; width: 100%; height: 100%; }
.pair-fields { margin: 0; min-width: 0; }
.pair-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 4px 8px; }
.pair-row + .pair-row { border-top: 1px solid var(--ui-border); margin-top: 12px; padding-top: 12px; }
.pair-row dt, .pair-body p, .pair-option p { margin: 0; font-size: 12px; color: var(--ui-text-muted); line-height: 1.55; }
.pair-row dd { display: flex; align-items: center; gap: 16px; min-width: 0; margin: 0; }
.device-invite code { font: 13px/1.5 ui-monospace, Consolas, monospace; overflow-wrap: anywhere; user-select: all; }
.device-invite .pair-code { font-size: 28px; font-weight: 650; letter-spacing: .06em; line-height: 34px; white-space: nowrap; }
.pair-ring { display: grid; place-items: center; flex: none; position: relative; width: 32px; height: 32px; font-size: 12px; font-weight: 600; color: var(--ui-primary); font-variant-numeric: tabular-nums; }
.pair-ring svg { position: absolute; inset: 0; fill: none; stroke: var(--ui-border-accented); stroke-width: 2; transform: rotate(-90deg); }
.pair-ring circle + circle { stroke: currentColor; stroke-linecap: round; transition: stroke-dashoffset .25s; }
.expiring .pair-ring, .expiring .pair-code { color: var(--ui-warning); }
.pair-copy { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 8px; color: var(--ui-text-muted); font-size: 16px; }
.pair-row .pair-copy { grid-area: 1 / 2 / 3 / 3; }
.pair-copy:hover:not(:disabled), .pair-toggle:hover { background: var(--ui-bg-accented); }
.pair-copy.done { color: var(--ui-success); }
.pair-copy:disabled { opacity: .4; }
.pair-toggle { display: flex; align-items: center; gap: 10px; width: 100%; padding: 14px 16px; font-weight: 600; border-radius: inherit; }
.pair-toggle > :first-child { color: var(--ui-primary); font-size: 19px; }
.pair-arrow { margin-left: auto; color: var(--ui-text-muted); font-size: 16px; transition: transform .2s; }
.pair-toggle[aria-expanded=true] .pair-arrow { transform: rotate(180deg); }
.pair-body { padding: 0 16px 16px; }
.pair-body > div { padding-top: 14px; border-top: 1px solid var(--ui-border); }
.pair-body p, .pair-option p { margin-top: 3px; }
.pair-auth { display: grid; grid-template-columns: 92px minmax(0, 1fr); align-items: center; gap: 14px; }
.auth-qr { width: 92px; height: 92px; }
.pair-secret, .pair-option, .pair-actions { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.pair-secret { background: var(--ui-bg-muted); border-radius: 8px; margin-top: 8px; padding: 4px 4px 4px 10px; }
.pair-secret code { text-wrap: balance; font-size: 12px; }
.pair-option { grid-column: 1 / -1; border-top: 1px solid var(--ui-border); padding-top: 14px; }
.pair-actions { margin-top: 14px; justify-content: flex-end; flex-wrap: wrap; }
@container (max-width: 520px) {
  .pair-main { grid-template-columns: minmax(0, 1fr); gap: 16px; }
  .device-qr { justify-self: center; }
  .device-invite .pair-code { font-size: clamp(18px, 7cqw, 26px); }
  .pair-row dd { gap: 10px; }
  .pair-auth { gap: 10px; }
  .pair-actions > button { flex: 1 1 auto; justify-content: center; }
}
@container (max-width: 310px) {
  .pair-auth { grid-template-columns: minmax(0, 1fr); }
  .auth-qr { justify-self: center; }
}
.device-expired { opacity: 0.35; filter: grayscale(1); }
.device-pair-intro { display: flex; align-items: center; gap: 12px; }
.device-pair-intro > p { flex: 1; min-width: 0; margin: 0; }
.device-pair-intro > button { flex-shrink: 0; }
/* Labels in one column, fields in the next; the computer's number spans to the edge, the code leaves room for "配对". */
.device-pair-fields { display: grid; grid-template-columns: max-content minmax(0, 1fr) max-content; align-items: center; gap: 8px 10px; }
.device-pair-fields > label { color: var(--ui-text-toned); font-size: 12px; white-space: nowrap; }
.device-pair-fields > .device-pair-machine { grid-column: 2 / -1; }
.device-pair-fields :deep(input) { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; letter-spacing: .02em; }
.device-scan { position: relative; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.device-scan video { width: 100%; max-width: 320px; aspect-ratio: 1; object-fit: cover; border-radius: 10px; background: #000; }
.device-scan .device-camera-status { position: absolute; top: 16px; margin: 0; color: white; }

/* Touch screens: buttons and the temporary checkbox take a fingertip. */
@media (pointer: coarse) {
  .device-actions > *, .device-row > button, .pair-copy { min-height: 36px; }
  .device-actions > :not(button) { display: flex; align-items: center; }
}
/* Phones: the QR code sits above its instructions instead of squeezing beside them. */

</style>
