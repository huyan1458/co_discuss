<script setup>
import { onBeforeUnmount, ref, watch } from "vue";
import LoadingOrb from "./loading/LoadingOrb.vue";
import WorkflowQuickStart from "./WorkflowQuickStart.vue";
import { t } from "./i18n.js";

const SLOW_CREATE_MS = 3000;
const props = defineProps({ title: String, detail: String, searching: Boolean, workflows: Object, creating: Boolean });
const slow_creating = ref(false);
let slow_timer = null;

function clear_slow_timer() {
  if (slow_timer !== null) { clearTimeout(slow_timer); slow_timer = null; }
}

watch(() => props.creating, (creating) => {
  clear_slow_timer();
  slow_creating.value = false;
  if (creating) slow_timer = setTimeout(() => { slow_creating.value = true; }, SLOW_CREATE_MS);
}, { immediate: true });

onBeforeUnmount(clear_slow_timer);
</script>

<template>
  <div class="channel-empty">
    <LoadingOrb v-if="creating" state="working" :size="64" class="channel-empty-orb" aria-hidden="true" />
    <UIcon v-else :name="searching ? 'i-lucide-search' : 'i-lucide-hash'" />
    <h2>{{ title }}</h2>
    <p v-if="detail">{{ detail }}</p>
    <p v-else-if="creating && slow_creating" class="channel-empty-slow" role="status">{{ t("正在连接电脑，请稍候…") }}</p>
    <WorkflowQuickStart v-if="workflows" :items="workflows.items" :loading="workflows.loading" :disabled="creating" />
  </div>
</template>
