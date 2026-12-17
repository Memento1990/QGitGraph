<script setup lang="ts">
import { ref, watch } from 'vue';
import { avatarUrl } from '../lib/avatar';

const props = defineProps<{ email: string }>();
const src = ref('');
watch(() => props.email, async (email, _, onCleanup) => {
  src.value = '';
  let current = true;
  onCleanup(() => { current = false; });
  const url = await avatarUrl(email);
  if (current) src.value = url;
}, { immediate: true });
</script>

<template>
  <img v-if="src" :src="src" alt="" loading="lazy" referrerpolicy="no-referrer" width="16" height="16" @error="src = ''">
</template>

<style scoped>
img { margin-right:5px; border-radius:50%; vertical-align:middle; display:inline-block; }
</style>
