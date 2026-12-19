<script setup>
/**
 * This computer's parts of hosting, shown on the overview with hosting on: the two external ways hosted accounts sign in at
 * ("使用当前入口" over the bound self-hosted entry, or "Cloudflare 隧道（自有域名）" direct from the owner's Cloudflare domain).
 * The entry's own port listens on this computer alone and is never an address to give anyone (user 2026-11-18, #4720).
 */
import { computed, inject, ref } from "vue";
import { call } from "./api.js";
import EntryWayCard from "./EntryWayCard.vue";
import RelayReconnect from "./RelayReconnect.vue";
import TunnelDialog from "./TunnelDialog.vue";
import { locale, t } from "../i18n.js";

const { state, reload, notify, choose } = inject("panel");
const entry = computed(() => state.value.entry || { running: false, port: 0, public_url: "", relay_enabled: false, tunnel_enabled: false, relay: {} });
const entry_busy = ref(""), tunnel_open = ref(false), steps_open = ref(false);

const DOCS = locale === "en"
  ? "https://github.com/huyan1458/co_discuss/blob/main/docs/en/deployment.md"
  : "https://github.com/huyan1458/co_discuss/blob/main/docs/deployment.md";
const HOSTED_DOCS = locale === "en" ? `${DOCS}#hosted-account-sign-in-domain` : `${DOCS}#托管账号独立登录域名`;

const WAYS = [
  {
    key: "relay",
    icon: "i-lucide-cloud",
    label: t("使用当前入口"),
    note: t("复用“远程访问”页绑定的自建入口，为托管账号提供独立登录网址。"),
    turned_on: t("已开启当前入口托管登录"),
    turned_off: t("已关闭当前入口托管登录"),
  },
  {
    key: "tunnel",
    icon: "i-lucide-globe",
    label: t("Cloudflare 隧道（自有域名）"),
    note: t("通过 Cloudflare 隧道直连这台电脑，需要有托管在 Cloudflare 上的域名。"),
    turned_on: t("已开启 Cloudflare 隧道"),
    turned_off: t("已关闭 Cloudflare 隧道"),
  },
];

const enabled = (way) => Boolean(entry.value[`${way}_enabled`]);
const ways_on = computed(() => WAYS.filter((item) => enabled(item.key)));
// With both on, new accounts are given the owner's domain: direct, and outside the Workers quota.
const default_way = computed(() => (ways_on.value.length > 1 ? "tunnel" : ""));

const relay_reason = computed(() => {
  const explicit = entry.value.relay?.reason;
  if (explicit) return explicit;
  if (!state.value.online_site) return "not_bound";
  if (entry.value.relay?.supported === false) {
    return state.value.remote?.kind === "official" ? "official_unsupported" : "missing_hosted_url";
  }
  if (state.value.remote?.kind === "official" && entry.value.relay?.supported !== true) return "official_unsupported";
  return "";
});

const relay_supported = computed(() => {
  if (!state.value.online_site) return false;
  if (typeof entry.value.relay?.supported === "boolean") return entry.value.relay.supported;
  return relay_reason.value === "";
});

// Allowing the owner to turn off an already-enabled toggle even if the underlying entry became unsupported.
const can_toggle = (way) => (way === "relay" ? (relay_supported.value || enabled("relay")) : Boolean(entry.value.tunnel));
const prepared = (way) => (way === "relay" ? relay_supported.value : Boolean(entry.value.tunnel));

const CHECKING = { label: t("检查中…"), tag: "is-gray", hint: "" };
const tunnel_state = computed(() => {
  if (!entry.value.checked) return CHECKING;
  const tunnel = entry.value.tunnel;
  if (tunnel?.connected) return { label: t("已连接"), tag: "is-green", hint: "" };
  if (tunnel?.running) return { label: t("连接中"), tag: "is-amber", hint: t("cloudflared 已运行但还没连上 Cloudflare：刚启动时稍等片刻；持续如此请检查网络与代理是否放行 *.cloudflare.com、*.argotunnel.com，日志在数据目录 tunnel.log") };
  return { label: t("未运行"), tag: "is-amber", hint: entry.value.running ? t("管理面板每分钟会自动拉起一次；持续如此请查看数据目录 tunnel.log") : t("登录入口启动后隧道随之启动") };
});

const relay_state = computed(() => {
  if (!entry.value.checked) return CHECKING;
  const problem = entry.value.relay?.problem || "";
  return problem ? { label: t("暂时打不开"), tag: "is-amber", hint: problem } : { label: t("可以访问"), tag: "is-green", hint: "" };
});

function detail(way) {
  if (way === "relay" && (prepared("relay") || enabled("relay"))) {
    return entry.value.relay?.link ? { text: entry.value.relay.link, address: entry.value.relay.link, state: enabled("relay") ? relay_state.value : null } : null;
  }
  if (way === "tunnel" && prepared("tunnel")) {
    return { text: entry.value.public_url, address: entry.value.public_url, state: enabled("tunnel") ? tunnel_state.value : null };
  }
  return null;
}

function relay_note() {
  if (relay_reason.value === "official_unsupported") {
    return t("当前官方中转可供你扫码访问，未开放这台电脑的托管账号登录。已有 Cloudflare 托管域名？可开启隧道，保留现有手机配对。也可以部署支持账号登录的自建入口。");
  }
  if (relay_reason.value === "missing_hosted_url") {
    return t("当前自建入口尚未配置独立的托管登录域名（HOSTED_ENTRY_URL，须与主入口不同域名以隔离已配对设备密钥）。配置后即可开启。");
  }
  if (relay_reason.value === "not_bound") {
    return t("这台电脑尚未绑定支持托管登录的自建入口。已有 Cloudflare 域名可直接配置右侧隧道，或前往“远程访问”启用自建入口。");
  }
  return t("使用“远程访问”页当前绑定的入口提供托管账号登录。");
}

function way_state(way) {
  if (way === "relay") {
    if (relay_reason.value === "official_unsupported") return { label: t("未开放托管"), tag: "is-gray" };
    if (relay_reason.value === "missing_hosted_url") return { label: t("需配登录域名"), tag: "is-amber" };
    if (relay_reason.value === "not_bound") return { label: t("未绑定"), tag: "is-gray" };
  } else if (!prepared("tunnel")) {
    return { label: t("未配置"), tag: "is-gray" };
  }
  if (!enabled(way)) return { label: t("未开启"), tag: "is-gray" };
  return detail(way)?.state || { label: t("已开启"), tag: "is-green" };
}

async function entry_act(action, body = {}, message = "", busy = action) {
  entry_busy.value = busy;
  try {
    await call(`entry/${action}`, body);
    if (message) notify("info", message);
    await reload();
  } catch (failure) { notify("error", failure.message); }
  finally { entry_busy.value = ""; }
}

function toggle_way(item, on) {
  entry_act("way", { way: item.key, enabled: on }, on ? item.turned_on : item.turned_off, item.key);
}

function configure_tunnel() {
  tunnel_open.value = true;
}

function go_switch_remote() {
  steps_open.value = false;
  choose("remote");
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); notify("info", t("已复制")); } catch { notify("error", t("复制失败，请手动选中复制")); }
}
</script>

<template>
  <div class="panel-note entry-state" :class="{ 'is-amber': ways_on.length && !entry.running }">
    <UIcon :name="ways_on.length && !entry.running ? 'i-lucide-triangle-alert' : 'i-lucide-info'" />
    <div class="entry-status-copy">
      <span :class="{ invisible: ways_on.length }">{{ t('登录入口没有开启自建中转或 Cloudflare 隧道，其他设备打不开') }}</span>
      <span :class="{ invisible: !ways_on.length || entry.running }">{{ t('登录入口未运行，使用者暂时无法登录') }}</span>
      <span :class="{ invisible: !ways_on.length || !entry.running }">{{ t('登录入口已启动') }}</span>
    </div>
    <button type="button" class="panel-button is-primary is-small" :disabled="!ways_on.length || entry.running || Boolean(entry_busy)"
      :title="!ways_on.length ? t('登录入口没有开启自建中转或 Cloudflare 隧道，其他设备打不开') : entry.running ? t('登录入口已启动') : undefined"
      @click="entry_act('start', {}, t('登录入口已启动'))">{{ t('启动') }}</button>
  </div>
  <div class="entry-grid is-two">
    <EntryWayCard v-for="item in WAYS" :key="item.key" :icon="item.icon" :title="item.label" :active="enabled(item.key)"
      :tag="way_state(item.key).label" :tone="way_state(item.key).tag"
      :mark="item.key === default_way ? t('默认') : ''"
      :note="item.key === 'relay' ? relay_note() : item.note"
      :value="detail(item.key)?.text || ''" :hint="detail(item.key)?.state?.hint || ''">
      <template #corner>
        <USwitch :model-value="enabled(item.key)" :loading="entry_busy === item.key" :disabled="!can_toggle(item.key) || Boolean(entry_busy)"
          :title="!can_toggle(item.key) ? way_state(item.key).label : undefined" :aria-label="t('开启或关闭{value1}', { value1: item.label })"
          @update:model-value="(on) => toggle_way(item, on)" />
      </template>
      <template #actions>
        <template v-if="item.key === 'relay'">
          <template v-if="relay_reason === 'official_unsupported'">
            <button type="button" class="panel-button is-outline is-small" @click="configure_tunnel">
              <UIcon name="i-lucide-globe" />{{ t('配置隧道') }}</button>
            <button type="button" class="panel-button is-plain is-small" @click="steps_open = true">
              <UIcon name="i-lucide-book-open" />{{ t('查看自建步骤') }}</button>
          </template>
          <template v-else-if="relay_reason === 'missing_hosted_url'">
            <a class="panel-button is-outline is-small" :href="HOSTED_DOCS" target="_blank" rel="noopener">
              <UIcon name="i-lucide-book-open" />{{ t('查看配置说明') }}</a>
            <button type="button" class="panel-button is-plain is-small" @click="steps_open = true">
              <UIcon name="i-lucide-terminal" />{{ t('配置示例') }}</button>
          </template>
          <template v-else-if="relay_reason === 'not_bound'">
            <button type="button" class="panel-button is-outline is-small" @click="choose('remote')">
              <UIcon name="i-lucide-arrow-right" />{{ t('前往远程访问') }}</button>
          </template>
          <button v-else type="button" class="panel-button is-outline is-small" :disabled="!enabled('relay') || !detail('relay')?.address"
            :title="!enabled('relay') || !detail('relay')?.address ? way_state('relay').label : undefined"
            @click="copy(detail('relay').address)"><UIcon name="i-lucide-copy" />{{ t('复制登录链接') }}</button>
        </template>
        <template v-else>
          <button type="button" class="panel-button is-outline is-small" :disabled="!enabled('tunnel') || !detail('tunnel')?.address"
            :title="!enabled('tunnel') || !detail('tunnel')?.address ? way_state('tunnel').label : undefined"
            @click="copy(detail('tunnel').address)"><UIcon name="i-lucide-copy" />{{ t('复制登录链接') }}</button>
          <RelayReconnect tunnel :disabled="entry_busy === 'tunnel'" />
          <button type="button" class="panel-button is-small" :class="prepared('tunnel') ? 'is-plain' : 'is-outline'" @click="configure_tunnel">
            <UIcon :name="prepared('tunnel') ? 'i-lucide-pencil' : 'i-lucide-settings-2'" />{{ prepared('tunnel') ? t('修改') : t('配置') }}</button>
        </template>
      </template>
    </EntryWayCard>
  </div>

  <TunnelDialog v-model:open="tunnel_open" />

  <UModal :open="steps_open" :title="t('部署支持托管账号登录的自建入口')" @update:open="(open) => { if (!open) steps_open = false; }">
    <template #body>
      <div class="hosted-steps">
        <p class="panel-note"><UIcon name="i-lucide-shield-check" />{{ t('托管账号登录页必须使用与主入口不同的独立域名（HOSTED_ENTRY_URL），由浏览器同源策略将托管页面与你已配对设备的密钥彻底隔离。') }}</p>
        <div class="hosted-step-block">
          <strong>{{ t('1. Docker 自建入口配置 HOSTED_ENTRY_URL') }}</strong>
          <p>{{ t('将主域名（如 relay.example.com）与独立托管登录域名（如 login.example.com）都解析到你的服务器，启动容器时同时传入 DOMAIN 与 HOSTED_ENTRY_URL：') }}</p>
          <pre class="hosted-pre"><code>DOMAIN=relay.example.com
HOSTED_ENTRY_URL=https://login.example.com</code></pre>
        </div>
        <div class="hosted-step-block">
          <strong>{{ t('2. Cloudflare 自建入口') }}</strong>
          <p>{{ t('运行 node scripts/deploy_online.mjs 部署中转与入口 Worker 后，会自动写入独立的 ENTRY_URL，无需额外域名。') }}</p>
        </div>
        <p v-if="relay_reason === 'official_unsupported'" class="panel-note is-amber">
          <UIcon name="i-lucide-triangle-alert" />
          {{ t('提示：切换到自建入口前，当前已配对的手机需在新入口重新扫码，已发出的外部专家邀请链接和接单链接也需重新生成。若希望保留当前官方中转的手机配对，可直接关闭此窗口并点击“配置隧道”。') }}
        </p>
        <div class="panel-form-foot">
          <a class="panel-button is-plain" :href="HOSTED_DOCS" target="_blank" rel="noopener"><UIcon name="i-lucide-book-open" />{{ t('完整部署文档') }}</a>
          <button type="button" class="panel-button is-plain" @click="steps_open = false">{{ t('关闭') }}</button>
          <button v-if="relay_reason === 'official_unsupported'" type="button" class="panel-button is-primary" @click="go_switch_remote">
            <UIcon name="i-lucide-arrow-right" />{{ t('前往远程访问切换') }}</button>
        </div>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.entry-grid.is-two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
@media (max-width: 760px) {
  .entry-grid.is-two { grid-template-columns: minmax(0, 1fr); }
}
.entry-grid.is-two :deep(.way-note) { -webkit-line-clamp: 3; block-size: 3lh; }
.entry-status-copy { display: grid; flex: 1; min-width: 0; }
.entry-status-copy > span { grid-area: 1 / 1; }
.entry-state > button { flex-shrink: 0; }
.hosted-steps { display: flex; flex-direction: column; gap: 12px; font-size: 13px; line-height: 1.6; color: var(--panel-text); }
.hosted-step-block p { margin: 4px 0 6px; color: var(--panel-muted); }
.hosted-pre { margin: 0; padding: 10px 12px; border-radius: 10px; background: var(--panel-tint); font: 12px/1.5 ui-monospace, Consolas, monospace; overflow-x: auto; }
</style>
