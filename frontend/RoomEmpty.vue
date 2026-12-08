<script setup>
import WorkflowQuickStart from "./WorkflowQuickStart.vue";

defineProps({ title: String, detail: String, searching: Boolean, workflows: Object, creating: Boolean });
</script>

<template>
  <div class="channel-empty">
    <UIcon :name="searching ? 'i-lucide-search' : 'i-lucide-hash'" :class="{ 'animate-pulse': creating }" />
    <h2>{{ title }}</h2>
    <p v-if="detail">{{ detail }}</p>
    <WorkflowQuickStart v-if="workflows" :items="workflows.items" :loading="workflows.loading" :disabled="creating" />
  </div>
</template>
