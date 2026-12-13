<script setup>
/**
 * The visitor page's language switch (B2 §0.6a item 4), the same control on the entry page and at the foot of the room
 * list: 中文 / English, following the browser until chosen; the choice is kept like the code (order-session.js).
 */
import { locale, locales, t } from "../i18n.js";

const props = defineProps({ session: { type: Object, required: true } });
const items = locales.map((item) => ({ label: item.label, value: item.code }));
</script>

<template>
  <!-- One root element, so the places using it can position it (USelect renders several). -->
  <div class="order-locale">
    <USelect :model-value="locale" :items="items" icon="i-lucide-languages" color="neutral" variant="ghost" size="sm" class="order-locale-select"
      :aria-label="t('界面语言')" @update:model-value="props.session.switch_locale" />
  </div>
</template>

<style scoped>
.order-locale { display: inline-flex; }
.order-locale-select { width: auto; min-width: 112px; }
</style>
