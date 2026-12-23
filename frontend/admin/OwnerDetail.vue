<script setup>
/**
 * The owner as an account: AI software readiness + command-line sign-ins unified in one card (which the owner's room
 * members and hosted accounts without their own Windows user share), the owner's API keys, skills, and workflows.
 */
import { inject, provide, ref, watch } from "vue";
import { call } from "./api.js";
import AgentSoftwareSettings from "../AgentSoftwareSettings.vue";
import AccountEnv from "./AccountEnv.vue";
import AccountKeys from "./AccountKeys.vue";
import AccountWorkflows from "./AccountWorkflows.vue";
import LoginDialog from "./LoginDialog.vue";
import { t } from "../i18n.js";

const { state, notify, refreshed } = inject("panel");
provide("discussion", { view: ref({}), bridge: { local_request: call, notify } });

const software = ref(null);
const dialog = ref({ open: false, cli: null });

function open_login(cli) {
  dialog.value = { open: true, cli };
}

async function logout_cli(cli) {
  try {
    await call(`logins/_/${cli.key}/logout`, {});
    notify("info", t("{value1} 已退出登录", { value1: cli.label }));
  } catch (failure) {
    notify("error", failure.message);
  }
}

function login_finished(message, level = "info") {
  notify(level, message);
  if (level !== "error") software.value?.recheck?.();
}

watch(refreshed, () => {
  software.value?.recheck?.();
});

const login_actions = {
  can_manage: true,
  open: open_login,
  logout: logout_cli,
};
</script>

<template>
  <section>
    <div class="panel-form-head">
      <h2>{{ t('管理员') }}</h2>
      <span class="panel-tag is-blue">{{ t('本机账号') }}</span>
    </div>
    <div class="panel-list">
      <article class="panel-card is-tall">
        <h3 style="margin: 0 0 12px; font-size: 16px">{{ t('AI 软件') }}</h3>
        <AgentSoftwareSettings ref="software" :login-actions="login_actions" />
        <p class="panel-sub" style="margin: 10px 2px 0; white-space: normal">{{ t('管理员房间中的成员及未隔离的托管账号均使用此处登录。Claude Code 建议使用 Setup Token（一次授权，有效期一年）。') }}</p>
      </article>
      <article class="panel-card is-tall"><AccountKeys account="" /></article>
      <article class="panel-card is-tall"><AccountEnv account="" /></article>
      <article class="panel-card is-tall"><AccountWorkflows account="" /></article>
    </div>
    <LoginDialog v-model:open="dialog.open" target="_" :who="t('本机（你自己）')" :cli="dialog.cli"
      :methods="dialog.cli ? state.login_methods?.[dialog.cli.key] || [] : []" @done="login_finished" />
  </section>
</template>
