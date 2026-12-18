<script setup lang="ts">
import DisclosureButton from '@/components/ui/DisclosureButton.vue';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Notice } from '@/components/ui/feedback';
import { computed, nextTick, ref, useId, watch } from 'vue';
import { Check, ChevronDown, FileText, ShieldAlert } from 'lucide-vue-next';
import type { LocalChangesController, LocalDiffSelection } from '../controllers/local-changes';
import { localControllerMessages as labels } from '../controllers/local-changes';
import { controllerMessages } from '../controllers/actions';
import { m } from '../i18n/local-changes';
import { localFileLabel, localFileStatus, LOCAL_VIRTUAL_THRESHOLD, type LocalChangeEntry } from '../lib/local-changes';
import { countWorkingFiles } from '../lib/status';
import { resolveText, type Localizable } from '../lib/i18n';
import { useLocale } from '../lib/vue-locale';

const props = defineProps<{ controller: LocalChangesController }>();
const emit = defineEmits<{ openDiff: [selection: LocalDiffSelection]; context: [selection: LocalDiffSelection]; trust: [] }>();
const { locale } = useLocale();
const id = useId();
const state = computed(() => props.controller.state);
const repo = computed(() => props.controller.repository);
const counts = computed(() => state.value.snapshot ? countWorkingFiles(state.value.snapshot.working.files) : null);
const count = computed(() => counts.value?.changed ?? 0);
const blocked = computed(() => props.controller.blocked || props.controller.stale);
const text = (value: Localizable): string => resolveText(value, locale.value);
function openDiff(entry: LocalChangeEntry): void {
  const selected = props.controller.select(entry.group, entry.file.path);
  if (selected) emit('openDiff', selected);
}
function fileContext(entry: LocalChangeEntry): void {
  const value = props.controller.preview(entry.group, entry.file.path);
  if (value) emit('context', value);
}
function fileTitle(entry: LocalChangeEntry): string {
  const group = m(entry.group === 'staged' ? 'scopeStaged' : entry.group === 'unstaged' ? 'scopeUnstaged' : 'scopeUntracked');
  return text(m('filePreview', { path: localFileLabel(entry), group }));
}
function selected(entry: LocalChangeEntry): boolean { return state.value.selected?.group === entry.group && state.value.selected.path === entry.file.path; }
function basename(path: string): string { return path.slice(path.lastIndexOf('/') + 1); }
function directory(path: string): string { return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : text(labels.m('root')); }
// Keep the three sticky headers. Window only the file buttons inside each group.
const list = ref<HTMLElement>(), scroll = ref(0), height = ref(500);
const virtual = computed(() => groups.value.reduce((sum, group) => sum + group.size, 0) >= LOCAL_VIRTUAL_THRESHOLD);
const rowHeight = 34, headerHeight = 32;
const groups = computed(() => {
  let top = 7, index = 0;
  return state.value.groups.map(group => {
    const size = state.value.collapsed.has(group.id) ? 0 : group.entries.length;
    const result = { ...group, top: top + headerHeight, index, size };
    top += headerHeight + size * rowHeight + 8; index += size;
    return result;
  });
});
watch(groups, value => {
  const last = value.at(-1);
  if (!last || !list.value) return;
  const limit = Math.max(0, last.top + last.size * rowHeight + 14 - height.value);
  if (scroll.value > limit) list.value.scrollTop = scroll.value = limit;
});
const visible = computed(() => groups.value.map(group => {
  const first = virtual.value ? Math.min(group.size, Math.max(0, Math.floor((scroll.value - group.top) / rowHeight) - 6)) : 0;
  const last = virtual.value ? Math.min(group.size, Math.max(0, Math.ceil((scroll.value + height.value - group.top) / rowHeight) + 6)) : group.size;
  return { ...group, first, rows: group.entries.slice(first, last), padding: virtual.value ? { paddingTop: first * rowHeight + 'px', paddingBottom: (group.size - last) * rowHeight + 'px' } : undefined };
}));
function measure(): void {
  if (!list.value?.clientHeight) return;
  height.value = list.value.clientHeight; scroll.value = list.value.scrollTop;
}
watch(list, (element, _, cleanup) => {
  measure();
  if (!element || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(measure); observer.observe(element); cleanup(() => observer.disconnect());
}, { flush: 'post' });
watch(() => repo.value?.id, () => {
  scroll.value = 0;
  if (list.value) { list.value.scrollTop = 0; list.value.scrollLeft = 0; }
});
async function moveFocus(event: KeyboardEvent): Promise<void> {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target as HTMLElement, element = list.value;
  if (!element || !target.matches('.ch-file-open')) return;
  const index = Number(target.dataset.fileIndex), count = groups.value.reduce((sum, group) => sum + group.size, 0);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : Math.max(0, Math.min(count - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
  const group = groups.value.find(item => item.index <= next && next < item.index + item.size); if (!group) return;
  event.preventDefault();
  if (virtual.value) {
    const top = group.top + (next - group.index) * rowHeight;
    if (top < element.scrollTop + headerHeight) element.scrollTop = Math.max(0, top - headerHeight);
    else if (top + rowHeight > element.scrollTop + element.clientHeight) element.scrollTop = top + rowHeight - element.clientHeight;
    measure(); await nextTick();
  }
  element.querySelector<HTMLElement>('[data-file-index="' + next + '"]')?.focus();
}
</script>

<template>
  <section class="ch-panel" :aria-labelledby="`${id}-title`" data-testid="local-changes-panel" :data-repo="repo?.id">
    <header class="ch-header"><div class="ch-title-wrap"><h2 :id="`${id}-title`" class="ch-title">{{ text(m('title')) }}</h2><Badge class="ch-count" :aria-label="text(blocked ? m('unknown') : m('changed', { count }))">{{ blocked ? '—' : count }}</Badge></div><span class="ch-local-note">{{ text(labels.m('localOnly')) }}</span></header>
    <Notice v-if="repo && !repo.trusted" class="ch-trust" role="note"><ShieldAlert :size="16" aria-hidden="true" /><div><p>{{ text(labels.m('trust')) }}</p><Button class="wb-button" type="button" @click="emit('trust')">{{ text(controllerMessages.m('untrusted')) }}</Button></div></Notice>
    <Notice v-if="!repo || repo.bare || blocked" class="ch-empty" role="status"><ShieldAlert v-if="blocked" :size="22" aria-hidden="true" /><strong>{{ text(!repo ? m('noRepository') : repo.bare ? m('bare') : labels.m('blocked')) }}</strong><p>{{ text(!repo ? m('chooseRepository') : repo.bare ? m('bareHint') : m('unknownHint')) }}</p></Notice>
    <div v-else ref="list" class="ch-files" @scroll="measure" :aria-label="text(m('fileList'))" @keydown="moveFocus">
        <Notice v-if="!count" class="ch-empty" role="status"><Check :size="22" aria-hidden="true" /><h3>{{ text(m('clean')) }}</h3><p>{{ text(m('cleanHint')) }}</p></Notice>
        <template v-else>
          <section v-for="group in visible" :key="group.id" class="ch-group" :data-group="group.id" :aria-labelledby="`${id}-${group.id}-heading`">
            <div class="ch-group-header">
              <DisclosureButton :id="`${id}-${group.id}-heading`" class="ch-group-toggle" type="button" :expanded="!state.collapsed.has(group.id)" :aria-controls="`${id}-${group.id}-files`" :aria-label="text(m(state.collapsed.has(group.id) ? 'expandGroup' : 'collapseGroup', { group: m(group.id) }))" @click="controller.toggleGroup(group.id)"><ChevronDown :size="12" class="ch-chevron" :class="{ 'ch-chevron--closed': state.collapsed.has(group.id) }" aria-hidden="true" /><span class="ch-group-dot" :class="`ch-group-dot--${group.id}`" aria-hidden="true" /><span>{{ text(m(group.id)) }}</span><Badge class="ch-group-count">{{ group.entries.length }}</Badge></DisclosureButton>
            </div>
            <ul v-if="!state.collapsed.has(group.id)" :id="`${id}-${group.id}-files`" class="ch-file-list" :style="group.padding">
              <li v-for="(entry, offset) in group.rows" :aria-setsize="group.entries.length" :aria-posinset="group.first + offset + 1" :key="entry.key" class="ch-file-row" :class="{ 'ch-file-row--selected': selected(entry) }" :data-path="entry.file.path" :data-group="entry.group">
                <Button type="button" class="ch-file-main ch-file-open" :data-file-index="String(group.index + group.first + offset)" :title="fileTitle(entry)" @contextmenu.prevent.stop="fileContext(entry)" :aria-label="text(controller.ariaLabel(entry.group, entry.file.path))" :aria-pressed="selected(entry)" @click="openDiff(entry)"><FileText :size="13" class="ch-file-icon" aria-hidden="true" /><span class="ch-file-label"><span class="ch-file-name">{{ basename(entry.file.path) }}</span><span class="ch-file-path">{{ directory(entry.file.path) }}</span></span></Button>
                <Badge class="ch-file-status" :data-status="localFileStatus(entry)" :aria-label="text(m('fileStatus', { status: localFileStatus(entry), path: entry.file.path }))">{{ localFileStatus(entry) }}</Badge>
              </li>
            </ul>
          </section>
        </template>
    </div>
  </section>
</template>

<style scoped>
.ch-panel{display:flex;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:var(--panel);color:var(--text);font:13px/1.45 inherit}.ch-header{display:flex;flex-shrink:0;align-items:center;justify-content:space-between;gap:8px;min-height:49px;padding:0 14px;border-bottom:1px solid var(--line)}.ch-title-wrap{display:flex;align-items:center;gap:8px;min-width:0}.ch-title{margin:0;font-size:13px;font-weight:650}.ch-count,.ch-group-count{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:4px;background:var(--panel-muted);color:var(--muted);font-size:11px;font-variant-numeric:tabular-nums}.ch-local-note{color:var(--muted);font-size:11px}.ch-local-note{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ch-trust{display:flex;flex-shrink:0;gap:8px;padding:12px 14px;border-bottom:1px solid var(--line);background:var(--panel-muted);font-size:12px}.ch-trust>svg{flex-shrink:0;margin-top:3px}.ch-trust p{margin:0 0 8px}
.ch-files{flex:1 1 0;min-height:120px;padding:7px 0 14px;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}.ch-group+.ch-group{margin-top:8px}.ch-group-header{position:sticky;z-index:1;top:-7px;display:flex;align-items:center;gap:4px;min-height:32px;padding:0 10px 0 8px;background:var(--panel)}.ch-group-toggle{display:flex;flex:1;align-items:center;gap:7px;min-width:0;min-height:28px;padding:0 4px;border:0;border-radius:4px;background:transparent;color:var(--text);font-size:12px;font-weight:600;text-align:left}.ch-chevron{color:var(--muted)}.ch-chevron--closed{transform:rotate(-90deg)}.ch-group-dot{width:5px;height:5px;border-radius:50%;background:var(--muted);flex-shrink:0}.ch-group-dot--staged{background:var(--brand)}.ch-file-list{margin:0;padding:0;list-style:none}
.ch-file-row{position:relative;display:grid;grid-template-columns:minmax(0,1fr) 18px;align-items:center;column-gap:2px;min-height:34px;padding:0 10px 0 12px}.ch-file-row:hover{background:var(--hover)}.ch-file-row--selected,.ch-file-row--selected:hover{background:var(--active)}.ch-file-row--selected::before{position:absolute;top:5px;bottom:5px;left:0;width:2px;background:var(--brand);content:''}.ch-file-open{display:flex;align-items:center;gap:7px;width:100%;min-width:0;min-height:34px;padding:2px 2px 2px 0;border:0;border-radius:3px;background:transparent;color:var(--text);text-align:left}.ch-file-icon{color:var(--muted);flex-shrink:0}.ch-file-label{display:flex;flex-direction:column;min-width:0}.ch-file-name,.ch-file-path{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ch-file-name{font-size:12px;line-height:16px}.ch-file-path{font-size:10px;line-height:13px;color:var(--muted)}.ch-file-status{color:var(--muted);font:11px ui-monospace,Consolas,monospace;text-align:center}.ch-file-status[data-status='A'],.ch-file-status[data-status='?']{color:var(--brand)}
.ch-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:120px;padding:24px;text-align:center;color:var(--muted)}.ch-empty h3,.ch-empty p{margin:0;font-size:12px}.ch-panel button:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
</style>
