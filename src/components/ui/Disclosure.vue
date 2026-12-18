<script setup lang="ts">
import { useId } from 'vue';
import DisclosureButton from './DisclosureButton.vue';

const open = defineModel<boolean>({ default: false });
const id = useId();
</script>
<template>
  <div data-slot="disclosure">
    <DisclosureButton :expanded="open" :aria-controls="id" @click="open = !open"><slot name="label" /></DisclosureButton>
    <div v-show="open" :id="id"><slot /></div>
  </div>
</template>
