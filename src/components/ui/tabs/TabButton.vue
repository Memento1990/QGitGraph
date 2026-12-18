<script setup lang="ts">
import { Button } from '../button';

defineProps<{ selected: boolean; controls: string }>();
</script>
<template>
  <Button role="tab" :aria-selected="selected" :aria-controls="controls" :tabindex="selected ? 0 : -1" :class="{ active: selected }"><slot /></Button>
</template>
