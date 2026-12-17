<script setup>
/**
 * "远程访问": how this computer is reached from outside, in one page (#36905, #36925). A: the entry in use. B: the ways,
 * side by side, each turned on or switched to with one button. C: the paired devices. The page keeps one frame in every
 * state; only contents and greying change. Binding, switching and unbinding are done here alone.
 */
import { computed, inject, ref } from "vue";
import { call } from "./api.js";
import EntryWayCard from "./EntryWayCard.vue";
import OnlineSiteRow from "./OnlineSiteRow.vue";
import RemoteWayDialog from "./RemoteWayDialog.vue";
import { locale, t } from "../i18n.js";

const { state, notify } = inject("panel");
const site = computed(() => state.value.online_site || "");
const kind = computed(() => (site.value ? state.value.remote?.kind || "cloudflare" : ""));
const devices = computed(() => state.value.remote?.devices || 0);
const DOCS = locale === "en" ? "https://github.com/huyan1458/co_discuss/blob/main/docs/en/deployment.md" : "https://github.com/huyan1458/co_discuss/blob/main/docs/deployment.md";
const WAYS = [
  { key: "docker", icon: "i-lucide-container", title: t("Docker 入口"), note: t("有一台服务器即可，不依赖 Cloudflare"), docs: `${DOCS}#docker` },
  { key: "cloudflare", icon: "i-lucide-cloud", title: t("Cloudflare 入口"), note: t("不用服务器，用免费的 Cloudflare 账号部署"),
    docs: locale === "en" ? `${DOCS}#relay-and-entry` : `${DOCS}#中转与入口` },
];
const button = (key) => (!site.value ? t("启用") : kind.value === key ? t("使用中") : t("切换"));

const dialog = ref({ open: false, way: "", start: "code" });
const choose_way = (way) => { dialog.value = { open: true, way, start: "code" }; };
const add_device = () => { dialog.value = { open: true, way: "", start: "pair" }; };

/** The local page's device list stays the one place to list, revoke and renew devices. */
async function manage_devices() {
  try { await call("service/open", { view: "devices" }); } catch (failure) { notify("error", failure.message); }
}
</script>

<template>
  <section class="remote-page">
    <h3 class="panel-section-title"><UIcon name="i-lucide-radio-tower" />{{ t('当前入口') }}</h3>
    <div class="panel-rows"><OnlineSiteRow /></div>

    <h3 class="panel-section-title"><UIcon name="i-lucide-route" />{{ t('接法') }}</h3>
    <div class="entry-grid">
      <EntryWayCard v-for="way in WAYS" :key="way.key" :icon="way.icon" :title="way.title" :note="way.note"
        :active="kind === way.key" :tag="kind === way.key ? t('使用中') : t('未使用')" :tone="kind === way.key ? 'is-green' : 'is-gray'"
        :value="kind === way.key ? site : ''">
        <template #actions>
          <a class="panel-button is-plain is-small" :href="way.docs" target="_blank" rel="noopener"><UIcon name="i-lucide-book-open" />{{ t('部署说明') }}</a>
          <button type="button" class="panel-button is-small" :class="site ? 'is-outline' : 'is-primary'" :disabled="kind === way.key"
            :title="kind === way.key ? t('正在使用这个入口') : undefined" @click="choose_way(way.key)">
            <UIcon :name="kind === way.key ? 'i-lucide-check' : site ? 'i-lucide-arrow-left-right' : 'i-lucide-power'" />{{ button(way.key) }}</button>
        </template>
      </EntryWayCard>
      <EntryWayCard icon="i-lucide-radio" :title="t('官方中转')" :tag="t('即将提供')" unsupported :note="t('无需部署')" />
    </div>

    <h3 class="panel-section-title"><UIcon name="i-lucide-smartphone" />{{ t('设备') }}</h3>
    <div class="panel-rows">
      <div class="panel-row devices-row">
        <div class="panel-tile"><UIcon name="i-lucide-smartphone" /></div>
        <div class="panel-main">
          <div class="panel-title">{{ t('已配对 {value1} 台设备', { value1: devices }) }}</div>
          <span class="panel-sub">{{ t('手机和其他电脑扫码配对后，经当前入口使用这台电脑。') }}</span>
        </div>
        <div class="panel-side">
          <button type="button" class="panel-button is-outline is-small" :disabled="!site" :title="site ? undefined : t('未启用')" @click="add_device">
            <UIcon name="i-lucide-qr-code" />{{ t('添加设备') }}</button>
          <button type="button" class="panel-button is-plain is-small" :title="t('在本机网页“设置 → 远程访问”查看、撤销设备')" @click="manage_devices">
            <UIcon name="i-lucide-external-link" />{{ t('管理设备') }}</button>
        </div>
      </div>
    </div>

    <RemoteWayDialog v-model:open="dialog.open" :way="dialog.way" :start="dialog.start" />
  </section>
</template>

<style scoped>
/* Phones: the buttons take their own line under the text, as the current entry row does. */
@media (max-width: 640px) {
  .devices-row { flex-wrap: wrap; }
  .devices-row > .panel-main { flex-basis: calc(100% - 54px); }
  .devices-row > .panel-side { width: 100%; padding-left: 54px; }
}
@media (max-width: 400px) {
  .devices-row > .panel-side { padding-left: 0; }
}
</style>
