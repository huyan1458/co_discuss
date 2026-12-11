<script setup>
/**
 * Orders: the private links handed to people outside (B2). Each link opens one job on the entry Worker's own address;
 * its orders run on API members only, a few a day. The address is shown once, when the link is made; a lost one is
 * revoked and made again. The same actions are `codiscuss admin orders link create|list|revoke`.
 */
import { inject, onMounted, ref, watch } from "vue";
import { call } from "./api.js";
import { t } from "../i18n.js";
import { format_datetime } from "../timezone.js";

const { notify, refreshed } = inject("panel");
// Kept between visits of the page: shown at once, then refreshed quietly.
const links = ref(null), total = ref(20);
const creating = ref(false), saving = ref(false), made = ref(null), revoking = ref(null), revoking_busy = ref(false);
const form = ref({ definition: null, file_name: "", title: "", intro: "", note: "", daily_limit: 3, days: 30 });

async function load() {
  try {
    const result = await call("orders/link-list", {});
    links.value = result.links; total.value = result.links_daily_total;
  } catch (failure) { notify("error", failure.message); }
}
onMounted(load);
watch(refreshed, load);

function start() {
  form.value = { definition: null, file_name: "", title: "", intro: "", note: "", daily_limit: 3, days: 30 };
  creating.value = true;
}
/** Read the definition file the owner keeps (the same JSON `orders run` takes). */
async function pick(event) {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const definition = JSON.parse(await file.text());
    form.value.definition = definition; form.value.file_name = file.name;
    if (!form.value.title && typeof definition?.id === "string") form.value.title = definition.id;
  } catch {
    form.value.definition = null; form.value.file_name = "";
    notify("error", t("活的定义文件不是有效 JSON"));
  }
}
async function create() {
  if (!form.value.definition || saving.value) return;
  saving.value = true;
  try {
    const { definition, title, intro, note, daily_limit, days } = form.value;
    const result = await call("orders/link-create", { definition, title, intro, note, daily_limit, days });
    creating.value = false;
    made.value = result;
    links.value = [result.link, ...(links.value || [])];
    load();
  } catch (failure) { notify("error", failure.message); }
  finally { saving.value = false; }
}
async function copy(url) {
  try { await navigator.clipboard.writeText(url); notify("info", t("已复制链接")); }
  catch { notify("error", t("复制失败，请手动选中链接复制")); }
}
async function revoke() {
  const link = revoking.value;
  if (!link || revoking_busy.value) return;
  revoking_busy.value = true;
  try {
    const result = await call("orders/link-revoke", { link_id: link.link_id });
    links.value = (links.value || []).map((item) => item.link_id === link.link_id ? result.link : item);
    revoking.value = null;
    notify("info", t("链接已撤销"));
  } catch (failure) { notify("error", failure.message); }
  finally { revoking_busy.value = false; }
}
const STATES = { active: ["is-green", "有效"], expired: ["is-gray", "已过期"], revoked: ["is-gray", "已作废"] };
</script>

<template>
  <section>
    <h3 class="panel-section-title">
      <UIcon name="i-lucide-link" />{{ t("私有链接") }}
      <span class="panel-section-action">
        <button type="button" class="panel-button is-outline is-small" @click="start"><UIcon name="i-lucide-plus" />{{ t("生成链接") }}</button>
      </span>
    </h3>
    <p class="panel-guide">{{ t("把一份活做成链接发给一个人：对方打开链接，填写输入，提交后在同一页拿到结果。链接里的单只交给 API 成员跑，花的是你的密钥；每条链接每天限几单，所有链接合计每天最多 {total} 单，同一时间只跑一单。页面在入口 Worker 的独立地址上，电脑离线时对方不能提交。", { total }) }}</p>
    <div class="panel-rows orders-links">
      <p v-if="links && !links.length" class="orders-empty">{{ t("还没有链接。") }}</p>
      <div v-for="link in links || []" :key="link.link_id" class="panel-row orders-row">
        <UIcon name="i-lucide-link-2" class="orders-icon" />
        <div class="orders-text">
          <strong>{{ link.title }}<span class="panel-tag" :class="STATES[link.state][0]">{{ t(STATES[link.state][1]) }}</span></strong>
          <small>{{ t("{job} · 今天 {used}/{limit} 单 · {until} 到期", { job: link.job, used: link.used_today, limit: link.daily_limit, until: format_datetime(link.expires_at) }) }}<template v-if="link.note"> · {{ link.note }}</template></small>
        </div>
        <button type="button" class="panel-icon-button" :disabled="link.state !== 'active'" :title="link.state === 'active' ? t('撤销链接') : t('链接已失效')" :aria-label="t('撤销链接')" @click="revoking = link"><UIcon name="i-lucide-ban" /></button>
      </div>
    </div>
  </section>

  <UModal :open="creating" :title="t('生成链接')" @update:open="(open) => !open && !saving && (creating = false)">
    <template #body>
      <form class="orders-form" @submit.prevent="create">
        <label class="panel-field">{{ t("活的定义文件") }}
          <input type="file" accept=".json,application/json" @change="pick" />
          <small>{{ t("与 codiscuss admin orders run 用的同一份 JSON；模板里的成员须全是 API 成员。") }}</small></label>
        <label class="panel-field">{{ t("标题") }}<input v-model="form.title" class="panel-input" maxlength="80" /></label>
        <label class="panel-field">{{ t("说明（对方会看到）") }}<textarea v-model="form.intro" class="panel-input" rows="3" maxlength="1000"></textarea></label>
        <label class="panel-field">{{ t("备注（只有你看得到）") }}<input v-model="form.note" class="panel-input" maxlength="80" :placeholder="t('例如：发给谁')" /></label>
        <div class="orders-numbers">
          <label class="panel-field">{{ t("每天单数") }}<input v-model.number="form.daily_limit" class="panel-input" type="number" min="1" max="20" step="1" /></label>
          <label class="panel-field">{{ t("有效天数") }}<input v-model.number="form.days" class="panel-input" type="number" min="1" max="365" step="1" /></label>
        </div>
        <div class="panel-form-foot">
          <button type="button" class="panel-button is-plain" :disabled="saving" @click="creating = false">{{ t("取消") }}</button>
          <button type="submit" class="panel-button is-primary" :disabled="!form.definition || saving">{{ t("生成") }}</button>
        </div>
      </form>
    </template>
  </UModal>
  <UModal :open="Boolean(made)" :title="t('链接已生成')" @update:open="(open) => !open && (made = null)">
    <template #body>
      <div v-if="made" class="orders-form">
        <p class="orders-warning">{{ t("链接只显示这一次，请现在复制；丢了只能撤销后重新生成。") }}</p>
        <input class="panel-input" :value="made.url" readonly @focus="$event.target.select()" />
        <div class="panel-form-foot">
          <button type="button" class="panel-button is-primary" @click="copy(made.url)"><UIcon name="i-lucide-copy" />{{ t("复制链接") }}</button>
        </div>
      </div>
    </template>
  </UModal>
  <UModal :open="Boolean(revoking)" :title="t('撤销链接')" @update:open="(open) => !open && !revoking_busy && (revoking = null)">
    <template #body>
      <p>{{ t("撤销后这条链接立即失效，对方不能再提交；已经接下的单照常做完。") }}</p>
      <div class="panel-form-foot">
        <button type="button" class="panel-button is-plain" :disabled="revoking_busy" @click="revoking = null">{{ t("取消") }}</button>
        <button type="button" class="panel-button is-primary" style="background: #dc2626" :disabled="revoking_busy" @click="revoke">{{ t("撤销链接") }}</button>
      </div>
    </template>
  </UModal>
</template>

<style scoped>
.orders-empty { margin: 0; padding: 12px 4px; color: var(--panel-faint); font-size: 13px; }
.orders-row { min-height: 64px; }
.orders-icon { width: 20px; height: 20px; flex-shrink: 0; color: var(--panel-muted); }
.orders-text { display: flex; flex: 1; flex-direction: column; gap: 3px; min-width: 0; }
.orders-text strong { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; }
.orders-text small { color: var(--panel-faint); font-size: 12px; overflow-wrap: anywhere; }
.orders-form { display: flex; flex-direction: column; gap: 14px; }
.orders-numbers { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.orders-warning { margin: 0; color: #9a3412; font-size: 13px; }
</style>
