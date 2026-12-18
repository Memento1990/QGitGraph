<script setup lang="ts">
import { Primitive } from 'reka-ui';

// The shared panel must stay mounted: switching tabs preserves scroll, focus and the virtual rows.
function move(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  if (!['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  const list = event.currentTarget as HTMLElement;
  const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>('[role="tab"]')).filter(tab => !tab.disabled);
  const index = tabs.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  const next = { Home: 0, End: tabs.length - 1, ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length }[event.key];
  if (next === undefined) return;
  event.preventDefault(); event.stopPropagation(); tabs[next].focus(); tabs[next].click();
}
</script>
<template>
  <Primitive role="tablist" data-slot="tabs-list" @keydown="move"><slot /></Primitive>
</template>
