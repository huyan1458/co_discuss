<script setup>
/**
 * Block A of "远程访问": the entry this computer is bound to (user 2026-11-19, #5494), named by the way it was set up. Its
 * explanation says only what is true here, by the routes this computer actually takes (#5786): hosted accounts go through
 * the owner's own domain while it is on and through this binding only without one. Binding and switching happen in the
 * way cards below (#36925); here are the region, reconnect, other addresses, access codes for others and unbinding, kept
 * in place and greyed while nothing is bound.
 */
import { computed, inject, ref, watch } from "vue";
import { call } from "./api.js";
import RelayRegion from "./RelayRegion.vue";
import RelayReconnect from "./RelayReconnect.vue";
import { t } from '../i18n.js';
import { relay_health_text } from '../../runner/relay_health_text.mjs';

const emit = defineEmits(["replace"]);
const { state, reload, notify } = inject("panel");
const site = computed(() => state.value.online_site || "");
const kind = computed(() => (site.value ? state.value.remote?.kind || "cloudflare" : ""));
const is_official = computed(() => kind.value === "official");
const relay_broken = computed(() => Boolean(site.value && ["failed", "reconnecting"].includes(state.value.relay_health?.state)));
const KIND_TITLES = { official: t('官方中转'), docker: t('Docker 入口'), cloudflare: t('Cloudflare 入口') };
const title = computed(() => (site.value ? KIND_TITLES[kind.value] || KIND_TITLES.cloudflare : t('未启用')));
const relay = computed(() => relay_health_text(site.value, state.value.relay_health, t));
// The own domain counts as on as the hosted accounts' entry cards judge it (HostingCards.vue): set up and switched on.
const own_domain = computed(() => Boolean(state.value.entry?.tunnel_enabled && state.value.entry?.tunnel));
const usage = computed(() => !state.value.hosting ? t('在外面用其他设备使用这台电脑、邀请外部专家时需要')
  : is_official.value ? (own_domain.value
    ? t('供你在外面使用这台电脑、邀请外部专家及接单；托管账号走 Cloudflare 隧道')
    : t('供你在外面使用这台电脑、邀请外部专家及接单；未开放这台电脑的托管账号登录'))
  // With the relay on beside the domain, accounts get the domain's address yet the relay's still signs them in (#5789).
  : own_domain.value ? (state.value.entry?.relay_enabled ? t('你在外面使用这台电脑、邀请外部专家时经过它；托管账号默认走 Cloudflare 隧道，也可以经它登录')
    : t('只供你自己在外面使用这台电脑、邀请外部专家；托管账号走 Cloudflare 隧道，不经过它'))
    : t('你在外面使用这台电脑，以及托管账号的登录和邀请外部专家，都经过它'));
// The dialog open: "unbind", "make" or "origins".
const dialog = ref(""), busy = ref("");
const entry_protocol = ref(null);
let protocol_seq = 0;

watch(site, async (current) => {
  const seq = ++protocol_seq;
  entry_protocol.value = null;
  if (!current) return;
  try {
    const checked = await call("site/protocol");
    if (seq === protocol_seq && checked?.site === current) entry_protocol.value = checked;
  } catch { /* Non-blocking background check */ }
}, { immediate: true });

const upgrade_command = computed(() => {
  if (is_official.value) return "";
  return state.value.remote?.upgrade_command || entry_protocol.value?.upgrade_command || "";
});
const protocol_outdated = computed(() => Boolean(
  site.value && !is_official.value && entry_protocol.value?.reachable && entry_protocol.value.compatible === false,
));
const protocol_warning = computed(() => protocol_outdated.value
  ? t('入口协议或引导壳过旧，请更新入口以启用网页自动跟版')
  : "");
// Set once unbinding failed to release a hosted account on an entry that cannot be reached: it may then be forced.
const forceable = ref(false);
const rules = ref([]), new_origin = ref(""), subdomains = ref(false);
async function show_origins() {
  try {
    rules.value = (await call('site/origins')).rules;
    subdomains.value = false;
    new_origin.value = '';
    dialog.value = 'origins';
  } catch (error) { notify('error', error.message); }
}
async function change_origin(action, origin) {
  if (action === 'remove' && !window.confirm(t('移除 {origin}？失去所有规则覆盖的设备和配对码将被撤销。', { origin }))) return;
  if (action === 'add' && !subdomains.value && rules.value.some(rule => rule.subdomains)) {
    let canonical;
    try { canonical = new URL(origin).origin; } catch { /* The API reports invalid addresses. */ }
    if (rules.value.some(rule => rule.subdomains && rule.origin === canonical)
        && !window.confirm(t('改为精确匹配后，失去规则覆盖的设备和配对码将被撤销。继续吗？'))) return;
  }
  busy.value = 'origins';
  try {
    rules.value = (await call('site/origins', { action, origin, subdomains: action === 'add' && subdomains.value })).rules;
    subdomains.value = false;
    new_origin.value = '';
  } catch (error) { notify('error', error.message); }
  finally { busy.value = ''; }
}
const maker = ref({ config: "", site: "", made: "" });

/** Run one change to the binding, then show where it left things. */
async function change(action, body, message) {
  busy.value = action;
  try {
    await call(`site/${action}`, body);
    notify("info", message);
    dialog.value = "";
    await reload();
  } catch (failure) {
    if (action === "disconnect" && failure.code === "release_failed") forceable.value = true;
    notify("error", failure.message);
  }
  finally { busy.value = ""; }
}

/** The access code maker starts from the deployment config and site last used here. */
async function start_making() {
  const saved = await call("site/code").catch(() => ({}));
  maker.value = { config: saved.config || "", site: saved.site || site.value, made: "" };
  dialog.value = "make";
}

async function make() {
  busy.value = "make";
  try { maker.value.made = (await call("site/code", { config: maker.value.config.trim(), site: maker.value.site.trim() })).code; }
  catch (failure) { notify("error", failure.message); }
  finally { busy.value = ""; }
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); notify("info", t('已复制')); } catch { notify("error", t('复制失败，请手动选中复制')); }
}
const close = (open) => { if (!open) dialog.value = ""; };
// The row keeps what is read or used often (region, reconnect); setup and unbinding wait behind "⋯".
const more_items = computed(() => [
  ...(protocol_outdated.value && upgrade_command.value ? [[{
    label: t('复制入口升级命令'),
    icon: "i-lucide-terminal",
    onSelect: () => copy(upgrade_command.value),
  }]] : []),
  [{ label: t('其他访问地址'), icon: "i-lucide-globe", onSelect: show_origins },
    ...(is_official.value ? [] : [{ label: t('生成接入码'), icon: "i-lucide-ticket", description: t('在部署线上网站的电脑上，为其他电脑生成绑定用的接入码'), disabled: Boolean(busy.value), onSelect: start_making }])],
  [{ label: is_official.value ? t('重新绑定') : t('更换入口'), icon: "i-lucide-arrow-left-right", disabled: Boolean(busy.value), onSelect: () => emit("replace") },
    { label: t('解绑'), icon: "i-lucide-unlink", color: "error", disabled: Boolean(busy.value), onSelect: () => { forceable.value = false; dialog.value = "unbind"; } }],
]);
</script>

<template>
  <div class="panel-row site-row">
    <div class="panel-tile"><UIcon name="i-lucide-cloud" /></div>
    <div class="panel-main">
      <div class="panel-title">{{ title }} <span class="panel-tag" :class="relay.tone">{{ relay.label }}</span></div>
      <!-- One line in every state, so the way cards below keep their place (#37028): a state worth reading takes the place
           of the explanation, in its colour; connected says nothing. The full text is in the tooltip. -->
      <span class="panel-sub site-sub" :class="(relay.detail || protocol_warning) ? (relay.detail ? relay.tone : 'is-amber') : ''" :role="(relay.detail || protocol_warning) ? 'status' : undefined"
        :title="site ? `${site} · ${relay.detail || protocol_warning || usage}` : usage"><template v-if="site">{{ site }} · </template>{{ relay.detail || protocol_warning || usage }}</span>
    </div>
    <!-- The same controls in the same places bound or not: unbound they are greyed, and binding is in the cards below. -->
    <div class="panel-side" :title="site ? undefined : t('未启用')">
      <button v-if="relay_broken" type="button" class="panel-button is-outline is-small" :disabled="Boolean(busy)"
        @click="emit('replace')"><UIcon name="i-lucide-arrow-left-right" />{{ is_official ? t('重新绑定') : t('更换入口') }}</button>
      <button v-if="protocol_outdated && upgrade_command" type="button" class="panel-button is-outline is-small"
        :title="upgrade_command" @click="copy(upgrade_command)"><UIcon name="i-lucide-copy" />{{ t('复制升级命令') }}</button>
      <RelayRegion :disabled="!site || kind !== 'cloudflare'" :title="site && kind !== 'cloudflare' ? t('Docker 与官方中转使用服务器所在地区') : undefined" />
      <RelayReconnect :disabled="Boolean(busy)" />
      <UDropdownMenu :items="more_items" :content="{ align: 'end' }" :disabled="!site">
        <button type="button" class="panel-icon-button" :disabled="!site" :title="site ? t('更多操作') : t('未启用')" :aria-label="t('更多操作')"><UIcon name="i-lucide-ellipsis" /></button>
      </UDropdownMenu>
    </div>
  </div>

  <UModal :open="dialog === 'origins'" :title="t('其他访问地址')" :description="t('这个地址的服务器负责提供网页，能使用在此配对的设备权限。只添加你信任的地址。')" @update:open="close">
    <template #body>
      <form class="site-form" @submit.prevent="change_origin('add', new_origin)">
        <div v-for="rule in rules" :key="rule.origin" class="panel-row"><span class="panel-main">{{ rule.origin }} <small v-if="rule.subdomains">{{ t('包含子域名') }}</small></span>
          <button type="button" class="panel-button is-plain is-small" :disabled="Boolean(busy)" @click="change_origin('remove', rule.origin)">{{ t('移除') }}</button>
        </div>
        <label class="panel-field">{{ t('配对地址') }}<input v-model="new_origin" required type="url" class="panel-input" placeholder="https://relay.example.com"></label>
        <label><input v-model="subdomains" type="checkbox"> {{ t('包含子域名') }}</label>
        <small v-if="subdomains">{{ t('该域名下任何子站被他人控制，都可能导致在那里配对的设备权限被使用。每个子域名仍需单独配对。') }}</small>
        <div class="panel-form-foot"><button type="submit" class="panel-button is-primary" :disabled="!new_origin.trim() || Boolean(busy)">{{ t('添加') }}</button></div>
      </form>
    </template>
  </UModal>

  <UModal :open="dialog === 'unbind'" :title="t('解绑当前入口')" @update:open="close">
    <template #body>
      <p class="panel-note"><UIcon name="i-lucide-triangle-alert" />{{ t('解绑后，已配对的设备不能再从 {value1} 连到这台电脑；之后重新绑定需要重新启用或使用新的绑定令牌。', { value1: site }) }}</p>
      <p v-if="forceable" class="panel-note is-amber"><UIcon name="i-lucide-triangle-alert" />{{ t('入口连不上，托管账号没能释放。强制解绑时本机照常移除这些账号的绑定，入口服务器上它们的记录会残留。') }}</p>
      <div class="panel-form-foot">
        <button type="button" class="panel-button is-plain" @click="dialog = ''">{{ t('取消') }}</button>
        <button type="button" class="panel-button is-primary" :disabled="Boolean(busy)" @click="change('disconnect', forceable ? { force: true } : {}, t('已解绑当前入口'))"><UIcon v-if="busy === 'disconnect'" name="i-lucide-loader" class="animate-spin" />{{ forceable ? t('强制解绑') : t('解绑') }}</button>
      </div>
    </template>
  </UModal>

  <UModal :open="dialog === 'make'" :title="t('生成接入码')" :description="t('仅在部署 Cloudflare 入口的电脑上使用')" @update:open="close">
    <template #body>
      <div class="site-form">
        <label class="panel-field">{{ t('部署配置') }}<input v-model="maker.config" class="panel-input" placeholder="D:\…\ai_co_discuss\.wrangler\deploy\wrangler.jsonc" spellcheck="false" />
          <small>{{ t('源码仓库里线上站点的私有部署配置；这台电脑须已登录 wrangler。') }}</small></label>
        <label class="panel-field">{{ t('线上网站地址') }}<input v-model="maker.site" class="panel-input" placeholder="https://xxx.pages.dev" spellcheck="false" /></label>
        <div v-if="maker.made" class="panel-secret site-made"><span>{{ maker.made }}</span>
          <button type="button" class="panel-icon-button" :aria-label="t('复制接入码')" @click="copy(maker.made)"><UIcon name="i-lucide-copy" /></button></div>
        <small v-if="maker.made" class="site-hint">{{ t('发给要绑定的电脑，在它的管理面板“远程访问 → Cloudflare 入口 → 启用”里粘贴。只能用一次；再生成一个会让之前没用过的作废。') }}</small>
        <div class="panel-form-foot">
          <button type="button" class="panel-button is-plain" @click="dialog = ''">{{ t('关闭') }}</button>
          <button type="button" class="panel-button is-primary" :disabled="!maker.config.trim() || !maker.site.trim() || Boolean(busy)" @click="make">
            <UIcon v-if="busy === 'make'" name="i-lucide-loader" class="animate-spin" />{{ t('生成') }}</button>
        </div>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.panel-row .site-sub { white-space: nowrap; }
.site-sub.is-amber { color: var(--panel-amber); }
/* Phones: the actions take their own line under the text instead of squeezing it into a narrow column. */
@media (max-width: 640px) {
  .site-row { flex-wrap: wrap; }
  .site-row > .panel-main { flex-basis: calc(100% - 54px); }
  .site-row > .panel-side { width: 100%; padding-left: 54px; }
  .site-row > .panel-side > .relay-region { flex: 1; min-width: 0; }
}
@media (max-width: 400px) {
  .site-row > .panel-side { padding-left: 0; flex-wrap: wrap; }
  .site-row > .panel-side > .relay-region { flex-basis: 100%; }
}
.site-form { display: flex; flex-direction: column; gap: 12px; }
.site-code { height: 72px; padding: 10px 14px; resize: none; font-family: ui-monospace, Consolas, monospace; font-size: 12px; word-break: break-all; }
.site-made { font-size: 12px; letter-spacing: 0; }
.site-made span { overflow-wrap: anywhere; }
.site-hint { color: var(--panel-faint); font-size: 12px; }
</style>
