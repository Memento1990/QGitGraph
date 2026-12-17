<script setup lang="ts">
import { computed, useId } from 'vue';
import { Check, ChevronDown, FileText, ShieldAlert } from 'lucide-vue-next';
import type { LocalChangesController, LocalDiffSelection } from '../controllers/local-changes';
import { localControllerMessages as labels } from '../controllers/local-changes';
import { controllerMessages } from '../controllers/actions';
import { m } from '../i18n/local-changes';
import { localFileLabel, localFileStatus, type LocalChangeEntry } from '../lib/local-changes';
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
function moveFocus(event: KeyboardEvent): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target as HTMLElement;
  if (!target.matches('.ch-file-open')) return;
  const controls = Array.from(event.currentTarget instanceof Element ? event.currentTarget.querySelectorAll<HTMLButtonElement>('.ch-file-open') : []);
  const index = controls.indexOf(target as HTMLButtonElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 : Math.max(0, Math.min(controls.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
  event.preventDefault(); controls[next]?.focus();
}
</script>

<template>
  <section class="ch-panel" :aria-labelledby="`${id}-title`" data-testid="local-changes-panel" :data-repo="repo?.id">
    <header class="ch-header"><div class="ch-title-wrap"><h2 :id="`${id}-title`" class="ch-title">{{ text(m('title')) }}</h2><span class="ch-count" :aria-label="text(blocked ? m('unknown') : m('changed', { count }))">{{ blocked ? '—' : count }}</span></div><span class="ch-local-note">{{ text(labels.m('localOnly')) }}</span></header>
    <div v-if="repo && !repo.trusted" class="ch-trust" role="note"><ShieldAlert :size="16" aria-hidden="true" /><div><p>{{ text(labels.m('trust')) }}</p><button class="wb-button" type="button" @click="emit('trust')">{{ text(controllerMessages.m('untrusted')) }}</button></div></div>
    <div v-if="!repo || repo.bare || blocked" class="ch-empty" role="status"><ShieldAlert v-if="blocked" :size="22" aria-hidden="true" /><strong>{{ text(!repo ? m('noRepository') : repo.bare ? m('bare') : labels.m('blocked')) }}</strong><p>{{ text(!repo ? m('chooseRepository') : repo.bare ? m('bareHint') : m('unknownHint')) }}</p></div>
    <div v-else class="ch-files" :aria-label="text(m('fileList'))" @keydown="moveFocus">
        <div v-if="!count" class="ch-empty" role="status"><Check :size="22" aria-hidden="true" /><h3>{{ text(m('clean')) }}</h3><p>{{ text(m('cleanHint')) }}</p></div>
        <template v-else>
          <section v-for="group in state.groups" :key="group.id" class="ch-group" :data-group="group.id" :aria-labelledby="`${id}-${group.id}-heading`">
            <div class="ch-group-header">
              <button :id="`${id}-${group.id}-heading`" class="ch-group-toggle" type="button" :aria-expanded="!state.collapsed.has(group.id)" :aria-controls="`${id}-${group.id}-files`" :aria-label="text(m(state.collapsed.has(group.id) ? 'expandGroup' : 'collapseGroup', { group: m(group.id) }))" @click="controller.toggleGroup(group.id)"><ChevronDown :size="12" class="ch-chevron" :class="{ 'ch-chevron--closed': state.collapsed.has(group.id) }" aria-hidden="true" /><span class="ch-group-dot" :class="`ch-group-dot--${group.id}`" aria-hidden="true" /><span>{{ text(m(group.id)) }}</span><span class="ch-group-count">{{ group.entries.length }}</span></button>
            </div>
            <ul v-if="!state.collapsed.has(group.id)" :id="`${id}-${group.id}-files`" class="ch-file-list">
              <li v-for="entry in group.entries" :key="entry.key" class="ch-file-row" :class="{ 'ch-file-row--selected': selected(entry) }" :data-path="entry.file.path" :data-group="entry.group">
                <button type="button" class="ch-file-main ch-file-open" :title="fileTitle(entry)" @contextmenu.prevent.stop="fileContext(entry)" :aria-label="text(controller.ariaLabel(entry.group, entry.file.path))" :aria-pressed="selected(entry)" @click="openDiff(entry)"><FileText :size="13" class="ch-file-icon" aria-hidden="true" /><span class="ch-file-label"><span class="ch-file-name">{{ basename(entry.file.path) }}</span><span class="ch-file-path">{{ directory(entry.file.path) }}</span></span></button>
                <span class="ch-file-status" :data-status="localFileStatus(entry)" :aria-label="text(m('fileStatus', { status: localFileStatus(entry), path: entry.file.path }))">{{ localFileStatus(entry) }}</span>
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
