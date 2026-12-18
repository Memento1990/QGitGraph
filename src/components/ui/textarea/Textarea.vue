<!-- 来源：shadcn-vue，MIT；本地可编辑组件。 -->
<script setup lang="ts">
import { ref } from 'vue';

const props = defineProps<{ modelValue?: string | number; value?: string | number; defaultValue?: string | number }>();
const emit = defineEmits<{ 'update:modelValue': [value: string | number] }>();
const element = ref<HTMLTextAreaElement>();
const draft = ref(props.defaultValue);
function update(event: Event) {
  const input = event.target as HTMLTextAreaElement;
  if (composing) return;
  draft.value = input.value;
  emit('update:modelValue', input.value);
}
let composing = false;
function commit(event: Event) {
  if (!composing) return;
  composing = false; update(event);
}
defineExpose({ focus: (options?: FocusOptions) => element.value?.focus(options), select: () => element.value?.select() });
</script>

<template>
  <textarea ref="element" data-slot="textarea" :value="modelValue ?? value ?? draft"
    @input="update" @compositionstart="composing = true" @compositionend="commit" @change="commit" />
</template>
