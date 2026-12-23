<script setup>
/**
 * The administrator's three ways in: the local page, the online site reached from paired devices, and the owner's domain,
 * which is not offered because the local page has no sign-in of its own to put on the internet. Binding to the online
 * site lives on the "远程访问" page (#5494, #36925), since more than this entry needs it; here it only shows.
 */
import { computed, inject } from "vue";
import { call } from "./api.js";
import EntryWayCard from "./EntryWayCard.vue";
import RelayReconnect from "./RelayReconnect.vue";
import { t } from '../i18n.js';
import { relay_health_text } from '../../runner/relay_health_text.mjs';

const { state, notify } = inject("panel");
const service = computed(() => state.value.service || {});
const online_site = computed(() => state.value.online_site || "");
const is_official = computed(() => state.value.remote?.kind === "official");
const relay_note = computed(() => (!online_site.value ? t('在“远程访问”页启用') : is_official.value ? t('使用共议官方中转') : t('使用本机的自建中转')));
const relay = computed(() => relay_health_text(online_site.value, state.value.relay_health, t));

/** Open the local page in the default browser; the panel makes the link, which a protected site requires. */
async function open_local() {
  try {
    await call("service/open", {});
  } catch (failure) { notify("error", failure.message); }
}
</script>

<template>
  <div class="entry-grid">
    <EntryWayCard icon="i-lucide-monitor" :title="t('本地网页')" :active="Boolean(service.url)" :tag="service.url ? t('可用') : t('未运行')" :tone="service.url ? 'is-green' : 'is-gray'"
      :note="t('在这台电脑上打开，不需要账号。')" :value="service.url">
      <template #actions>
        <button type="button" class="panel-button is-outline is-small" :disabled="!service.url" :title="!service.url ? t('未运行') : undefined" @click="open_local"><UIcon name="i-lucide-external-link" />{{ t('打开') }}</button>
      </template>
    </EntryWayCard>
    <EntryWayCard icon="i-lucide-cloud" :title="t('远程访问')" :active="Boolean(online_site)" :tag="relay.label" :tone="relay.tone"
      :note="relay_note" :value="online_site"
      :hint="relay.detail">
      <template #actions>
        <a v-if="online_site" class="panel-button is-outline is-small" :href="online_site" target="_blank" rel="noopener"><UIcon name="i-lucide-external-link" />{{ t('打开') }}</a>
        <button v-else type="button" class="panel-button is-outline is-small" disabled :title="t('未绑定')"><UIcon name="i-lucide-external-link" />{{ t('打开') }}</button>
        <RelayReconnect />
      </template>
    </EntryWayCard>
    <EntryWayCard icon="i-lucide-globe" :title="t('Cloudflare 隧道')" :tag="t('不支持')" unsupported :note="t('管理员远程访问请使用中转入口。')" />
  </div>
</template>
