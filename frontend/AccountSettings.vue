<script setup>
import { format_datetime } from "./timezone.js";
import { computed, inject, onUnmounted, reactive, ref, watch } from "vue";
import { cache_scope, create_latest_guard } from "./latest-guard.js";
import AvatarCropModal from "./AvatarCropModal.vue";
import ConfirmDialog from "./ConfirmDialog.vue";
import DeviceSettings from "./DeviceSettings.vue";
import SecretKeyInput from "./SecretKeyInput.vue";
import { connection_test_notice, setting_change_warning, object_storage_fields, object_storage_key_saved, object_storage_provider, object_storage_providers, object_storage_values,
  s3_connection_payload } from "./object-storage-fields.js";
import { t } from './i18n.js';

const { view, bridge } = inject("discussion");
const source = computed(() => cache_scope(view.value));
const storage_guard = create_latest_guard();
const account = computed(() => view.value.admin);
const profile = computed(() => account.value.profile);
// The online website has no accounts: a device is either paired with the computer or not. Self-hosted sites keep a login.
const state_key = computed(() => !account.value.loaded ? "loading" : account.value.devices ? (account.value.logged_in ? "profile" : "unpaired")
  : !account.value.registered ? "register" : !account.value.logged_in ? "login" : "profile");
const busy = ref("");
const auth_form = reactive({ username: "", password: "", confirm: "", setup_key: "" });
const display_name = ref("");
const avatar_input = ref(null);
const crop_open = ref(false);
const crop_file = ref(null);
const default_name = computed(() => view.value.entry_account || "User");
const saved_name = computed(() => profile.value?.username || default_name.value);
const name_changed = computed(() => display_name.value.trim() !== saved_name.value);
const register_blocked = computed(() => state_key.value === "register" && !account.value.setup_available);
// A hosted account's page opened through the account entry signs out there; opened at the instance itself (the computer
// owner's direct link) there is no entry sign-in to end, so the section is not shown.
const via_entry = computed(() => Boolean(view.value.entry_account));
// A self-hosted site keeps its own cloud space; its administrator sets it on the site rather than on a computer.
const site_storage = computed(() => Boolean(account.value.pairing));
const can_set_storage = computed(() => !view.value.launch.projects_restricted &&
  (site_storage.value ? state_key.value === "profile" : via_entry.value && view.value.launch.available));
const storage = ref(null), storage_url = ref(""), storage_busy = ref("");
// The storage kind being edited: the saved one until another is picked, which saves nothing until its keys are saved.
const storage_providers = computed(() => object_storage_providers());
const storage_provider = ref("resource_center");
const storage_s3 = ref({ region: "", bucket: "", access_key: "", secret_key: "" });
const saved_storage_key = computed(() => Boolean(storage.value?.configured) && object_storage_key_saved(storage.value, storage_provider.value, storage_url.value));
const storage_request = (payload = {}) => site_storage.value ? bridge.admin.object_storage(payload)
  : bridge.local_request("object-storage-settings", payload);
function normalized_storage_url() { return storage_url.value.trim().replace(/\/+$/, ""); }
function show_storage(settings, keep_connection_draft = false) {
  storage.value = settings;
  if (keep_connection_draft) return;
  storage_provider.value = object_storage_provider(settings);
  storage_url.value = settings.base_url;
  storage_s3.value = { region: settings.region || "", bucket: settings.bucket || "", access_key: "", secret_key: "" };
}
function connection_dirty() {
  const saved = storage.value;
  return saved && (storage_provider.value !== object_storage_provider(saved) || storage_url.value !== saved.base_url
    || storage_s3.value.region !== (saved.region || "") || storage_s3.value.bucket !== (saved.bucket || "")
    || Boolean(storage_s3.value.access_key || storage_s3.value.secret_key));
}
watch([can_set_storage, source], async ([available, current], [, previous]) => {
  const ticket = storage_guard.next();
  if (current !== previous) storage.value = null;
  if (!available) return;
  try {
    const settings = await storage_request();
    if (!storage_guard.is_current(ticket)) return;
    show_storage(settings, connection_dirty());
  } catch (error) { if (storage_guard.is_current(ticket) && !storage.value) bridge.notify("error", error.message); }
}, { immediate: true, flush: "sync" });
/** Switch the form to another storage kind, showing what is saved for that kind or empty fields. */
function choose_storage_provider(provider) {
  if (provider === storage_provider.value) return;
  const saved = object_storage_provider(storage.value) === provider ? storage.value : {};
  storage_provider.value = provider;
  storage_url.value = saved.base_url || "";
  storage_s3.value = { region: saved.region || "", bucket: saved.bucket || "", access_key: "", secret_key: "" };
}

async function save_storage_key(api_key) {
  const base_url = normalized_storage_url();
  if (storage_busy.value) return;
  const ticket = storage_guard.next();
  storage_busy.value = "save";
  try {
    // A self-hosted site takes the key with the address; a computer saves it first and binds it by reference.
    const key = site_storage.value ? { api_key } : await bridge.local_request("api-key", { base_url, api_key });
    if (!storage_guard.is_current(ticket)) return;
    const result = await storage_request({ provider: "resource_center", base_url, ...(site_storage.value ? key : { api_key_ref: key.api_key_ref }) });
    if (!storage_guard.is_current(ticket)) return;
    show_storage(result);
    bridge.notify("info", t("已保存"));
    void bridge.execute("refresh", { room: false });
  } finally { storage_busy.value = ""; }
}
/** Save the S3 address, region, bucket and, when entered, a new key pair; both keys left empty keep the saved pair. */
async function save_storage_s3() {
  if (storage_busy.value) return;
  const ticket = storage_guard.next();
  storage_busy.value = "s3";
  try {
    const result = await storage_request(s3_connection_payload({ ...storage_s3.value, base_url: storage_url.value }, storage.value));
    if (!storage_guard.is_current(ticket)) return;
    show_storage(result);
    bridge.notify("info", t("已保存"));
    void bridge.execute("refresh", { room: false });
  } catch (error) { bridge.notify("error", error.message); }
  finally { storage_busy.value = ""; }
}
// The cloud space's number settings (retention days, quota, threshold), each saved on its own when its field is left.
const storage_fields = computed(() => object_storage_fields(view.value.attachment_limit_mib));
const storage_values = ref({});
watch(storage, (settings, previous) => {
  if (!settings) { storage_values.value = {}; return; }
  const next = object_storage_values(storage_fields.value, settings);
  const saved = previous ? object_storage_values(storage_fields.value, previous) : {};
  for (const key of Object.keys(next)) {
    if (previous && storage_values.value[key] !== saved[key]) next[key] = storage_values.value[key];
  }
  storage_values.value = next;
}, { flush: "sync" });
async function save_storage_field(field) {
  const value = storage_values.value[field.key];
  if (!Number.isInteger(value) || value < field.min || value > field.max) { bridge.notify("error", field.invalid); return; }
  if (value === storage.value?.[field.key] || storage_busy.value) return;
  const warning = setting_change_warning(field, value, storage.value?.[field.key]);
  if (warning && !window.confirm(warning)) { storage_values.value = { ...storage_values.value, [field.key]: storage.value[field.key] }; return; }
  const ticket = storage_guard.next();
  storage_busy.value = field.key;
  try {
    const result = await storage_request({ [field.key]: value });
    if (!storage_guard.is_current(ticket)) return;
    storage.value = result;
    if (storage_values.value[field.key] === value) storage_values.value[field.key] = result[field.key] ?? value;
    bridge.notify("info", t("已保存"));
    void bridge.execute("refresh", { room: false });
  } catch (error) { bridge.notify("error", error.message); }
  finally { storage_busy.value = ""; }
}
// The owner can let this account use the owner's own cloud space instead of a key of its own; only the owner changes it.
// The files themselves are managed in the file page's "云空间".
const uses_admin_storage = computed(() => storage.value?.mode === "admin");
async function manage_storage(action) {
  if (action === "clear" && !window.confirm(t("清除后超过上限的文件将无法上传，临时文件和云盘文件也无法下载。确认清除？"))) return;
  if (storage_busy.value) return;
  const ticket = storage_guard.next();
  storage_busy.value = action;
  try {
    const result = await storage_request({ action });
    if (!storage_guard.is_current(ticket)) return;
    if (action === "clear") {
      show_storage(result);
      void bridge.execute("refresh", { room: false });
      bridge.notify("info", t("已清除"));
    } else {
      const { level, message } = connection_test_notice(result);
      bridge.notify(level, message);
    }
  } catch (error) { bridge.notify("error", error.message); }
  finally { storage_busy.value = ""; }
}

let submitted_name;
watch([source, state_key, saved_name], ([current, state, value], [previous, old_state, old_name]) => {
  if (current !== previous || state !== old_state || display_name.value === (old_name || "") || display_name.value === submitted_name) display_name.value = value;
}, { immediate: true, flush: "sync" });
watch(state_key, () => { Object.assign(auth_form, { password: "", confirm: "", setup_key: "" }); });

/** Run one account request with a single in-flight guard; the result shows as a toast. */
async function run(name, task, success = "") {
  if (busy.value) return false;
  busy.value = name;
  try {
    await task();
    if (success) bridge.notify("info", success);
    return true;
  } catch (error) {
    bridge.notify("error", error.message);
    return false;
  } finally { busy.value = ""; }
}

/** Create the administrator account, or sign in, from the shared credential form. */
function submit_auth() {
  const registering = state_key.value === "register";
  if (registering && register_blocked.value) return;
  return run(registering ? "register" : "login", () => registering ? bridge.admin.register({ ...auth_form }) : bridge.admin.login({ ...auth_form }),
    registering ? t('管理员账号已创建，并已登录。') : t('已登录。'));
}

/** Save only the name when it changed. */
async function save_name() {
  if (!name_changed.value || busy.value) return;
  submitted_name = display_name.value;
  try { await run("name", () => bridge.admin.update_profile({ username: submitted_name }), t('名称已更新。')); }
  finally { submitted_name = undefined; }
}

/** Open the circular cropper for a picked image before uploading it. */
function choose_avatar(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  crop_file.value = file;
  crop_open.value = true;
}

/** Upload the cropped avatar after the user confirms scale and position. */
async function confirm_avatar({ file, crop }) {
  const ok = await run("avatar", async () => bridge.admin.update_profile({ avatar: await bridge.admin.avatar_from_file(file, crop) }), t('头像已更新。'));
  if (ok) {
    crop_open.value = false;
    crop_file.value = null;
  }
}

/** Return to the default fingerprint avatar. */
function reset_avatar() {
  return run("avatar", () => bridge.admin.update_profile({ avatar: "" }), t('已恢复默认头像。'));
}

/** Leave this browser. */
async function sign_out() {
  await run("logout", () => bridge.admin.logout(), t('已退出登录。'));
}

// A paired device on the online site (no account login) forgets its local pairing here to switch computers or sign out.
const forget_open = ref(false);
const forget_items = computed(() => [
  t('本浏览器将清除与电脑的配对记录，要再用须重新扫码或输入配对码。'),
  t('已经在运行的工作和已改动的文件不会撤回。'),
]);
function forget_device() {
  bridge.device.forget();
  bridge.notify("info", t('已退出此设备。'));
}

// ---- Logins on other devices, and the password: an online site only; the local site has no account. ----
const sessions = ref(null);

/** Read the live logins; shown on demand, since each read touches the website's database. */
function load_sessions() {
  return run("sessions", async () => { sessions.value = await bridge.admin.sessions(); });
}

/** End one other login, or all others, then show the list again. */
async function end_sessions(target, message) {
  if (await run("revoke", () => bridge.admin.revoke(target), message)) await load_sessions();
}

// ---- Computers bound to a self-hosted site that others reach; the one running the AI binds itself with a one-time command. ----
const SETUP_POLL_MS = 3000;
const machines = computed(() => account.value.machines);
const setup = ref(null);
const releasing = ref(null), releasing_open = ref(false);
let setup_timer = null;
const site_origin = () => window.location.origin;

watch(() => Boolean(account.value.pairing && state_key.value === "profile"), (shown) => {
  if (shown) bridge.admin.machines().catch((error) => { if (!machines.value) bridge.notify("error", error.message); });
}, { immediate: true });

/** Show the binding command, and put it away once a new computer appears or it expires. */
function create_setup() {
  return run("setup", async () => {
    const known = new Set((await bridge.admin.machines()).map((item) => item.id));
    setup.value = await bridge.admin.create_machine_setup();
    clearInterval(setup_timer);
    setup_timer = setInterval(async () => {
      const bound = Date.now() < setup.value?.expires_at
        ? await bridge.admin.machines().then((list) => list.some((item) => !known.has(item.id)), () => false) : null;
      if (bound === false) return;
      clearInterval(setup_timer);
      setup.value = null;
      if (bound) bridge.notify("info", t("电脑已绑定"));
    }, SETUP_POLL_MS);
  });
}

async function copy_setup() {
  try {
    await bridge.copy_text(setup.value.command);
    bridge.notify("info", t("已复制"));
  } catch (error) { bridge.notify("error", error.message); }
}

function ask_release(item) {
  releasing.value = item;
  releasing_open.value = true;
}
const release_items = computed(() => [t("网站不再向这台电脑转交操作，配对过的设备也操作不了它。"),
  t("要清掉电脑上的连接记录，在那台电脑上运行 codiscuss local disconnect {site}。", { site: site_origin() })]);
const release = (item) => run("release", () => bridge.admin.release_machine(item.id), t("电脑已解绑"));

onUnmounted(() => clearInterval(setup_timer));

const device_label = (agent) => bridge.device.label(agent);

function seen(seconds) {
  return format_datetime(seconds * 1000, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const password_form = reactive({ current_password: "", password: "", confirm: "" });
async function save_password() {
  const submitted = { ...password_form };
  if (await run("password", () => bridge.admin.change_password(submitted), t('密码已更改，其他设备已退出登录。'))) {
    for (const field of Object.keys(submitted)) if (password_form[field] === submitted[field]) password_form[field] = "";
    if (sessions.value) await load_sessions();
  }
}
</script>

<template>
  <section class="account-settings" aria-labelledby="account-heading">
    <h3 id="account-heading">{{ t('账号') }}</h3>
    <div class="account-settings-body">
    <div v-if="state_key === 'loading'" class="dialog-form" role="status" :aria-label="t('正在读取账号状态…')">
      <USkeleton class="h-4 w-3/4" />
      <div v-for="row in 3" :key="row" class="grid gap-2" aria-hidden="true">
        <USkeleton class="h-4 w-24" />
        <USkeleton class="h-9 w-full" />
      </div>
      <USkeleton class="ml-auto h-9 w-24" />
    </div>
    <DeviceSettings v-else-if="state_key === 'unpaired'" />

    <form v-else-if="state_key === 'register' || state_key === 'login'" class="dialog-form account-form" :aria-label="state_key === 'register' ? t('设置管理员账号') : t('登录管理员账号')" @submit.prevent="submit_auth">
      <p class="fine-print account-intro">
        <template v-if="state_key === 'register'">{{ t('设置站点管理员账号：名称和头像对所有访客可见，登录后可在没有房间凭据的浏览器中存档、恢复、删除房间。') }}</template>
        <template v-else>{{ t('登录后查看和管理本站房间。') }}</template>
      </p>
      <UFormField :label="t('用户名')" :description="state_key === 'register' ? t('1–30 个字符，也是公开显示的名称') : undefined" required>
        <UInput v-model="auth_form.username" autocomplete="username" :maxlength="30" required class="w-full" :aria-label="t('用户名')" />
      </UFormField>
      <UFormField :label="t('密码')" :description="state_key === 'register' ? t('8–128 个字符') : undefined" required>
        <UInput v-model="auth_form.password" type="password" :autocomplete="state_key === 'register' ? 'new-password' : 'current-password'" :maxlength="128" required class="w-full" :aria-label="t('密码')" />
      </UFormField>
      <template v-if="state_key === 'register'">
        <UFormField :label="t('确认密码')" required>
          <UInput v-model="auth_form.confirm" type="password" autocomplete="new-password" :maxlength="128" required class="w-full" :aria-label="t('确认密码')" />
        </UFormField>
        <UFormField :label="t('注册令牌')" required>
          <UInput v-model="auth_form.setup_key" type="password" autocomplete="off" required :disabled="register_blocked" class="w-full" :aria-label="t('注册令牌')" />
        </UFormField>
        <p v-if="register_blocked" class="account-message is-error" role="status">{{ t('尚无可用的注册令牌。请在部署网站的电脑上运行') }} <code>codiscuss token</code>{{ t('，再刷新本页；本地版也可设置环境变量 DISCUSS_ADMIN_SETUP_KEY 后重启。') }}</p>
        <p v-else class="fine-print">{{ t('首个注册者需要令牌，防止他人抢注：在部署网站的电脑上运行') }} <code>codiscuss token</code> {{ t('获取（一次性）；本地版也可用服务端启动日志里的安装令牌。密码只由你自己保管，本机不保存。忘记密码：本地版运行') }} <code>python server.py --reset-admin</code> {{ t('后重新注册；Cloudflare 版需清空管理员表（见部署文档）。') }}</p>
      </template>
      <p v-else class="fine-print">{{ t('忘记密码：本地版运行') }} <code>python server.py --reset-admin</code> {{ t('后重新注册；Cloudflare 版需清空管理员表（见部署文档）。') }}</p>
      <div class="account-actions">
        <UButton type="submit" class="channel-primary-button" :label="state_key === 'register' ? t('创建并登录') : t('登录')" :loading="busy === 'register' || busy === 'login'" :disabled="Boolean(busy) || register_blocked" />
      </div>
    </form>

    <div v-else class="account-profile">
      <!-- Avatar beside the name, its two buttons under the field: the identity takes one compact block, not three rows. -->
      <div class="account-identity">
        <UAvatar :src="bridge.identities['用户'].icon" :alt="t('{value1} 的头像', { value1: bridge.display_name('用户') })" size="lg" class="channel-avatar user account-avatar" />
        <div class="account-identity-fields">
          <form class="dialog-form account-form" :aria-label="t('显示名称')" @submit.prevent="save_name">
            <UFormField :label="t('显示名称')"><div class="account-name-row"><UInput v-model="display_name" autocomplete="username" :maxlength="30" :placeholder="default_name" required class="w-full" :aria-label="t('显示名称')" /><UButton type="submit" class="account-icon-action" icon="i-lucide-check" :label="t('保存名称')" :aria-label="t('保存名称')" :title="t('保存名称')" color="neutral" variant="soft" :loading="busy === 'name'" :disabled="Boolean(busy) || !name_changed || !display_name.trim()" /></div></UFormField>
          </form>
          <div class="account-avatar-actions">
            <input ref="avatar_input" type="file" accept="image/*" class="account-file" tabindex="-1" aria-hidden="true" @change="choose_avatar">
            <UButton :label="t('更换头像')" :aria-label="t('更换头像')" :title="t('更换头像')" icon="i-lucide-image-up" color="neutral" variant="outline" class="pb-action account-icon-action" size="xs" :loading="busy === 'avatar'" :disabled="Boolean(busy)" @click="avatar_input.click()" />
            <UButton :label="t('恢复默认头像')" :aria-label="t('恢复默认头像')" :title="t('恢复默认头像')" icon="i-lucide-rotate-ccw" class="account-icon-action" color="neutral" variant="ghost" size="xs" :disabled="Boolean(busy) || !profile?.avatar" @click="reset_avatar" />
          </div>
        </div>
      </div>

      <section v-if="account.pairing" class="account-devices" aria-labelledby="account-computers-heading">
        <h4 id="account-computers-heading">{{ t('绑定电脑') }}</h4>
        <p class="fine-print">{{ t('绑定运行 AI 的电脑后，在那台电脑的本机网页“设置 → 账号与设备 → 添加设备”扫码，设备才能操作它。') }}</p>
        <!-- The buttons come first, so neither the command nor a computer list arriving later moves them. -->
        <div class="account-setup-actions">
          <UButton :label="setup ? t('重新生成') : t('生成令牌')" icon="i-lucide-key-round" color="neutral" variant="outline" class="pb-action" size="sm" :loading="busy === 'setup'" :disabled="Boolean(busy)" @click="create_setup" />
          <UButton v-if="setup" :label="t('复制命令')" icon="i-lucide-copy" color="neutral" variant="soft" size="sm" @click="copy_setup" />
        </div>
        <div v-if="setup" class="account-setup" role="status">
          <code>{{ setup.command }}</code>
          <p class="fine-print">{{ t('在运行 AI 的电脑上执行；{time} 前有效，只能用一次。', { time: seen(setup.expires_at / 1000) }) }}</p>
        </div>
        <ul v-if="machines?.length" class="account-device-list">
          <li v-for="item in machines" :key="item.id">
            <span><strong>{{ item.name }}</strong><small>{{ item.online ? t('在线') : t('离线') }}</small></span>
            <UButton :label="t('解绑')" color="neutral" variant="ghost" size="xs" :disabled="Boolean(busy)" @click="ask_release(item)" />
          </li>
        </ul>
        <ConfirmDialog v-model:open="releasing_open" :title="t('解绑「{value1}」', { value1: releasing?.name || '' })" :items="release_items"
          :confirm-label="t('解绑')" danger @confirm="release(releasing)" />
      </section>
      <!-- A hosted account signs in at the entry, not with paired devices: it signs out there, and its password is reset by
           whoever opened the account. -->
      <section v-if="view.launch.projects_restricted && via_entry" class="account-devices" aria-labelledby="account-entry-heading">
        <h4 id="account-entry-heading">{{ t('登录') }}</h4>
        <p class="fine-print">{{ t('你用开通时拿到的账号名和密码登录。忘记密码或想换密码，请联系为你开通服务的人重设；重设后所有设备上的登录都会失效。') }}</p>
        <form method="post" action="/_entry/logout"><UButton type="submit" :label="t('退出登录')" icon="i-lucide-log-out" color="neutral" variant="outline" class="pb-action" size="sm" /></form>
      </section>
      <DeviceSettings v-else-if="!view.launch.projects_restricted" />
      <section v-if="account.devices && !account.local" class="account-devices" aria-labelledby="account-exit-device-heading">
        <h4 id="account-exit-device-heading">{{ t('当前设备') }}</h4>
        <p class="fine-print">{{ t('退出后将清除本浏览器的配对记录，下次使用需重新扫码或输入配对码。') }}</p>
        <div class="account-actions">
          <UButton :label="t('退出此设备')" icon="i-lucide-log-out" color="neutral" variant="outline" class="pb-action" size="sm" :disabled="Boolean(busy)" @click="forget_open = true" />
        </div>
        <ConfirmDialog v-model:open="forget_open" :title="t('退出此设备')" :items="forget_items"
          :confirm-label="t('退出此设备')" danger @confirm="forget_device" />
      </section>
      <template v-if="!account.local && !account.devices">
        <section class="account-devices" aria-labelledby="account-devices-heading">
          <h4 id="account-devices-heading">{{ t('网站登录') }}</h4>
          <p class="fine-print">{{ t('登录一周不用或满一个月会自动失效。看到不认识的登录时，退出它并更改密码。没有配对的设备即使登录了网站，也操作不了电脑。') }}</p>
          <UButton v-if="!sessions" :label="t('查看网站登录')" color="neutral" variant="soft" size="sm" :loading="busy === 'sessions'" :disabled="Boolean(busy)" @click="load_sessions" />
          <template v-else>
            <ul class="account-device-list">
              <li v-for="item in sessions" :key="item.id">
                <span><strong>{{ device_label(item.label) }}</strong><small>{{ item.current ? t('当前设备') : t('最近使用 {value1}', { value1: seen(item.last_seen) }) }}</small></span>
                <UButton v-if="!item.current" :label="t('退出')" color="neutral" variant="ghost" size="xs" :disabled="Boolean(busy)" @click="end_sessions({ id: item.id }, t('该设备已退出登录。'))" />
              </li>
            </ul>
            <UButton v-if="sessions.length > 1" :label="t('退出其他所有设备')" color="neutral" variant="outline" class="pb-action" size="sm" :loading="busy === 'revoke'" :disabled="Boolean(busy)" @click="end_sessions({ others: true }, t('其他设备已全部退出登录。'))" />
          </template>
        </section>
        <form class="dialog-form account-form" :aria-label="t('更改密码')" @submit.prevent="save_password">
          <h4>{{ t('更改密码') }}</h4>
          <UFormField :label="t('当前密码')" required><UInput v-model="password_form.current_password" type="password" autocomplete="current-password" :maxlength="128" required class="w-full" :aria-label="t('当前密码')" /></UFormField>
          <UFormField :label="t('新密码')" :description="t('8–128 个字符；更改后其他设备都会退出登录')" required><UInput v-model="password_form.password" type="password" autocomplete="new-password" :maxlength="128" required class="w-full" :aria-label="t('新密码')" /></UFormField>
          <UFormField :label="t('确认新密码')" required><UInput v-model="password_form.confirm" type="password" autocomplete="new-password" :maxlength="128" required class="w-full" :aria-label="t('确认新密码')" /></UFormField>
          <div class="account-actions"><UButton type="submit" :label="t('更改密码')" color="neutral" variant="soft" :loading="busy === 'password'" :disabled="Boolean(busy) || !password_form.current_password || !password_form.password" /></div>
        </form>
        <div class="account-signout account-actions"><UButton :label="t('退出登录')" icon="i-lucide-log-out" color="neutral" variant="outline" class="pb-action" size="sm" :loading="busy === 'logout'" :disabled="Boolean(busy)" @click="sign_out" /></div>
      </template>
    </div>
    <section v-if="can_set_storage && storage" class="account-devices" aria-labelledby="account-object-storage">
      <h4 id="account-object-storage">{{ t("云空间（对象存储）") }} <small v-if="uses_admin_storage || (saved_storage_key && storage.managed)">· {{ t("管理员提供") }}</small></h4>
      <p v-if="uses_admin_storage" class="account-storage-note">{{ t("本账号使用管理员的云空间，由管理员在管理面板设置，不需要填写 Key。") }}</p>
      <template v-else>
        <UFormField :label="t('存储类型')" class="w-full">
          <div class="account-storage-providers" role="group" :aria-label="t('存储类型')">
            <UButton v-for="item in storage_providers" :key="item.value" :label="item.label" :aria-pressed="storage_provider === item.value" :color="storage_provider === item.value ? 'primary' : 'neutral'" :variant="storage_provider === item.value ? 'soft' : 'outline'" size="sm" :disabled="Boolean(storage_busy)" @click="choose_storage_provider(item.value)" />
          </div>
        </UFormField>
        <UFormField :label="storage_provider === 's3' ? t('服务地址') : t('资源中心地址')" class="w-full">
          <UInput v-model="storage_url" type="url" :placeholder="storage_provider === 's3' ? 'https://example.com:9443' : undefined" :disabled="Boolean(storage_busy)" :aria-label="storage_provider === 's3' ? t('服务地址') : t('资源中心地址')" class="w-full" />
        </UFormField>
        <UFormField :help="storage_provider === 's3' ? t('区域按服务端设置填写，没有要求时留空（默认 us-east-1）。') : t('资源中心不需要区域和存储桶。')" class="w-full">
          <div class="account-storage-pair">
            <UFormField :label="t('区域')"><UInput v-model="storage_s3.region" placeholder="us-east-1" :disabled="Boolean(storage_busy) || storage_provider !== 's3'" :aria-label="t('区域')" class="w-full" /></UFormField>
            <UFormField :label="t('存储桶')"><UInput v-model="storage_s3.bucket" :disabled="Boolean(storage_busy) || storage_provider !== 's3'" :aria-label="t('存储桶')" class="w-full" /></UFormField>
          </div>
        </UFormField>
        <UFormField :label="storage_provider === 's3' ? t('Access Key 与 Secret Key') : t('对象存储 Key')" class="w-full">
          <form v-if="storage_provider === 's3'" class="account-storage-keys" @submit.prevent="save_storage_s3">
            <UInput v-model="storage_s3.access_key" autocomplete="off" spellcheck="false" data-1p-ignore data-lpignore="true" :placeholder="saved_storage_key ? t('已保存，留空不改') : 'Access Key'" :disabled="Boolean(storage_busy)" :aria-label="t('Access Key')" class="w-full" />
            <UInput v-model="storage_s3.secret_key" type="password" autocomplete="new-password" spellcheck="false" data-1p-ignore data-lpignore="true" :placeholder="saved_storage_key ? t('已保存，留空不改') : 'Secret Key'" :disabled="Boolean(storage_busy)" :aria-label="t('Secret Key')" class="w-full" />
            <UButton type="submit" :label="t('保存')" :loading="storage_busy === 's3'" :disabled="Boolean(storage_busy)" color="neutral" variant="soft" />
          </form>
          <SecretKeyInput v-else :key="`${normalized_storage_url()} ${storage.api_key_ref}`" :save="save_storage_key" :saved="Boolean(saved_storage_key)" :disabled="Boolean(storage_busy) || !normalized_storage_url()" :label="t('对象存储 Key')" :placeholder="t('填写 Key，失焦或回车保存')" @error="(error) => bridge.notify('error', error.message)" />
        </UFormField>
      </template>
      <!-- A hosted account's quota is the computer owner's to set (management panel); a self-hosted site's is set here. -->
      <UFormField v-for="field in storage_fields" :key="field.key" :label="field.label" :help="field.key === 'quota_mib' && !site_storage ? t('由管理员在管理面板设置。') : field.help" class="w-full">
        <UInput v-model.number="storage_values[field.key]" type="number" :min="field.min" :max="field.max" step="1" :disabled="Boolean(storage_busy) || field.key === 'quota_mib' && !site_storage" :aria-label="field.label" class="w-32" @change="save_storage_field(field)" />
      </UFormField>
      <div class="account-actions">
        <UButton v-if="!uses_admin_storage" :label="t('测试连接')" :loading="storage_busy === 'test'" :disabled="Boolean(storage_busy) || !saved_storage_key" color="neutral" variant="soft" size="sm" @click="manage_storage('test')" />
        <UButton v-if="!uses_admin_storage" :label="t('清除')" :loading="storage_busy === 'clear'" :disabled="Boolean(storage_busy) || !storage.configured" color="neutral" variant="ghost" size="sm" @click="manage_storage('clear')" />
      </div>
      <p v-if="storage.configured" class="account-storage-note">{{ t("在文件页的“云空间”里管理文件。") }}</p>
    </section>
    </div>
    <AvatarCropModal v-model:open="crop_open" :file="crop_file" :busy="busy === 'avatar'" @confirm="confirm_avatar" />
  </section>
</template>

<style scoped>
.account-settings-body { display: grid; align-content: start; gap: 12px; }
.account-devices { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.account-setup { width: 100%; }
.account-setup code { display: block; padding: 8px; border: 1px solid var(--ui-border); border-radius: 8px; font-size: 12px; overflow-wrap: anywhere; user-select: all; }
.account-setup p { margin: 4px 0 0; }
.account-setup-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.account-storage-note { margin: 0; color: var(--ui-text-muted); font-size: 12px; line-height: 1.5; }
.account-storage-providers { display: flex; flex-wrap: wrap; gap: 6px; }
.account-storage-pair { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px; }
.account-storage-keys { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: 8px; margin: 0; }
.account-devices h4, .account-form h4 { margin: 0; color: var(--ui-text-highlighted); font-size: 13px; font-weight: 600; }
.account-device-list { display: flex; flex-direction: column; gap: 4px; width: 100%; margin: 0; padding: 0; list-style: none; }
.account-device-list li { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 40px; padding: 6px 8px; border: 1px solid var(--ui-border-muted); border-radius: 8px; }
.account-device-list span { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.account-device-list strong { color: var(--ui-text-highlighted); font-size: 13px; font-weight: 500; }
.account-device-list small { color: var(--ui-text-muted); font-size: 11px; }
</style>
