<!-- 来源：shadcn-vue，MIT；本地可编辑组件。 -->
<script setup lang="ts">
import type { DialogContentEmits, DialogContentProps } from "reka-ui"
import { getCurrentInstance, type HTMLAttributes } from 'vue'
import { reactiveOmit } from "@vueuse/core"
import {
  DialogContent,
  DialogPortal,
  useForwardPropsEmits,
} from "reka-ui"
import DialogOverlay from "./DialogOverlay.vue"

defineOptions({
  inheritAttrs: false,
})

const props = defineProps<DialogContentProps & { overlayClass?: HTMLAttributes['class']; portalForceMount?: boolean }>()
const emits = defineEmits<DialogContentEmits>()

const delegatedProps = reactiveOmit(props, "overlayClass", "portalForceMount")

// Teleported siblings cannot inherit the caller's scoped CSS through a single root.
const scopeId = (getCurrentInstance()?.vnode as { scopeId?: string }).scopeId
const scope = scopeId ? { [scopeId]: '' } : {}
const forwarded = useForwardPropsEmits(delegatedProps, emits)
// Programmatic dialogs have no DialogTrigger. Restore the opener unless another modal took focus.
let opener: HTMLElement | null = null
function rememberFocus() {
  const active = document.activeElement
  opener = active instanceof HTMLElement && active !== document.body ? active : null
}
function restoreFocus(event: Event) {
  const target = opener
  opener = null
  if (!target?.isConnected || event.defaultPrevented) return
  const active = document.activeElement
  if (active && active !== document.body && active !== target && active.closest('[role="dialog"]')) return
  event.preventDefault()
  target.focus({ preventScroll: true })
}
</script>

<template>
  <DialogPortal :force-mount="portalForceMount">
    <DialogOverlay v-bind="scope" :class="overlayClass ?? 'native-dialog-overlay'" />
    <DialogContent data-slot="dialog-content" v-bind="{ ...scope, ...$attrs, ...forwarded }"
      @open-auto-focus="rememberFocus" @close-auto-focus="restoreFocus">
      <slot />
    </DialogContent>
  </DialogPortal>
</template>
