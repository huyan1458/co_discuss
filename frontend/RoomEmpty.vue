<script setup>
import LoadingOrb from "./loading/LoadingOrb.vue";
import WorkflowQuickStart from "./WorkflowQuickStart.vue";

defineProps({ title: String, detail: String, searching: Boolean, workflows: Object, creating: Boolean });
</script>

<template>
  <div class="channel-empty">
    <LoadingOrb v-if="creating" state="working" :size="64" class="channel-empty-orb" aria-hidden="true" />
    <UIcon v-else :name="searching ? 'i-lucide-search' : 'i-lucide-hash'" />
    <h2>{{ title }}</h2>
    <p v-if="detail">{{ detail }}</p>
    <WorkflowQuickStart v-if="workflows" :items="workflows.items" :loading="workflows.loading" :disabled="creating" />
  </div>
</template>
