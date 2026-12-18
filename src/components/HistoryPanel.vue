<script setup lang="ts">
import DisclosureButton from '@/components/ui/DisclosureButton.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import NativeSelect from '@/components/ui/NativeSelect.vue';
import { Notice, FloatingHint } from '@/components/ui/feedback';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue';
import type { AppSettings, Commit, GitRef, HistoryQuery, Host, SettingsPatch, WorkingState } from '../shared/protocol';
import type { WorkspaceHistoryQuery } from '../controllers/workspace';
import type { GraphEdge, GraphRow } from '../lib/graph';
import { RowLayout } from '../lib/navigation';
import { combinedRefs, visibleRefs } from '../lib/graph-refs';
import { HistoryLayoutCache } from '../lib/performance-models';
import { countWorkingFiles } from '../lib/status';
import { commitDate, formatDate, shortOid } from '../lib/format';
import { useLocale } from '../lib/vue-locale';
import { Requests } from '../lib/requests';
import AuthorAvatar from './AuthorAvatar.vue';
import MessageText from './MessageText.vue';
import SizeHandle from './SizeHandle.vue';

const { text } = useLocale();
const props = withDefaults(defineProps<{
  commits: readonly Commit[]; graph?: readonly GraphRow[]; settings: AppSettings;
  host?: Pick<Host, 'containment' | 'cancel'>; repoId?: string;
  allCommits?: readonly Commit[]; head?: string | null; working?: WorkingState | null;
  selected?: string | null; loading?: boolean; hasMore?: boolean; error?: string | null;
  query?: Partial<HistoryQuery> & Pick<WorkspaceHistoryQuery, 'filter'>; comparisonBase?: string | null; generation?: string | number;
  inlineDetails?: boolean; inlineHeight?: number; inlineSide?: 'above' | 'below';
}>(), { selected: null, loading: false, hasMore: false, error: null, comparisonBase: null, generation: 0, inlineDetails: false, inlineHeight: 310, inlineSide: 'below' });
const emit = defineEmits<{
  select: [commit: Commit, ensureOpen?: boolean]; loadMore: []; query: [query: Partial<HistoryQuery>];
  openWorking: []; preferences: [patch: SettingsPatch]; containment: [oid: string];
  context: [value: { commit: Commit; event: MouseEvent | KeyboardEvent }];
  refContext: [value: { ref: GitRef; commit: Commit; event: MouseEvent | KeyboardEvent }]; openUrl: [url: string];
  compare: [value: { base: string; target: string }]; comparisonBase: [oid: string | null]; retry: [];
  navigate: [direction: 'parent' | 'child', alternate: boolean]; scrolled: [];
}>();
const list = ref<HTMLElement>(), scrollTop = ref(0), scrollLeft = ref(0), height = ref(500), width = ref(0);
const search = ref(props.query?.search ?? ''), composing = ref(false);
const searchInput = ref<InstanceType<typeof Input>>();
const tooltipId = useId();
const requests = new Requests(id => props.host?.cancel(id) ?? Promise.resolve());
type Preview = { head: boolean; names: string[]; more: number };
const previewCache = new Map<string, Preview>();
const tip = shallowRef<Preview & { oid: string; left: number; top: number; above: boolean }>();
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
function hideTip(): void {
  clearTimeout(hoverTimer); requests.cancel('containment'); tip.value = undefined;
}
function hover(oid: string, event: PointerEvent): void {
  hideTip();
  const { host, repoId } = props, anchor = event.currentTarget as HTMLElement;
  if (!host || !repoId || event.pointerType === 'touch') return;
  const inactive = () => anchor.isConnected === false || document.querySelector?.('[role="dialog"],[role="menu"]');
  hoverTimer = setTimeout(async () => {
    if (inactive()) return;
    let entry = previewCache.get(oid);
    if (!entry) {
      const request = requests.begin('containment');
      try {
        const data = await host.containment(repoId, oid, request.id);
        if (!request.current() || data.oid !== oid) return;
        entry = { head: data.head, names: data.refs.slice(0, 20).map(item => item.name), more: Math.max(0, data.refs.length - 20) };
        if (previewCache.size >= 64) previewCache.delete(previewCache.keys().next().value!);
        previewCache.set(oid, entry);
      } catch { return; } finally { request.finish(); }
    }
    if (inactive()) return;
    const rect = anchor.getBoundingClientRect(), above = rect.top > window.innerHeight / 2;
    tip.value = { ...entry, oid, above, left: Math.max(8, Math.min(rect.left + widths.value.graph, window.innerWidth - 368)), top: above ? rect.top - 4 : rect.bottom + 4 };
  }, 450);
}
watch(() => [props.repoId, props.generation, props.commits, props.head], () => { hideTip(); previewCache.clear(); }, { flush: 'sync' });
const headOid = computed(() => props.working?.head !== undefined ? props.working.head : props.head ?? null);
const counts = computed(() => props.working ? countWorkingFiles(props.working.files) : null);
const workingCount = computed(() => {
  const scope = props.query?.scope?.kind ?? 'all';
  if (!props.settings.showUncommitted || (scope !== 'all' && scope !== 'head') || props.query?.search?.trim()
    || Object.values(props.query?.filter ?? {}).some(Boolean) || !counts.value) return 0;
  return counts.value.changed - (props.settings.showUntracked ? 0 : counts.value.untracked);
});
const offset = computed(() => Number(workingCount.value > 0));
const layout = new HistoryLayoutCache();
const graph = computed(() => {
  // The workspace may reserve a lane for a worktree excluded by the current display filter.
  if (props.graph && (props.graph[0]?.nodeKind === 'working') === Boolean(offset.value)) return props.graph;
  return layout.prepare({ commits: props.allCommits ?? props.commits, visible: props.commits, topologyRevision: props.generation,
    workingHead: offset.value ? headOid.value : undefined });
});
const graphByOid = computed(() => new Map(graph.value.map(row => [row.oid, row])));
const rowHeight = computed(() => Math.max(22, props.settings.rowHeight));
const indices = computed(() => new Map(props.commits.map((commit, i) => [commit.oid, i])));
// Parent navigation indexes commits, while the viewport also contains the worktree button.
const indexOf = (oid?: string | null) => oid ? indices.value.get(oid) ?? -1 : -1;
const selectedIndex = computed(() => indexOf(props.selected));
const selectedRow = computed(() => selectedIndex.value < 0 ? -1 : selectedIndex.value + offset.value);
const geometry = computed(() => new RowLayout(props.commits.length + offset.value, rowHeight.value, props.inlineDetails ? selectedRow.value : -1, props.inlineHeight, props.inlineSide === 'above' ? 'before' : 'after'));
const windowRange = computed(() => geometry.value.visibleRange(scrollTop.value, height.value, 10, 10));
const workingRow = computed(() => offset.value && !windowRange.value.first ? graph.value[0] : undefined);
const visible = computed(() => {
  const first = Math.max(0, windowRange.value.first - offset.value);
  return props.commits.slice(first, windowRange.value.last - offset.value).map((commit, i) => ({
    commit, index: first + i + offset.value, graph: graphByOid.value.get(commit.oid),
    labels: combinedRefs(visibleRefs(commit.refs, props.settings), props.settings.combineLabels),
  }));
});
const activeId = computed(() => {
  const index = selectedRow.value;
  return index >= windowRange.value.first && index < windowRange.value.last ? `history-row-${props.selected}` : undefined;
});
const displayOpen = ref(false), canResize = typeof document !== 'undefined';
const optionalColumns = ['date', 'author', 'commit'] as const;
const columnNames = computed(() => ({ graph: text('提交图', 'Graph'), message: text('提交说明', 'Message'), date: text('时间', 'Date'), author: text('作者', 'Author'), commit: text('提交', 'Commit') }));
const headerKeys = computed(() => ['graph', 'message', ...optionalColumns.filter(key => props.settings.columns[key])] as const);
type WidthKey = keyof AppSettings['columnWidths'];
const preview = ref<{ key: WidthKey; value: number } | null>(null);
const widths = computed(() => preview.value ? { ...props.settings.columnWidths, [preview.value.key]: preview.value.value } : props.settings.columnWidths);
const columns = computed(() => headerKeys.value.map(key => key === 'message' ? 'minmax(260px,1fr)' : `${widths.value[key]}px`).join(' '));
const minWidth = computed(() => headerKeys.value.reduce((sum, key) => sum + (key === 'message' ? 260 : widths.value[key]), 0));
function resize(key: WidthKey | 'message', value: number, final = false): void {
  if (key === 'message') return;
  preview.value = final ? null : { key, value };
  if (final && value !== props.settings.columnWidths[key]) emit('preferences', { columnWidths: { [key]: value } });
}
function toggleColumn(key: keyof AppSettings['columns'], checked: boolean): void {
  emit('preferences', { columns: { [key]: checked } });
}
function dateChanged(key: 'dateSource' | 'dateFormat', event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  emit('preferences', key === 'dateSource' ? { dateSource: value as AppSettings['dateSource'] } : { dateFormat: value as AppSettings['dateFormat'] });
}
let observer: ResizeObserver | undefined, queryTimer: ReturnType<typeof setTimeout> | undefined, requested = false;
watch(() => props.query?.search, value => { search.value = value ?? ''; });
watch(() => [props.commits, props.commits.length, props.loading, props.hasMore], () => { requested = false; });
let restoring = false;
function position() { return { scrollTop: scrollTop.value, scrollLeft: scrollLeft.value }; }
function setPosition(top: number, left: number): void {
  const element = list.value;
  if (element) { element.scrollTop = top; element.scrollLeft = left; }
  scrollTop.value = element?.scrollTop ?? top; scrollLeft.value = element?.scrollLeft ?? left;
}
function restore(top: number, left: number): void {
  const generation = props.generation; restoring = true;
  void nextTick(() => {
    if (restoring && generation === props.generation) setPosition(top, left);
    restoring = false;
  });
}
watch(() => props.generation, () => {
  clearTimeout(queryTimer); composing.value = false; search.value = props.query?.search ?? '';
  preview.value = null; displayOpen.value = false;
  restoring = false; setPosition(0, 0);
});
watch(() => props.selected, oid => { if (oid && !restoring) reveal(oid); }, { flush: 'post' });
function color(index: number): string { return props.settings.graphColors[index % props.settings.graphColors.length] ?? 'var(--brand)'; }
function graphOpacity(row: GraphRow): number {
  if (props.settings.muteNonAncestors && row.inHead === false) return 0.35;
  return props.settings.muteMerges && row.merge ? 0.65 : 1;
}
function edgePath(edge: GraphEdge): string {
  const x1 = 16 + edge.from * 14, x2 = 16 + edge.to * 14, y1 = edge.start * rowHeight.value, y2 = edge.end * rowHeight.value;
  if (x1 === x2) return `M${x1},${y1}V${y2}`;
  const quarter = (y2 - y1) / 4;
  return props.settings.graphStyle === 'angular' ? `M${x1},${y1}V${y1 + quarter}L${x2},${y2 - quarter}V${y2}` : `M${x1},${y1}C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}`;
}
function requestMore(): void { if (!props.loading && props.hasMore && !requested) { requested = true; emit('loadMore'); } }
function onScroll(): void {
  hideTip();
  const element = list.value;
  if (!element || element.scrollTop === scrollTop.value && element.scrollLeft === scrollLeft.value) return;
  const down = element.scrollTop > scrollTop.value;
  restoring = false; scrollTop.value = element.scrollTop; scrollLeft.value = element.scrollLeft; emit('scrolled');
  if (down && props.settings.autoLoad && scrollTop.value + height.value >= geometry.value.totalHeight - rowHeight.value * 5) requestMore();
}
function reveal(oid: string, center = false): void {
  const index = indexOf(oid), viewport = list.value;
  if (index < 0 || !viewport) return;
  const top = geometry.value.top(index + offset.value);
  if (center) viewport.scrollTop = Math.max(0, top - (viewport.clientHeight - rowHeight.value) / 2);
  else if (top < viewport.scrollTop) viewport.scrollTop = top;
  else if (top + rowHeight.value > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = top + rowHeight.value - viewport.clientHeight;
  scrollTop.value = viewport.scrollTop;
}
function choose(commit: Commit, event?: MouseEvent): void {
  const base = props.comparisonBase ?? props.selected;
  if ((event?.shiftKey || event?.ctrlKey || event?.metaKey) && base && base !== commit.oid) emit('compare', { base, target: commit.oid });
  else emit('select', commit, false);
}
function refContext(ref: GitRef, commit: Commit, event: MouseEvent | KeyboardEvent): void {
  if ('isComposing' in event && (event.isComposing || event.keyCode === 229)) return;
  event.preventDefault(); event.stopPropagation(); emit('refContext', { ref, commit, event });
}
function refKey(ref: GitRef, commit: Commit, event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey || event.key === 'ArrowDown') refContext(ref, commit, event);
  else if (event.key === 'Escape' || event.key === 'ArrowLeft') { event.preventDefault(); event.stopPropagation(); list.value?.focus({ preventScroll: true }); }
}
function keydown(event: KeyboardEvent): void {
  if (tip.value && event.key === 'Escape') { hideTip(); event.preventDefault(); return; }
  const target = event.target as HTMLElement | null;
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.altKey || target?.isContentEditable || target?.closest('input,textarea,select,button,a,.hp-inline-inspector,[role="tree"],[role="separator"],[role="textbox"],[contenteditable]:not([contenteditable="false"])')) return;
  if (event.ctrlKey || event.metaKey) {
    if (props.selected && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault(); event.stopPropagation(); emit('navigate', event.key === 'ArrowDown' ? 'parent' : 'child', event.shiftKey);
    }
    return;
  }
  const index = selectedIndex.value;
  if ((event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) && index >= 0) { event.preventDefault(); emit('context', { commit: props.commits[index], event }); return; }
  if ((event.key === 'ArrowRight' || event.key === 'F2') && index >= 0) {
    const button = list.value?.querySelector<HTMLButtonElement>('.hp-row.is-selected .hp-ref');
    if (button) { event.preventDefault(); button.focus(); }
    return;
  }
  if (offset.value && (event.key === 'Home' || event.key === 'ArrowUp' && index <= 0)) {
    event.preventDefault(); setPosition(0, scrollLeft.value); void nextTick(() => list.value?.querySelector<HTMLButtonElement>('.hp-working')?.focus()); return;
  }
  let next = index;
  if (event.key === 'ArrowDown') next = Math.min(props.commits.length - 1, index + 1);
  else if (event.key === 'ArrowUp') next = Math.max(0, index - 1);
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = props.commits.length - 1;
  else if (event.key === 'PageDown') next = Math.min(props.commits.length - 1, Math.max(0, index) + Math.max(1, Math.floor(height.value / rowHeight.value)));
  else if (event.key === 'PageUp') next = Math.max(0, index - Math.max(1, Math.floor(height.value / rowHeight.value)));
  else if (event.key === 'Enter' && index >= 0) { event.preventDefault(); emit('select', props.commits[index], true); return; }
  else return;
  if (next < 0 || !props.commits[next]) return;
  event.preventDefault(); emit('select', props.commits[next], true); reveal(props.commits[next].oid);
}
function searchChanged(): void {
  clearTimeout(queryTimer); if (composing.value) return;
  queryTimer = setTimeout(() => emit('query', { search: search.value }), 180);
}
function querySelect(event: Event, field: 'scope' | 'order' | 'searchMode'): void {
  const value = (event.target as HTMLSelectElement).value;
  if (field === 'scope') emit('query', { scope: { kind: value === 'head' ? 'head' : 'all' } });
  else if (field === 'order') emit('query', { order: value as HistoryQuery['order'] });
  else emit('query', { searchMode: value as HistoryQuery['searchMode'] });
}
onMounted(() => {
  if (list.value && typeof ResizeObserver !== 'undefined') { observer = new ResizeObserver(() => { height.value = list.value?.clientHeight || 500; width.value = list.value?.clientWidth ?? 0; }); observer.observe(list.value); height.value = list.value.clientHeight || 500; width.value = list.value.clientWidth; }
});
onBeforeUnmount(() => { hideTip(); observer?.disconnect(); clearTimeout(queryTimer); layout.clear(); });
function sideFor(oid: string): 'above' | 'below' {
  const viewport = list.value, index = indexOf(oid);
  if (!viewport || index < 0) return 'below';
  return (index + offset.value) * rowHeight.value - geometry.value.plainScrollTop(viewport.scrollTop, viewport.clientHeight) < viewport.clientHeight / 2 ? 'below' : 'above';
}
function focusSearch(): void { searchInput.value?.focus(); searchInput.value?.select(); }
defineExpose({ reveal, focusSearch, center: (oid: string) => reveal(oid, true), indexOf, position, restore, sideFor, focus: () => list.value?.focus({ preventScroll: true }) });
</script>

<template>
  <section class="hp-panel" :aria-label="text('提交历史', 'Commit history')" :style="{ '--history-columns': columns, fontSize: `${settings.fontSize}px` }" @pointercancel="preview = null">
    <header class="hp-toolbar">
      <h2>{{ text('提交历史', 'Commit history') }} <Badge class="hp-count">{{ commits.length.toLocaleString() }}</Badge></h2>
      <label><span class="sr-only">{{ text('历史范围', 'History scope') }}</span><NativeSelect :value="query?.scope?.kind ?? 'all'" @change="querySelect($event, 'scope')"><option value="all">{{ text('所有分支', 'All branches') }}</option><option value="head">{{ text('当前 HEAD', 'Current HEAD') }}</option><option v-if="query?.scope?.kind === 'refs' || query?.scope?.kind === 'glob'" :value="query.scope.kind">{{ text('指定引用', 'Selected refs') }}</option></NativeSelect></label>
      <NativeSelect :aria-label="text('历史顺序', 'History order')" :value="query?.order ?? settings.order" @change="querySelect($event, 'order')"><option value="date">{{ text('提交时间', 'Commit date') }}</option><option value="topo">{{ text('拓扑顺序', 'Topology') }}</option><option value="author-date">{{ text('作者时间', 'Author date') }}</option></NativeSelect>
      <div class="hp-search"><label for="history-search" class="sr-only">{{ text('搜索历史', 'Search history') }}</label><Input ref="searchInput" id="history-search" v-model="search" type="search" :placeholder="text('搜索历史…', 'Search history…')" @input="searchChanged" @compositionstart="composing = true" @compositionend="composing = false; searchChanged()" /></div>
      <label><span class="sr-only">{{ text('搜索字段', 'Search field') }}</span><NativeSelect :value="query?.searchMode ?? 'all'" @change="querySelect($event, 'searchMode')"><option value="all">{{ text('全部字段', 'All fields') }}</option><option value="message">{{ text('提交说明', 'Message') }}</option><option value="author">{{ text('作者', 'Author') }}</option><option value="hash">OID</option><option value="date">{{ text('日期', 'Date') }}</option><option value="refs">{{ text('引用', 'References') }}</option></NativeSelect></label>
      <DisclosureButton type="button" class="hp-display-toggle" :expanded="displayOpen" aria-controls="history-display" @click="displayOpen = !displayOpen">{{ text('列与日期', 'Columns & dates') }}</DisclosureButton>
      <Button type="button" class="hp-containment" :disabled="selectedIndex < 0" :title="text('包含所选提交的引用', 'References containing the selected commit')" @click="selected && emit('containment', selected)">{{ text('包含关系…', 'Containment…') }}</Button>
      <slot name="toolbar" />
    </header>
    <div v-if="displayOpen" id="history-display" class="hp-display" role="group" :aria-label="text('列与日期', 'Columns and dates')">
      <label v-for="key in optionalColumns" :key="key"><Checkbox :aria-label="columnNames[key]" :data-column="key" :model-value="settings.columns[key]" @update:model-value="toggleColumn(key, $event === true)" />{{ columnNames[key] }}</label>
      <NativeSelect :aria-label="text('日期来源', 'Date source')" :value="settings.dateSource" @change="dateChanged('dateSource', $event)">
        <option value="author">{{ text('作者时间', 'Author date') }}</option><option value="committer">{{ text('提交者时间', 'Committer date') }}</option>
      </NativeSelect>
      <NativeSelect :aria-label="text('日期格式', 'Date format')" :value="settings.dateFormat" @change="dateChanged('dateFormat', $event)">
        <option value="relative">{{ text('相对时间', 'Relative') }}</option><option value="local">{{ text('本地日期与时间', 'Local date and time') }}</option><option value="date">{{ text('本地日期', 'Local date') }}</option>
        <option value="iso">{{ text('ISO 日期与时间', 'ISO date and time') }}</option><option value="iso-date">{{ text('ISO 日期', 'ISO date') }}</option>
      </NativeSelect>
    </div>
    <div v-if="comparisonBase" class="hp-base">{{ text('比较基准', 'Comparison base') }} <code>{{ shortOid(comparisonBase) }}</code><Button type="button" @click="emit('comparisonBase', null)">{{ text('清除', 'Clear') }}</Button><Button v-if="selected && selected !== comparisonBase" type="button" @click="emit('compare', { base: comparisonBase, target: selected })">{{ text('与选中提交比较', 'Compare with selection') }}</Button></div>
    <Notice v-if="error" class="hp-error" role="alert">{{ error }} <Button type="button" @click="emit('retry')">{{ text('重试', 'Retry') }}</Button></Notice>
    <div class="hp-column-clip">
      <div class="hp-columns" :style="{ minWidth: `${minWidth}px`, width: width ? `${width}px` : undefined, transform: `translateX(${-scrollLeft}px)` }">
        <div v-for="key in headerKeys" :key="key" :data-column="key" class="hp-heading">
          {{ columnNames[key] }}
          <SizeHandle v-if="canResize && key !== 'message'" :model-value="widths[key]" :min="60" :max="key === 'graph' ? 640 : 400" :owner="generation"
            :label="text(`调整${columnNames[key]}列宽`, `Resize ${columnNames[key].toLowerCase()}`)" @update:model-value="resize(key, $event)" @change="resize(key, $event, true)" />
        </div>
      </div>
    </div>
    <div ref="list" class="hp-list" role="listbox" :aria-label="text('提交列表', 'Commits')" :aria-busy="loading" :aria-activedescendant="activeId" tabindex="0" @scroll="onScroll" @keydown="keydown">
      <div class="hp-canvas" :style="{ height: `${geometry.totalHeight}px`, minWidth: `${minWidth}px` }">
        <Button v-if="workingRow && working && counts" type="button" class="hp-working" data-oid="WORKTREE" :style="{ height: `${rowHeight}px` }" :title="text('打开本地修改', 'Open local changes')" @click="emit('openWorking')">
          <svg class="hp-graph" :width="widths.graph" :height="rowHeight" aria-hidden="true">
            <path v-for="(edge, i) in workingRow.edges" :key="i" :d="edgePath(edge)" :stroke="color(edge.color)" fill="none" stroke-width="1.5" stroke-dasharray="3 3" />
            <circle class="hp-node" :cx="16 + workingRow.lane * 14" :cy="rowHeight / 2" r="4.2" :fill="settings.uncommittedStyle === 'open' ? 'var(--panel)' : color(workingRow.color)" :stroke="color(workingRow.color)" stroke-width="1.6" />
          </svg>
          <span class="hp-message"><strong>{{ text('工作区', 'Working tree') }}</strong><span>{{ workingCount }} {{ text('项修改', 'changed') }}</span>
            <span v-if="settings.showUntracked && counts.untracked">· {{ counts.untracked }} {{ text('未跟踪', 'untracked') }}</span>
            <span v-if="working.operation">{{ working.operation }}</span><span v-if="working.conflicts" class="hp-conflicts">{{ working.conflicts }} {{ text('项冲突', 'conflicts') }}</span>
          </span>
          <span v-if="settings.columns.date" class="hp-time">{{ text('未提交', 'Uncommitted') }}</span>
        </Button>
        <div v-for="row in visible" :id="`history-row-${row.commit.oid}`" :key="row.commit.oid" class="hp-row" :aria-describedby="tip?.oid === row.commit.oid ? tooltipId : undefined" @pointerenter="hover(row.commit.oid, $event)" @pointerleave="hideTip" @pointerdown="hideTip" :class="{ 'is-selected': row.commit.oid === selected, 'is-base': row.commit.oid === comparisonBase, 'is-muted': settings.muteMerges && row.commit.parents.length > 1 || settings.muteNonAncestors && row.commit.inHead === false }" role="option" :aria-selected="row.commit.oid === selected" :aria-posinset="row.index - offset + 1" :aria-setsize="hasMore ? -1 : commits.length" :style="{ top: `${geometry.top(row.index)}px`, height: `${rowHeight}px` }" @click="choose(row.commit, $event)" @contextmenu.prevent="emit('context', { commit: row.commit, event: $event })">
          <svg v-if="row.graph" class="hp-graph" :width="widths.graph" :height="rowHeight" :style="{ opacity: graphOpacity(row.graph) }" aria-hidden="true">
            <path v-for="(edge, edgeIndex) in row.graph.edges" :key="edgeIndex" :d="edgePath(edge)" :stroke="color(edge.color)" fill="none" stroke-width="1.5" />
            <polygon v-if="row.graph.nodeKind === 'stash'" class="hp-node" points="0,-5 5,0 0,5 -5,0" :transform="`translate(${16 + row.graph.lane * 14} ${rowHeight / 2})`" :fill="color(row.graph.color)" />
            <circle v-else class="hp-node" :cx="16 + row.graph.lane * 14" :cy="rowHeight / 2" :r="row.graph.merge ? 4.5 : 3.5" :fill="row.graph.merge ? 'var(--panel)' : color(row.graph.color)" :stroke="color(row.graph.color)" stroke-width="1.6" />
            <circle v-if="row.commit.oid === headOid" class="hp-head-ring" :cx="16 + row.graph.lane * 14" :cy="rowHeight / 2" r="6.5" fill="none" :stroke="color(row.graph.color)" />
          </svg><span v-else />
          <div class="hp-message" :class="`labels-${settings.labelAlignment}`">
            <span v-if="row.commit.oid === headOid" class="hp-head">HEAD</span>
            <span class="hp-labels">
              <span v-for="group in row.labels" :key="group[0].fullName" :class="{ 'hp-combined': group.length > 1 }">
                <Button v-for="refLabel in group" :key="refLabel.fullName" type="button" class="hp-ref" :class="[`ref-${refLabel.kind}`, { current: refLabel.current }]" :data-ref="refLabel.fullName" :title="refLabel.upstream ? `${refLabel.fullName} → ${refLabel.upstream}` : refLabel.fullName" :aria-label="`${text('引用菜单', 'Reference menu')}: ${refLabel.fullName}`" aria-haspopup="menu" @click="refContext(refLabel, row.commit, $event)" @contextmenu="refContext(refLabel, row.commit, $event)" @keydown="refKey(refLabel, row.commit, $event)">{{ refLabel.name }}</Button>
              </span>
            </span>
            <MessageText class="hp-subject" :title="row.commit.subject" :text="row.commit.subject || text('（无主题）', '(No subject)')" :settings="settings" inline @open-url="emit('openUrl', $event)" />
          </div>
          <span v-if="settings.columns.date" class="hp-time" :title="formatDate(commitDate(row.commit, settings.dateSource), 'iso')">{{ formatDate(commitDate(row.commit, settings.dateSource), settings.dateFormat) }}</span>
          <span v-if="settings.columns.author" class="hp-author" :title="`${row.commit.author} <${row.commit.email}>`"><AuthorAvatar v-if="settings.avatars && row.commit.email.trim()" :email="row.commit.email" />{{ row.commit.author }}</span>
          <code v-if="settings.columns.commit" class="hp-hash" :title="row.commit.oid">{{ shortOid(row.commit.oid) }}</code>
        </div>
        <div v-if="geometry.slotIndex >= 0" class="hp-inline-inspector" :style="{ top: `${geometry.slotTop}px`, height: `${geometry.slotHeight}px`, left: `${scrollLeft}px`, width: `${width}px` }" role="region" :aria-label="text('内嵌提交详情', 'Inline commit details')"><slot name="inspector" /></div>
      </div>
      <div v-if="!commits.length && !workingCount && !loading && !error" class="hp-empty">{{ text('没有匹配的提交。请调整范围或搜索条件。', 'No matching commits. Adjust the scope or search.') }}</div>
      <Notice loading v-if="loading" class="hp-loading" role="status">{{ text('正在读取历史…', 'Reading history…') }}</Notice>
      <div v-if="hasMore" class="hp-more"><Button type="button" :disabled="loading" @click="requested = false; requestMore()">{{ loading ? text('读取中…', 'Loading…') : text('加载更多历史', 'Load more history') }}</Button></div>
    </div>
    <FloatingHint v-if="tip" :id="tooltipId" class="hp-tip" :style="{ left: tip.left + 'px', top: tip.top + 'px', transform: tip.above ? 'translateY(-100%)' : undefined }">
      <strong>{{ shortOid(tip.oid) }} · {{ tip.head ? text('包含在 HEAD 中', 'In HEAD') : text('不在 HEAD 中', 'Not in HEAD') }}</strong>
      <div>{{ tip.names.join(', ') || text('没有包含该提交的引用', 'No containing references') }}<span v-if="tip.more"> … +{{ tip.more }}</span></div>
    </FloatingHint>
    <footer class="hp-footer"><span>{{ commits.length.toLocaleString() }} {{ text('个已加载提交', 'loaded commits') }}{{ hasMore ? text(' · 还有更多', ' · More available') : '' }}</span><span>{{ text('Shift / Ctrl / Cmd + 点击比较 · 方向键浏览', 'Shift / Ctrl / Cmd + click to compare · Arrow keys to browse') }}</span></footer>
  </section>
</template>

<style scoped>
.hp-panel { display:flex; flex-direction:column; height:100%; min-height:0; min-width:0; overflow:hidden; background:var(--panel); color:var(--text); font-family:"Segoe UI","Microsoft YaHei UI",sans-serif; }
.hp-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:6px 8px; flex-shrink:0; min-width:0; max-width:100%; min-height:48px; box-sizing:border-box; padding:8px 12px; border-bottom:1px solid var(--line); }
.hp-toolbar > label { flex:0 1 auto; min-width:0; max-width:100%; }
.hp-toolbar select { width:100%; min-width:0; max-width:116px; box-sizing:border-box; }
.hp-toolbar :deep(button) { flex-shrink:0; max-width:100%; white-space:nowrap; }
.hp-display { display:flex; flex-wrap:wrap; align-items:center; gap:6px 12px; padding:6px 12px; border-bottom:1px solid var(--line); font-size:12px; }
.hp-display label { display:flex; gap:4px; align-items:center; } .hp-display [data-slot="checkbox"] { margin:0; padding:0; min-height:0; } .hp-display select { max-width:100%; }
.hp-display-toggle[aria-expanded="true"] { border-color:var(--brand); color:var(--brand); }
h2 { margin:0; display:flex; flex:0 1 auto; min-width:0; align-items:center; gap:6px; font-size:13px; font-weight:600; white-space:nowrap; }
.hp-count { flex-shrink:0; color:var(--muted); border:1px solid var(--line); border-radius:3px; padding:0 5px; font-size:11px; font-variant-numeric:tabular-nums; }
select,input,button { color:inherit; font:inherit; font-size:12px; border:1px solid var(--line); background:var(--panel-muted); border-radius:4px; min-height:28px; padding:3px 7px; }
select { max-width:130px; } button { cursor:pointer; } button:disabled { opacity:.5; cursor:default; } :is(button,input,select):focus-visible { outline:2px solid var(--brand); outline-offset:1px; }
.hp-search { margin-left:auto; min-width:min(128px,100%); max-width:240px; flex:1 1 152px; } .hp-search input { width:100%; min-width:0; box-sizing:border-box; }
.hp-column-clip { overflow:clip; flex-shrink:0; border-bottom:1px solid var(--line); background:var(--panel-muted); } .hp-columns,.hp-row,.hp-working { display:grid; grid-template-columns:var(--history-columns); align-items:center; }
.hp-columns { height:30px; color:var(--muted); font-size:11px; } .hp-heading { display:flex; align-items:center; justify-content:space-between; padding-left:10px; white-space:nowrap; height:100%; }
.hp-heading :deep(.size-handle) { height:100%; width:7px; background:linear-gradient(var(--line),var(--line)) center / 1px 55% no-repeat; }
.hp-heading :deep(.size-handle:is(:hover,:focus-visible)) { background-color:var(--brand); }
.hp-list { flex:1; min-height:0; overflow:auto; scrollbar-gutter:stable; } .hp-list:focus-visible { outline:1px solid var(--brand); outline-offset:-1px; }
.hp-canvas { position:relative; } .hp-inline-inspector { position:absolute; box-sizing:border-box; overflow:hidden; border-block:1px solid var(--line); background:var(--panel); z-index:2; } .hp-row,.hp-working { position:absolute; left:0; right:0; box-sizing:border-box; user-select:none; }
.hp-working { width:100%; top:0; padding:0; min-height:0; border:0; border-radius:0; text-align:left; color:var(--muted); outline-offset:-2px; }
.hp-working .hp-message { white-space:nowrap; overflow:hidden; } .hp-working strong { color:var(--brand); } .hp-conflicts { color:var(--danger); }
.hp-row { cursor:default; } .hp-row:hover,.hp-working:hover { background:color-mix(in srgb,var(--brand) 7%,var(--panel)); } .hp-row.is-selected { background:color-mix(in srgb,var(--brand) 11%,var(--panel)); box-shadow:inset 2px 0 var(--brand); }
.hp-row.is-base { outline:1px dashed var(--brand); outline-offset:-1px; } .hp-row.is-muted .hp-subject { color:var(--muted); } .hp-graph { display:block; overflow:hidden; }
.hp-message { display:flex; align-items:center; gap:6px; min-width:0; padding-right:12px; } .hp-subject { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.hp-head { color:var(--brand); font:600 11px Consolas,monospace; } .hp-labels,.hp-labels > span { display:inline-flex; align-items:center; min-width:0; }
.hp-labels { gap:4px; max-width:70%; flex-shrink:0; overflow:hidden; } .hp-labels:empty { display:none; }
.labels-right .hp-labels { order:1; margin-left:auto; } .labels-branches .hp-labels { display:inline-flex; min-width:min(30%,180px); }
.hp-ref { min-height:20px; min-width:0; max-width:145px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; border:1px solid var(--line); background:var(--panel-muted); border-radius:3px; padding:0 5px; font-size:11px; color:var(--muted); }
.hp-combined .hp-ref:first-child { border-radius:3px 0 0 3px; } .hp-combined .hp-ref:last-child { border-radius:0 3px 3px 0; margin-left:-1px; }
.hp-ref.ref-tag { border-style:dashed; } .hp-ref.ref-stash { font-style:italic; } .hp-ref:hover,.hp-ref:focus-visible { color:var(--brand); border-color:var(--brand); outline-offset:-2px; }
.hp-ref.current { color:var(--brand); border-color:color-mix(in srgb,var(--brand) 35%,var(--line)); }
.hp-time,.hp-author,.hp-hash { padding-left:10px; padding-right:8px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; color:var(--muted); font-size:12px; }
.hp-hash { font-family:Consolas,"Cascadia Code",monospace; font-size:11px; }.hp-base { display:flex; align-items:center; gap:8px; padding:5px 14px; color:var(--brand); border-bottom:1px solid var(--line); font-size:12px; }
.hp-error { color:var(--danger); padding:8px 14px; white-space:pre-wrap; }.hp-empty,.hp-loading,.hp-more { text-align:center; padding:26px 14px; color:var(--muted); font-size:12px; }
.hp-tip { position:fixed; z-index:15; pointer-events:none; max-width:360px; max-height:40vh; overflow:hidden; overflow-wrap:anywhere; padding:8px 10px; border:1px solid var(--line); border-radius:4px; background:var(--panel); color:var(--text); font-size:12px; }
.hp-footer { display:flex; justify-content:space-between; gap:12px; padding:5px 14px; border-top:1px solid var(--line); font-size:11px; color:var(--muted); flex-shrink:0; }
.sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
@media (forced-colors: active) { .hp-graph :is(path,circle,polygon) { stroke:CanvasText; } .hp-graph .hp-node { fill:Canvas; } }
</style>
