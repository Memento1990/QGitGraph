<script setup lang="ts">
import { Button } from './button';

defineProps<{ expanded: boolean }>();
</script>
<template>
  <Button :aria-expanded="expanded"><slot /></Button>
</template>
