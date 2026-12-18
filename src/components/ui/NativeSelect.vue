<script setup lang="ts">
import { ref } from 'vue';

// Keep native option selection, keyboard search, validation and form submission in WebView2.
defineProps<{ modelValue?: string | number; value?: string | number | boolean | null }>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const element = ref<HTMLSelectElement>();
defineExpose({ focus: (options?: FocusOptions) => element.value?.focus(options) });
</script>

<template>
  <select ref="element" data-slot="native-select" :value="modelValue ?? value"
    @change="emit('update:modelValue', ($event.target as HTMLSelectElement).value)"><slot /></select>
</template>
