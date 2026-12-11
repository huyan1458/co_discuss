<script setup>
/**
 * Orders: every room open for outside orders (B2 §10.7). Opening a room for orders, handing out usage codes and deciding
 * waiting orders happen in the room's own "开放接单" dialog; this page lists the links, their codes and waiting orders,
 * leads to the room and revokes a link. The same is `codiscuss admin orders link list|revoke`.
 */
import { inject, onMounted, ref, watch } from "vue";
import { call } from "./api.js";
import { t } from "../i18n.js";
import { format_datetime } from "../timezone.js";

const { notify, refreshed } = inject("panel");
// Kept between visits of the page: shown at once, then refreshed quietly.
const links = ref(null);

async function load() {
  try { links.value = (await call("orders/link-list", {})).links || []; }
  catch (failure) { notify("error", failure.message); }
}
onMounted(load);
watch(refreshed, load);

async function copy(url) {
  try { await navigator.clipboard.writeText(url); notify("info", t("已复制链接")); }
  catch { notify("error", t("复制失败，请手动选中链接复制")); }
}
// Links being revoked, by id: only that row's button waits.
const revoking = ref({});
async function revoke(link) {
  if (!window.confirm(`${t("作废这条接单链接")}
${t("作废后链接立即失效，对方不能再提交或追问；已经接下的单照常做完。之后可以重新开放，生成新链接。")}`)) return;
  revoking.value = { ...revoking.value, [link.link_id]: true };
  try {
    const { link: changed } = await call("orders/link-revoke", { link_id: link.link_id });
    links.value = (links.value || []).map((item) => item.link_id === link.link_id ? { ...item, ...changed } : item);
  } catch (failure) { notify("error", failure.message); }
  finally { const { [link.link_id]: _, ...rest } = revoking.value; revoking.value = rest; }
}
const STATES = { active: ["is-green", t("接单中")], paused: ["is-gray", t("已暂停")], revoked: ["is-gray", t("已作废")] };
</script>

<template>
  <section>
    <h3 class="panel-section-title"><UIcon name="i-lucide-store" />{{ t("开放接单的房间") }}</h3>
    <p class="panel-guide">{{ t("每个房间一条公开链接，对方凭你发的使用码下单。开放、发码、暂停和处理待办，都在房间菜单“分享 → 开放接单”里；这里列出全部链接，也可以作废。") }}</p>
    <div class="panel-rows orders-links">
      <p v-if="links && !links.length" class="orders-empty">{{ t("还没有房间开放接单。") }}</p>
      <div v-for="link in links || []" :key="link.link_id" class="panel-row orders-row">
        <UIcon name="i-lucide-link-2" class="orders-icon" />
        <div class="orders-text">
          <strong>{{ link.room_title || link.title }}<small v-if="link.workflow && link.workflow !== link.title">{{ link.workflow }}</small><span class="panel-tag" :class="STATES[link.state]?.[0] || 'is-gray'">{{ STATES[link.state]?.[1] || link.state }}</span><span v-if="link.waiting" class="panel-tag is-red">{{ t("{count} 张待处理", { count: link.waiting }) }}</span></strong>
          <small>{{ t("{codes} 个可用码 · {orders} 单 · {time} 开放", { codes: link.codes ?? 0, orders: link.orders ?? 0, time: format_datetime(link.created_at) }) }}</small>
          <small class="orders-url">{{ link.url }}</small>
        </div>
        <button type="button" class="panel-icon-button" :disabled="!link.url" :title="t('复制链接')" :aria-label="t('复制链接')" @click="copy(link.url)"><UIcon name="i-lucide-copy" /></button>
        <a class="panel-icon-button" :class="{ 'is-disabled': !link.room_url }" :href="link.room_url || undefined" :aria-disabled="!link.room_url" target="_blank" rel="noopener" :title="t('打开来源房间')" :aria-label="t('打开来源房间')"><UIcon name="i-lucide-external-link" /></a>
        <button type="button" class="panel-icon-button" :disabled="link.state === 'revoked' || revoking[link.link_id]" :title="link.state === 'revoked' ? t('已作废') : t('作废链接')" :aria-label="t('作废链接')" @click="revoke(link)"><UIcon name="i-lucide-link-2-off" /></button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.orders-empty { margin: 0; padding: 12px 4px; color: var(--panel-faint); font-size: 13px; }
.orders-row { min-height: 64px; }
.orders-icon { width: 20px; height: 20px; flex-shrink: 0; color: var(--panel-muted); }
.orders-text { display: flex; flex: 1; flex-direction: column; gap: 3px; min-width: 0; }
.orders-text strong { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; }
.orders-text small { color: var(--panel-faint); font-size: 12px; overflow-wrap: anywhere; }
.orders-url { font-family: ui-monospace, monospace; }
.is-disabled { opacity: .4; pointer-events: none; }
</style>
