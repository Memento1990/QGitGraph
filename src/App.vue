<script setup lang="ts">
import TabList from '@/components/ui/tabs/TabList.vue';
import TabButton from '@/components/ui/tabs/TabButton.vue';
import { Badge } from '@/components/ui/badge';
import CommandList from '@/components/ui/CommandList.vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/feedback';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogClose } from '@/components/ui/dialog';
import { Activity, ArrowLeft, Check, ChevronRight, FolderGit2, FolderOpen, GitBranch, GitCommitHorizontal, GitFork, Maximize2, Minus, Moon, PanelLeftClose, PanelLeftOpen, RefreshCw, Search, Settings2, ShieldCheck, ShieldX, Sun, X } from 'lucide-vue-next';
import type { ActionKind, ChangedFile, Commit, DiffQuery, GitAction, GitRef, Host, NativeTrustState, ReviewSession, SettingsPatch, Stash, SubmoduleInfo, ViewState } from './shared/protocol';
import { DEFAULT_SETTINGS } from './shared/protocol';
import { createWorkspaceController } from './controllers/workspace';
import { createHistoryController, type WorkingDiffOpen } from './controllers/history';
import { ACTION_LABELS, createActionsController, type ActionBinding, type ControllerResult } from './controllers/actions';
import { createLocalChangesController, type LocalDiffSelection } from './controllers/local-changes';
import { errorMessage } from './lib/format';
import { configureLocale, resolveText } from './lib/i18n';
import { useLocale } from './lib/vue-locale';
import type { NavigationAction, NavigationRepository } from './lib/vue-navigation';
import { Requests } from './lib/requests';
import { branchNeighbours, editableTarget, matchesShortcut } from './lib/navigation';
import RepositorySidebar from './components/RepositorySidebar.vue';
import RepositoryMenu from './components/RepositoryMenu.vue';
import BranchPicker from './components/BranchPicker.vue';
import RepositoryOpenDialog from './components/RepositoryOpenDialog.vue';
import HistoryQueryDialog from './components/HistoryQueryDialog.vue';
import HistoryPanel from './components/HistoryPanel.vue';
import CommitInspector from './components/CommitInspector.vue';
import DiffPanel from './components/DiffPanel.vue';
import LocalChangesPanel from './components/LocalChangesPanel.vue';
import ActionDialog from './components/ActionDialog.vue';
import SettingsDialog from './components/SettingsDialog.vue';
import TrustDialog from './components/TrustDialog.vue';
import MetadataDialog from './components/MetadataDialog.vue';
import SizeHandle from './components/SizeHandle.vue';

const props=defineProps<{host:Host}>();
const { text }=useLocale();
const workspace=createWorkspaceController(props.host,{capture:captureHistory,restore:restoreHistory});
const settings=workspace.settings;
const active=computed(()=>workspace.repo.current);
const snapshot=computed(()=>workspace.repo.snapshot);
const counts=workspace.counts;
const history=createHistoryController(props.host,{store:workspace.store,settings:()=>settings.value,onResultError:showError});
const rootError=ref(''),resultText=ref(''),settingsError=ref('');
const requests=new Requests(id=>props.host.cancel(id));
const sidebarOpen=ref(true),localOpen=ref(false),detailOpen=ref(true),mainTab=ref<'history'|'working'|'document'>('history');
const queryOpen=ref(false);
const openDialog=ref(false),settingsOpen=ref(false),trustOpen=ref(false),commandsOpen=ref(false),branchOpen=ref(false);
const settingsScope=ref<'global'|'repository'>('global');
const branchTarget=shallowRef<NavigationRepository|null>(null),branchRefs=shallowRef<GitRef[]>([]);
const parent=shallowRef<{path:string;name:string}|null>(null);
const localNode=ref<HTMLElement|null>(null),localHost=ref<HTMLElement|null>(null),sidebarLocalHost=ref<HTMLElement|null>(null);
const sidebarWidth=ref(340),localWidth=ref(350),detailWidth=ref(360),detailHeight=ref(320),localListHeight=ref(430);
const localInline=computed(()=>localOpen.value&&sidebarOpen.value&&settings.value.localChangesPosition==='inline');
const writeBusy=computed(()=>actions.state.busy);
const navigationBusy=computed(()=>writeBusy.value||workspace.repo.loading||workspace.directory.loading);
const metadata=ref<{open:boolean;kind:'tag'|'stash'|'containment'|'remotes'|'archive'|'pull-request'|'reviews'|'diagnostics';target?:string}>({open:false,kind:'remotes'});
const fileMenu=shallowRef<{file:ChangedFile;repoId:string;generation:number;query:DiffQuery;working?:boolean}|null>(null);
const refMenu=shallowRef<GitRef|null>(null),refMenuOpen=ref(false),refMenuBinding=shallowRef<{repoId:string;generation:number}|null>(null);
const fileMenuOpen=ref(false);
const contextBinding=shallowRef<{repoId:string;generation:number}|null>(null);
const comparisonBase=ref<string|null>(null),contextCommit=shallowRef<Commit|null>(null),contextOpen=ref(false),inlineSide=ref<'above'|'below'>('below');
const historyPanel=ref<InstanceType<typeof HistoryPanel>|null>(null);
const neighbours=shallowRef<{direction:'parent'|'child';options:{oid:string;subject:string}[]}|null>(null);
function captureHistory():Pick<ViewState,'scrollTop'|'scrollLeft'|'detail'|'filter'|'collapsed'>{
  const position=historyPanel.value?.position()??{scrollTop:0,scrollLeft:0};
  const inspector=detailOpen.value||showDocument.value?history.captureView(inlineSide.value,showDocument.value):{detail:undefined,filter:{}};
  return {...position,collapsed:undefined,...inspector};
}
function restoreHistory(view:ViewState){
  historyPanel.value?.restore(view.scrollTop,view.scrollLeft??0);
  inlineSide.value=view.detail?.inlineSide??'below';detailOpen.value=Boolean(view.detail);
  if(view.detail?.selection.kind==='compare')comparisonBase.value=view.detail.selection.base??null;
  void history.restoreView(view);
}
const actionDeps={host:props.host,getRepository:()=>active.value,getGeneration:()=>workspace.repo.generation,getSnapshot:()=>snapshot.value,getSettings:()=>settings.value,getBusy:()=>workspace.repo.loading||workspace.directory.loading,getLoading:()=>workspace.repo.loading||workspace.repo.refreshing,getError:()=>workspace.repo.error,onRefresh:async(value:NonNullable<typeof snapshot.value>,binding:ActionBinding)=>{
  if(!workspace.applySnapshot(value,binding.generation))return;
  history.invalidate();
  if(!await workspace.refreshAfterAction(binding.repoId,binding.generation))throw workspace.error.value??new Error(text('写入后刷新失败。','Post-write refresh failed.'));
},onResult:operationResult,onError:showError};
const actions=createActionsController(actionDeps);
const local=createLocalChangesController(actionDeps);
const commandSearch=ref('');
const commandItems=computed(()=>actions.available.filter(item=>resolveText(item.label).toLocaleLowerCase().includes(commandSearch.value.toLocaleLowerCase())));
const navigation=computed<NavigationRepository[]>(()=>{
  const candidates=workspace.directory.discovery?.repositories??[];
  const sources=workspace.directory.discovery?candidates:workspace.recent.value.map(item=>({path:item.path,components:[item.name],marker:'git-directory' as const}));
  const paths=new Map(sources.map(item=>[item.path,item]));
  if(active.value&&!paths.has(active.value.path))paths.set(active.value.path,{path:active.value.path,components:[active.value.name],marker:active.value.bare?'bare':'git-directory'});
  return [...paths.values()].map(candidate=>{
    const current=active.value?.path===candidate.path,summary=workspace.summaries.value.get(candidate.path)?.summary;
    return {key:candidate.path,path:candidate.path,name:current?active.value!.name:candidate.components.at(-1)??candidate.path,branch:current?active.value!.branch:summary?.branch??null,head:current?active.value!.head:summary?.head??null,changes:current?counts.value?.changed??null:summary?.changes??null,ahead:current?workspace.status.value.tracking.ahead:summary?.ahead??null,behind:current?workspace.status.value.tracking.behind:summary?.behind??null,repository:current?active.value!:undefined,candidate};
  });
});
const currentNavigation=computed(()=>navigation.value.find(item=>item.path===active.value?.path)??null);
const visibleError=computed(()=>rootError.value||workspace.error.value&&errorMessage(workspace.error.value)||'');
const status=workspace.status;
const taskState=computed(()=>workspace.busy.value||writeBusy.value?'running':'idle');
const taskSequence=ref(0);
watch([taskState,()=>workspace.repo.lastSuccessfulRefresh,()=>workspace.history.commits,()=>workspace.history.ready],()=>{taskSequence.value++;},{flush:'sync'});
const showWorkingDiff=computed(()=>mainTab.value==='working'&&history.diff.state.selection&&!history.diff.state.historical);
const showDocument=computed(()=>mainTab.value==='document'&&history.state.activeDocument!==null);
const showDetails=computed(()=>detailOpen.value&&history.state.selection!==null);
const theme=computed(()=>settings.value.theme==='system'?(systemDark.value?'dark':'light'):settings.value.theme);
const systemDark=ref(typeof matchMedia==='function'?matchMedia('(prefers-color-scheme: dark)').matches:true);
let media:MediaQueryList|undefined;
function showError(error:unknown){rootError.value=errorMessage(error);}
async function operationResult(event:ControllerResult){
  if(event.binding.generation!==workspace.repo.generation)return;
  resultText.value=event.result.output||text(event.status==='completed'?'操作已完成并刷新。':'操作已启动或暂停，尚未完成。',event.status==='completed'?'Operation completed and refreshed.':'Operation started or paused; not completed.');
}
watch(writeBusy,value=>workspace.setActionBusy(value),{flush:'sync'});
// Read the snapshot and the corresponding repository together, after both assignments.
watch([snapshot,active,()=>workspace.repo.generation,()=>workspace.repo.error],()=>{
  local.update();
  if(fileMenu.value?.working){fileMenuOpen.value=false;fileMenu.value=null;}
  if(!history.diff.state.selection||history.diff.state.historical)return;
  history.diff.clear();
  const selected=local.state.selected;
  if(localOpen.value&&mainTab.value==='working'&&selected){
    const next=local.preview(selected.group,selected.path);if(next)void history.openWorking(next);
  }
},{immediate:true});
watch(theme,value=>{document.documentElement.dataset.theme=value;document.documentElement.classList.toggle('dark',value==='dark');},{immediate:true});
watch(()=>workspace.state.value.settings.language,value=>configureLocale(value),{immediate:true});
watch(()=>workspace.repo.generation,()=>{
  requests.cancelAll();history.cancel();
  const diff=history.diff.state;
  if(diff.status==='loading'||diff.sides.old.status==='loading'||diff.sides.new.status==='loading')history.diff.cancel();
  neighbours.value=null;
},{flush:'sync'});
watch(()=>history.state.generation,()=>{
  comparisonBase.value=null;contextOpen.value=false;contextCommit.value=null;branchOpen.value=false;refMenuOpen.value=false;refMenu.value=null;fileMenuOpen.value=false;fileMenu.value=null;metadata.value.open=false;
  localOpen.value=false;mainTab.value='history';detailOpen.value=true;inlineSide.value='below';
  void nextTick(placeLocal);
});
// An attempted open is not an activation. Keep the old surface intact if the Host rejects it.
watch(active,(value,previous)=>history.setRepository(value,value&&previous?.id===value.id?history.state.generation:workspace.repo.generation),{flush:'sync'});
watch(()=>history.state.activeDocument,value=>{if(value)mainTab.value='document';else if(mainTab.value==='document')mainTab.value='history';});
function closeTab(id:string,event:MouseEvent){
  const list=(event.currentTarget as HTMLElement).closest('[role="tablist"]');
  void history.closeDocument(id);
  void nextTick(()=>list?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus());
}
watch(()=>workspace.reveal.value,value=>{
  if(value&&value.generation===workspace.repo.generation&&value.repoId===active.value?.id&&value.oid===workspace.history.selected){
    if(!value.centerOnly){detailOpen.value=true;mainTab.value='history';void history.select(value.oid);}
    void nextTick(()=>{
      if(value.generation!==workspace.repo.generation||value.repoId!==active.value?.id||value.oid!==workspace.history.selected||mainTab.value!=='history')return;
      historyPanel.value?.center(value.oid);
      if(!value.centerOnly)historyPanel.value?.focus();
    });
  }
});
watch([detailOpen,mainTab,()=>history.state.status,()=>history.state.selection,()=>history.state.selectedPath,()=>history.state.fileFilter,
  ()=>history.state.fullMessage,()=>history.state.collapsed,()=>history.state.filesScrollTop,()=>history.state.filesScrollLeft,()=>history.state.metadataScrollTop,
  ()=>history.diff.state.reading],()=>workspace.queueView());
function historyIntent(){history.cancelRestore();workspace.queueView(true);}
watch(()=>workspace.state.value.layout,value=>{localWidth.value=value.localWidth??350;detailHeight.value=value.detailSize;localListHeight.value=Math.max(400,value.localListSize??430);},{immediate:true});
watch([()=>workspace.directory.scope?.root,()=>workspace.directory.scope?.width],()=>{
  const width=workspace.directory.scope?.width;
  if(width!==undefined)sidebarWidth.value=Math.max(300,Math.min(640,width));
},{flush:'sync'});
watch(()=>workspace.directory.scope?.collapsed,value=>{if(value!==undefined)sidebarOpen.value=!value;},{immediate:true});
watch([localInline,localOpen,localNode,localHost,sidebarLocalHost],()=>void nextTick(placeLocal),{flush:'post'});
function placeLocal(){const node=localNode.value,target=localInline.value?sidebarLocalHost.value:localHost.value;if(node&&target&&node.parentElement!==target)target.appendChild(node);}
function directoryRefresh(path:string){if(workspace.directory.scope?.root===path){void workspace.openDirectory(path,workspace.directory.scope.depth);}else if(active.value?.path===path){void workspace.refresh();}else workspace.refreshSummaries(path);}
function visibleRepositories(paths:string[]){const visible=new Set(paths);workspace.setVisibleCandidates((workspace.directory.discovery?.repositories??[]).filter(item=>visible.has(item.path)));}
async function selectRepository(path:string){
  if(navigationBusy.value)return;
  if(active.value?.path===path){toggleLocal();return;}
  parent.value=null;await openPath(path);
}
async function openPath(path:string){
  const candidate=workspace.directory.discovery?.repositories.find(item=>item.path===path);
  return candidate?workspace.selectRepository(candidate):workspace.openRepository(path);
}
function showOpenDialog(){workspace.repo.error=null;workspace.directory.error=null;openDialog.value=true;}
async function openRequest(value:{mode:'repository'|'directory';path:string;depth:number}){
  rootError.value='';
  const ok=value.mode==='directory'?await workspace.openDirectory(value.path,value.depth):await workspace.openRepository(value.path);
  if(ok)openDialog.value=false;
}
async function pick(mode:'repository'|'directory'){
  const ok=mode==='directory'?await workspace.pickDirectory():await workspace.pickRepository();
  if(ok)openDialog.value=false;
}
async function routeAction(event:NavigationAction){
  if(writeBusy.value)return;
  const generation=workspace.repo.generation;
  if(active.value?.path!==event.repoPath){const ok=await openPath(event.repoPath);if(!ok||active.value?.path!==event.repoPath)return;}
  else if(generation!==workspace.repo.generation)return;
  if(event.kind==='checkout'){await openBranchPicker();return;}
  if(event.kind==='settings'){settingsScope.value='repository';settingsOpen.value=true;return;}
  if(event.kind==='terminal'||event.kind==='editor'){
    const repo=active.value;if(!repo)return;
    if(!repo.trusted){trustOpen.value=true;return;}
    const owner=workspace.repo.generation;
    try{if(event.kind==='terminal')await props.host.openTerminal(repo.id);else await props.host.openEditor(repo.id,'');}
    catch(error){if(owner===workspace.repo.generation)showError(error);}
    return;
  }
  if(!active.value?.trusted){trustOpen.value=true;return;}
  await actions.open(event.kind);
}
async function openBranchPicker(){const repo=active.value;if(!repo)return;branchTarget.value=currentNavigation.value;branchRefs.value=[...workspace.refs.value];branchOpen.value=true;}
async function checkout(value:{ref:GitRef;localName?:string}){
  const target=branchTarget.value;
  if(!target||target.path!==active.value?.path||!workspace.refs.value.some(item=>item.fullName===value.ref.fullName&&item.oid===value.ref.oid&&item.kind===value.ref.kind))return;
  branchOpen.value=false;
  if(!active.value?.trusted){trustOpen.value=true;return;}
  if(value.ref.kind==='remote'){
    const remote=[...workspace.remotes.value].sort((a,b)=>b.name.length-a.name.length).find(item=>value.ref.name.startsWith(item.name+'/'));
    if(!remote){showError(text('远程引用归属已变化，请刷新。','Remote reference ownership changed. Refresh first.'));return;}
    await actions.open('checkout-remote',{remote:remote.name,target:value.ref.name.slice(remote.name.length+1),name:value.localName??value.ref.name.slice(remote.name.length+1)});
    if(actions.state.phase==='form')await actions.submit();
  }else{
    await actions.open('checkout',{target:value.ref.kind==='branch'?value.ref.name:value.ref.fullName});
    if(!settings.value.confirmCheckout&&actions.state.phase==='form')await actions.submit();
  }
}
function selectCommit(commit:Commit,ensureOpen=false){
  history.cancelRestore();comparisonBase.value=null;
  inlineSide.value=historyPanel.value?.sideFor(commit.oid)??'below';
  if(!ensureOpen&&history.state.selected===commit.oid&&detailOpen.value)detailOpen.value=false;
  else{detailOpen.value=true;mainTab.value='history';void history.select(commit);}
  workspace.select(commit.oid);
  if(detailOpen.value&&settings.value.autoCenterDetails&&settings.value.detailPosition!=='inline'){
    const generation=workspace.repo.generation;
    void nextTick(()=>{if(generation===workspace.repo.generation&&workspace.history.selected===commit.oid&&mainTab.value==='history')historyPanel.value?.center(commit.oid);});
  }
}
function compareCommits(base:string,target:string){
  comparisonBase.value=base;detailOpen.value=true;mainTab.value='history';void history.compare(base,target);workspace.select(target);
}
function navigateBranch(direction:'parent'|'child',alternate:boolean){
  const oid=workspace.history.selected;if(!oid||workspace.repo.loading)return;
  const commits=workspace.history.commits,detail=history.state.detail?.commit;
  const source=direction==='parent'&&detail?.oid===oid?[detail]:commits;
  const targets=branchNeighbours(source,oid,direction,alternate);
  if(!targets.length){resultText.value=direction==='child'?text('已加载历史中没有匹配的子提交。','No matching child in loaded history.'):text('没有匹配的父提交。','No matching parent.');return;}
  if(targets.length===1){goToNeighbour(targets[0]);return;}
  const wanted=new Set(targets),subjects=new Map<string,string>();
  for(const item of commits)if(wanted.has(item.oid))subjects.set(item.oid,item.subject);
  neighbours.value={direction,options:targets.map(oid=>({oid,subject:subjects.get(oid)??oid}))};
}
function goToNeighbour(oid:string){
  neighbours.value=null;const index=historyPanel.value?.indexOf(oid)??-1;
  if(index>=0)selectCommit(workspace.visibleCommits.value[index],true);
  else{detailOpen.value=true;mainTab.value='history';void history.select(oid);workspace.select(oid);}
  historyPanel.value?.focus();
}
function historyQuery(value:Parameters<typeof workspace.setQuery>[0]){history.cancelRestore();return workspace.setQuery(value);}
async function workingDiff(value:WorkingDiffOpen){mainTab.value='working';await history.openWorking(value);}
function closeDiff(){if(history.state.activeDocument)void history.closeDocument(history.state.activeDocument);else{history.diff.clear();mainTab.value='history';}}
function toggleLocal(){localOpen.value=!localOpen.value;if(localOpen.value)mainTab.value='working';else if(mainTab.value==='working')mainTab.value='history';}
function toggleSidebar(){sidebarOpen.value=!sidebarOpen.value;workspace.setDirectoryPreferences({collapsed:!sidebarOpen.value});}
async function savePreferences(value:{scope:'global'|'repository';patch:SettingsPatch}){
  settingsError.value='';
  try{
    const saved=value.scope==='repository'&&active.value?await workspace.replaceRepositoryPreferences(value.patch):await workspace.savePreferences(value.patch,'global');
    if(!saved)throw workspace.error.value??Error('SAVE_FAILED');
  }catch(error){settingsError.value=errorMessage(error);}
}
async function resetPreferences(value:{scope:'global'|'repository'}){
  if(value.scope==='repository'&&active.value){if(!await workspace.replaceRepositoryPreferences({}))settingsError.value=errorMessage(workspace.error.value);}
  else{workspace.store.state.settings=structuredClone(DEFAULT_SETTINGS);workspace.touchState();if(!await workspace.flush())settingsError.value=errorMessage(workspace.error.value);}
}
function resizeSidebar(value:number){sidebarWidth.value=Math.max(300,Math.min(640,Math.round(value)));workspace.setDirectoryPreferences({width:sidebarWidth.value});}
function resizeLocal(value:number){localWidth.value=value;workspace.updateLayout({localWidth:value});}
function resizeDetails(value:number){detailHeight.value=value;workspace.updateLayout({detailSize:value});}
function resizeLocalFiles(value:number){localListHeight.value=Math.max(400,value);workspace.updateLayout({localListSize:localListHeight.value});}
function showMetadata(kind:typeof metadata.value.kind,target?:string){metadata.value={open:true,kind,target};}
function tagSelected(item:GitRef){if(active.value)void workspace.revealOid(item.oid,true);}
async function stashSelected(item:Stash){if(!active.value)return;detailOpen.value=true;mainTab.value='history';await history.select(item.oid);}
async function submoduleSelected(item:SubmoduleInfo){
  const repo=active.value;if(!repo)return;
  if(!item.initialized){showError(text('此子模块尚未初始化；本版不自动执行初始化或更新。请在受信任的终端中显式处理。','This submodule is uninitialized. This version does not automatically initialize or update it. Use a trusted terminal explicitly.'));return;}
  const parentRepo={path:repo.path,name:repo.name};
  if(await workspace.openRepository(`${repo.path.replace(/[\\/]$/,'')}/${item.path}`))parent.value=parentRepo;
}
async function trustChanged(state:NativeTrustState){
  const decision=state.repositories.find(item=>item.repoId===active.value?.id&&item.path===active.value.path);
  if(active.value){
    const refresh=workspace.trustChanged(decision?.trusted??false);
    history.setRepository(active.value,workspace.repo.generation);
    await refresh;
  }
  workspace.refreshSummaries();
}
async function windowAction(action:'minimize'|'toggle-maximize'|'close'|'drag'){
  try{if(!props.host.windowAction)throw Error(text('窗口操作仅桌面可用','Window operations require the desktop host'));await props.host.windowAction(action);}
  catch(error){showError(error);}
}
function focusHistorySearch(){
  const generation=workspace.repo.generation;
  if(mainTab.value!=='history'){historyIntent();mainTab.value='history';history.activateGraph();}
  void nextTick(()=>{
    if(generation!==workspace.repo.generation||mainTab.value!=='history')return;
    historyPanel.value?.focusSearch();
  });
}
function cycleStash(){
  const items=workspace.stashes.value;
  if(!items.length){resultText.value=text('当前仓库没有储藏。','No stashes in this repository.');return;}
  const index=items.findIndex(item=>item.oid===workspace.history.selected);
  const item=items[(index+1)%items.length];
  if((historyPanel.value?.indexOf(item.oid)??-1)<0){showMetadata('stash',item.selector);return;}
  goToNeighbour(item.oid);
  void nextTick(()=>{if(workspace.history.selected===item.oid)historyPanel.value?.center(item.oid);});
}
function keydown(event:KeyboardEvent){
  if(event.defaultPrevented||event.isComposing||event.keyCode===229||editableTarget(event.target))return;
  if(settingsOpen.value||commandsOpen.value||openDialog.value||queryOpen.value||trustOpen.value||branchOpen.value||metadata.value.open||contextOpen.value||refMenuOpen.value||fileMenuOpen.value||neighbours.value||document.querySelector?.('dialog[open],[role="dialog"],[role="alertdialog"],[role="menu"]'))return;
  const shortcut=settings.value.shortcuts;
  if(active.value&&!navigationBusy.value){
    if(matchesShortcut(event,shortcut.find)){event.preventDefault();focusHistorySearch();return;}
    if(matchesShortcut(event,shortcut.refresh)||matchesShortcut(event,'F5')){event.preventDefault();void workspace.refresh();return;}
    if(matchesShortcut(event,shortcut.head)){event.preventDefault();void workspace.revealHead();return;}
    if(matchesShortcut(event,shortcut.stash)){event.preventDefault();cycleStash();return;}
    if(matchesShortcut(event,'Ctrl+C')&&event.target instanceof Element&&event.target.matches('.hp-list')&&workspace.history.selected&&!window.getSelection?.()?.toString()){
      event.preventDefault();void props.host.copy(workspace.history.selected).catch(showError);return;
    }
    if(matchesShortcut(event,'Escape')&&mainTab.value==='history'&&showDetails.value){event.preventDefault();historyIntent();detailOpen.value=false;historyPanel.value?.focus();return;}
  }
  if(matchesShortcut(event,'Ctrl+K')){event.preventDefault();commandsOpen.value=true;}
  else if(matchesShortcut(event,'Ctrl+,')){event.preventDefault();settingsScope.value='global';settingsOpen.value=true;}
  else if(matchesShortcut(event,'Ctrl+O')&&!navigationBusy.value){event.preventDefault();void pick('repository');}
}
function themeToggle(){void workspace.savePreferences({theme:theme.value==='dark'?'light':'dark'},'global');}
function resumeReview(review:ReviewSession){
  const selection=review.selection;if(!selection||review.repoId!==active.value?.id)return;
  detailOpen.value=true;mainTab.value='history';
  const loading=history.resumeReview(selection);workspace.select(history.state.selected);return loading;
}
function adjacentCommit(direction:-1|1){const items=workspace.visibleCommits.value,index=historyPanel.value?.indexOf(history.state.selected)??-1,next=items[index+direction];if(next){workspace.select(next.oid);detailOpen.value=true;void history.select(next);}}
function resizeRatio(value:number){workspace.updateLayout({detailRatio:value});}
function followCommit(oid:string){void workspace.revealOid(oid,true);}
function workingFileContext(value:LocalDiffSelection){
  fileMenu.value={file:value.file,repoId:value.query.repoId,generation:workspace.repo.generation,query:value.query,working:true};
  fileMenuOpen.value=true;
}
function fileContext(value:{file:ChangedFile;event:MouseEvent|KeyboardEvent}){
  const repo=active.value,selection=history.state.selection;if(!repo||!selection)return;
  fileMenu.value={file:value.file,repoId:repo.id,generation:workspace.repo.generation,query:{repoId:repo.id,requestId:'',base:selection.kind==='commit'?selection.parent??history.state.detail?.base??null:selection.base,target:selection.kind==='commit'?selection.oid:selection.target,path:value.file.path,oldPath:value.file.oldPath??undefined,encoding:settings.value.encoding}};
  fileMenuOpen.value=true;
}
async function fileTool(kind:'copy'|'editor'|'old'|'new'|'external'|'review'){
  const item=fileMenu.value,repo=active.value;fileMenuOpen.value=false;
  if(!item||!repo||item.repoId!==repo.id||item.generation!==workspace.repo.generation)return;
  try{
    if(kind==='copy'){await props.host.copy(item.file.path);return;}
    if(kind==='review'){
      if(item.working)return;
      if(history.state.review.reviewed.has(item.file.path))history.markReviewed(item.file.path,false);
      else await history.openFile(item.file);
      return;
    }
    if(!repo.trusted){trustOpen.value=true;return;}
    if(kind==='editor'&&item.working){await props.host.openEditor(repo.id,item.file.path);return;}
    const request=requests.begin('file-tool'),query={...item.query,requestId:request.id};
    try{if(kind==='editor')await history.openEditor(item.file);else if(kind==='external')await props.host.externalDiff(query);else await props.host.openSnapshot(query,kind);}
    catch(error){if(request.current())showError(error);}
    finally{request.finish();}
  }catch(error){if(item.generation===workspace.repo.generation)showError(error);}
}
async function openUrl(url:string){try{await props.host.openUrl(url);}catch(error){showError(error);}}
const graphCommands={
  branch:['checkout','branch-create','branch-rename','branch-delete','push','merge','rebase'],
  remote:['checkout-remote','remote-branch-delete','fetch-into','pull','merge','set-upstream'],
  tag:['checkout','tag-push','tag-delete'],
  stash:['stash-apply','stash-pop','stash-branch','stash-drop'],
  commit:['checkout','branch-create','tag-create','merge','rebase','cherry-pick','revert','reset','drop'],
} satisfies Record<GitRef['kind']|'commit',ActionKind[]>;
function menuCommands(context:keyof typeof graphCommands){
  const {contextActions,hiddenActions}=settings.value;
  const order=context==='remote'?contextActions.remoteBranch??contextActions.remote:contextActions[context];
  const kinds:ActionKind[]=graphCommands[context];
  return kinds.filter(kind=>!hiddenActions.includes(kind)&&(!order||order.includes(kind)))
    .sort((a,b)=>order?order.indexOf(a)-order.indexOf(b):0);
}
const referenceCommands=computed(()=>refMenu.value?menuCommands(refMenu.value.kind):[]);
const stashForCommit=computed(()=>contextCommit.value?.nodeKind==='stash'?workspace.stashes.value.find(s=>s.oid===contextCommit.value?.oid):undefined);
const commitCommands=computed(()=>menuCommands(stashForCommit.value?'stash':'commit'));
function referenceContext(value:{ref:GitRef;commit:Commit;event:MouseEvent|KeyboardEvent}){if(!active.value)return;refMenu.value={...value.ref};refMenuBinding.value={repoId:active.value.id,generation:workspace.repo.generation};refMenuOpen.value=true;}
async function referenceAction(kind:'history'|'metadata'|'copy'|'archive'|'pull-request'|ActionKind){
  const item=refMenu.value,binding=refMenuBinding.value;refMenuOpen.value=false;
  if(!item||!binding||binding.repoId!==active.value?.id||binding.generation!==workspace.repo.generation)return;
  if(kind==='history'){await historyQuery({scope:{kind:'refs',refs:[item.fullName]}});return;}
  if(kind==='archive'){showMetadata('archive',item.fullName);return;}
  if(kind==='pull-request'){showMetadata('pull-request',item.name);return;}
  if(kind==='copy'){try{await props.host.copy(item.fullName);}catch(error){showError(error);}return;}
  const stash=item.kind==='stash'?workspace.stashes.value.find(s=>s.oid===item.oid):undefined;
  if(item.kind==='stash'&&!stash){showError(text('储藏已变更，请刷新。','Stash changed. Refresh first.'));return;}
  if(kind==='metadata'){if(stash)showMetadata('stash',stash.selector);else if(item.kind==='tag')showMetadata('tag',item.fullName);return;}
  let preset:Partial<GitAction>={target:item.fullName};
  if(stash)preset={target:stash.selector};
  else if(item.kind==='remote'&&kind!=='merge'){
    const remote=[...workspace.remotes.value].sort((a,b)=>b.name.length-a.name.length).find(value=>item.name.startsWith(value.name+'/'));
    if(!remote){showError(text('无法确定远程归属，请刷新。','Cannot resolve the remote. Refresh first.'));return;}
    const branch=item.name.slice(remote.name.length+1);
    preset={remote:remote.name,target:branch,branch:kind==='set-upstream'?active.value.branch??undefined:branch,name:branch};
  }else if(kind==='push')preset={branch:item.name};
  else if(kind==='tag-delete'||kind==='tag-push'||item.kind==='branch'&&kind==='checkout')preset={target:item.name};
  await actions.open(kind,preset);
}
function context(value:{commit:Commit;event:MouseEvent|KeyboardEvent}){const repo=active.value;if(!repo)return;contextCommit.value=value.commit;contextBinding.value={repoId:repo.id,generation:workspace.repo.generation};contextOpen.value=true;}
async function contextAction(kind:ActionKind){const commit=contextCommit.value,binding=contextBinding.value;if(!commit||!binding||binding.repoId!==active.value?.id||binding.generation!==workspace.repo.generation)return;contextOpen.value=false;
  const target=kind.startsWith('stash-')?stashForCommit.value?.selector:commit.oid;
  if(target)await actions.open(kind,{target});
}
function cancelCurrent(){if(actions.state.busy)void actions.cancel();else void workspace.cancel(workspace.directory.loading?'directory':workspace.repo.loading||!workspace.history.loading?'open':'history');}
onMounted(()=>{
  document.addEventListener('keydown',keydown);media=matchMedia('(prefers-color-scheme: dark)');media.addEventListener('change',mediaChanged);
  void workspace.init().then(()=>{const scope=workspace.directory.scope;sidebarWidth.value=scope?.width??340;sidebarOpen.value=scope?!scope.collapsed:true;void nextTick(placeLocal);});
});
function mediaChanged(event:MediaQueryListEvent){systemDark.value=event.matches;}
onBeforeUnmount(()=>{
  document.removeEventListener('keydown',keydown);media?.removeEventListener('change',mediaChanged);requests.cancelAll();
  if(localNode.value&&localHost.value&&localNode.value.parentElement!==localHost.value)localHost.value.appendChild(localNode.value);
  actions.dispose();void workspace.dispose();history.dispose();
});
</script>

<template>
<div class="workbench app-shell" :data-repo-path="active?.path ?? ''" :data-repo-head="active?.head ?? ''" :data-task-state="taskState" :data-task-sequence="taskSequence" :data-config-directory="workspace.diagnostics.value?.configDirectory ?? ''" :data-repo-id="active?.id ?? ''" :data-open-generation="workspace.repo.generation" :data-host-mode="workspace.diagnostics.value?.hostMode ?? 'desktop'" :data-action-busy="writeBusy" :data-history-sequence="workspace.history.commits.length">
  <header class="native-titlebar" :aria-label="text('应用标题栏','Application title bar')"><Button class="wb-icon" :aria-label="sidebarOpen?text('收起仓库导航','Collapse repository navigation'):text('展开仓库导航','Expand repository navigation')" @click="toggleSidebar"><PanelLeftClose v-if="sidebarOpen" :size="15"/><PanelLeftOpen v-else :size="15"/></Button><GitFork class="brand" :size="21"/><strong>QGitGraph</strong><span class="muted">/</span><Button class="breadcrumb wb-icon" style="width:auto;max-width:35vw" :title="workspace.directory.scope?.root ?? active?.path ?? ''" @click="showOpenDialog"><FolderOpen :size="14"/><span>{{ workspace.directory.scope?.root.split(/[\\/]/).filter(Boolean).at(-1) ?? text('打开工作空间','Open workspace') }}</span><ChevronRight v-if="active" :size="12"/><span v-if="active">{{ active.name }}</span></Button><div class="native-drag" @mousedown.left="windowAction('drag')" @dblclick="windowAction('toggle-maximize')"></div><Button class="wb-icon" :aria-label="text('打开命令面板','Open command palette')" @click="commandsOpen=true"><Search :size="14"/></Button><Button class="wb-icon" :aria-label="text('切换主题','Toggle theme')" @click="themeToggle"><Sun v-if="theme==='dark'" :size="14"/><Moon v-else :size="14"/></Button><Button class="wb-icon" :aria-label="text('打开全局设置','Open global settings')" @click="settingsScope='global';settingsOpen=true"><Settings2 :size="15"/></Button><div class="native-window-buttons"><Button :aria-label="text('最小化窗口','Minimize window')" @click="windowAction('minimize')"><Minus :size="14"/></Button><Button :aria-label="text('最大化或还原窗口','Maximize or restore window')" @click="windowAction('toggle-maximize')"><Maximize2 :size="13"/></Button><Button class="close" :aria-label="text('关闭窗口','Close window')" @click="windowAction('close')"><X :size="16"/></Button></div></header>
  <div class="shell-split">
    <aside v-if="sidebarOpen" class="sidebar-panel" :style="{width:`${sidebarWidth}px`}">
      <RepositorySidebar :discovery="workspace.directory.discovery" :omitted-count="workspace.repositoryTree.value?.omittedCount ?? 0" :cancelled="workspace.directory.cancelled" :scan-error="workspace.directory.error ? errorMessage(workspace.directory.error) : ''" :repositories="navigation" :scope-root="workspace.directory.scope?.root ?? null" :current-path="active?.path ?? null" :refs="[...workspace.refs.value]" :stashes="[...workspace.stashes.value]" :submodules="[...workspace.submodules.value]" :generation="workspace.repo.generation" :busy="navigationBusy" :loading="workspace.directory.loading" :inline-local="localInline" @select="selectRepository" @visible="visibleRepositories" @action="routeAction" @tag="tagSelected" @stash="stashSelected" @submodule="submoduleSelected" @open="showOpenDialog" @trust="trustOpen=true" @refresh="directoryRefresh"><template #local><div ref="sidebarLocalHost" class="local-inline"></div></template></RepositorySidebar>
    </aside>
    <SizeHandle v-if="sidebarOpen" class="sidebar-separator" :model-value="sidebarWidth" :min="300" :max="640" :owner="workspace.directory.scope?.root ?? ''" :label="text('调整仓库导航宽度','Resize repository navigation')" @update:model-value="resizeSidebar"/>
    <section class="main-workspace">
      <header v-if="active" class="repository-commandbar"><Button v-if="parent" class="wb-icon" :aria-label="text('返回父仓库','Return to parent repository')" :title="text('返回父仓库','Return to parent repository')" @click="openPath(parent.path).then(ok=>{if(ok)parent=null})"><ArrowLeft :size="15"/></Button><FolderGit2 :size="19" class="muted"/><h1>{{ active.name }}</h1><Button class="wb-button branch" :disabled="navigationBusy" @click="openBranchPicker"><GitBranch :size="13"/>{{ active.branch ?? (active.head ? `HEAD · ${active.head.slice(0,8)}` : text('未创建提交','Unborn HEAD')) }}</Button><Button :class="['trust-chip',{trusted:active.trusted}]" @click="trustOpen=true"><ShieldCheck v-if="active.trusted" :size="12"/><ShieldX v-else :size="12"/>{{ active.trusted?text('可信','Trusted'):text('只读模式','Read-only') }}</Button><div class="grow"></div><Button class="wb-icon" :disabled="navigationBusy" :aria-label="text('刷新当前仓库','Refresh current repository')" @click="workspace.refresh"><RefreshCw :size="14"/></Button><span v-if="status.tracking.upstream" class="mono muted" :title="status.tracking.upstream">↑{{ status.tracking.ahead ?? '—' }} ↓{{ status.tracking.behind ?? '—' }}</span><RepositoryMenu :repo-path="active.path" :repo-name="active.name" :generation="workspace.repo.generation" :busy="navigationBusy" :staged="counts?.staged ?? null" :unstaged="counts?.unstaged ?? null" :stash-count="workspace.stashes.value.length" :trusted="active.trusted" @action="routeAction"/></header>
      <Notice v-if="visibleError" class="notice-strip error" role="alert"><ShieldX :size="15"/><p>{{ visibleError }}</p><Button class="wb-button" @click="trustOpen=true">{{ text('信任与规则','Trust and rules') }}</Button><Button class="wb-icon" :aria-label="text('关闭错误消息','Dismiss error')" @click="rootError='';workspace.dismissError()"><X :size="13"/></Button></Notice>
      <Notice v-if="resultText" class="notice-strip" role="status"><Check :size="15"/><p>{{ resultText }}</p><Button class="wb-icon" :aria-label="text('关闭结果消息','Dismiss result')" @click="resultText=''"><X :size="13"/></Button></Notice>
      <Notice loading v-if="workspace.busy.value||writeBusy" class="notice-strip" role="status"><Activity :size="14"/><p>{{ writeBusy?text('正在执行，请等待真实结果；取消不代表回滚。','Running; waiting for the actual result. Cancellation is not rollback.'):text('正在读取仓库…','Reading repository…') }}</p><Button class="wb-button" @click="cancelCurrent">{{ text('取消当前任务','Cancel current task') }}</Button></Notice>
      <template v-if="active"><nav class="workbench-tabs" :aria-label="text('工作区文档','Workspace documents')">
        <TabList :aria-label="text('工作区文档','Workspace documents')">
          <TabButton controls="workbench-panel" :selected="mainTab==='history'" @click="historyIntent();mainTab='history';history.activateGraph()"><GitCommitHorizontal :size="14"/>{{ text('提交历史','Commit history') }}</TabButton>
          <TabButton controls="workbench-panel" :selected="mainTab==='working'" @click="historyIntent();localOpen=true;mainTab='working'">{{ text('本地修改','Local changes') }} <Badge>{{ counts?.changed ?? '—' }}</Badge></TabButton>
          <div v-for="document in history.state.documents" :key="document.id" class="document-tab">
            <TabButton controls="workbench-panel" :selected="mainTab==='document'&&history.state.activeDocument===document.id" @click="mainTab='document';history.activateDocument(document.id)" @dblclick="history.pinDocument(document.id,!document.pinned)"><span>{{ document.pinned?'● ':'' }}{{ document.file.path.split('/').at(-1) }} · {{ document.selection.kind==='commit'?document.selection.oid.slice(0,7):text('比较','Compare') }}</span></TabButton>
            <Button :aria-label="text('关闭文件标签','Close document tab')" @click="closeTab(document.id, $event)"><X :size="12"/></Button>
          </div>
        </TabList>
        <div class="grow"></div><Button :aria-label="text('显示或隐藏本地修改','Toggle local changes')" @click="toggleLocal">{{ localOpen?'−':'+' }}</Button><Button :aria-label="text('显示或隐藏提交详情','Toggle commit details')" @click="historyIntent();detailOpen=!detailOpen"><Settings2 :size="13"/></Button></nav>
      <main id="workbench-panel" class="workbench-content" role="tabpanel" :aria-label="text('工作区文档','Workspace documents')">
        <div ref="localHost" v-show="localOpen&&!localInline" class="local-column" :style="{width:`${localWidth}px`,flexBasis:`${localWidth}px`}"><div ref="localNode" class="local-files" :style="showWorkingDiff?{flex:`0 0 ${localListHeight}px`}:undefined"><LocalChangesPanel :controller="local" @open-diff="workingDiff" @context="workingFileContext" @trust="trustOpen=true"/></div><template v-if="showWorkingDiff&&!localInline"><SizeHandle :model-value="localListHeight" :min="400" :max="580" axis="y" :owner="workspace.repo.generation" :label="text('调整本地文件列表高度','Resize local file list')" @update:model-value="resizeLocalFiles"/><div class="local-preview"><DiffPanel :controller="history.diff" @close="closeDiff"/></div></template></div>
        <SizeHandle v-if="localOpen&&!localInline" :model-value="localWidth" :min="280" :max="640" :owner="workspace.repo.generation" :label="text('调整本地修改宽度','Resize local changes')" @update:model-value="resizeLocal"/>
        <div v-if="showDocument || localInline&&showWorkingDiff" class="diff-workspace"><DiffPanel :controller="history.diff" @close="closeDiff"/></div>
        <div v-show="!(showDocument || localInline&&showWorkingDiff)" class="history-workspace"><div :class="['history-split',settings.detailPosition]">
          <div class="history-list-host"><HistoryPanel ref="historyPanel" :host="host" :repo-id="mainTab==='history'&&!workspace.repo.loading?active.id:undefined" :inline-details="showDetails&&settings.detailPosition==='inline'" :inline-height="detailHeight" :inline-side="inlineSide" :commits="workspace.visibleCommits.value" :graph="workspace.graphRows.value" :all-commits="workspace.history.commits" :head="active.head" :working="workspace.working.value" @open-working="historyIntent();localOpen=true;mainTab='working'" @preferences="workspace.savePreferences($event,'repository')" @containment="showMetadata('containment',$event)" :settings="settings" :selected="workspace.history.selected" :loading="workspace.history.loading" :has-more="workspace.history.hasMore" :error="workspace.history.error?errorMessage(workspace.history.error):null" :query="workspace.history.query" :generation="history.state.generation" :comparison-base="comparisonBase" @select="selectCommit" @navigate="navigateBranch" @scrolled="historyIntent" @load-more="workspace.loadMore" @query="historyQuery" @context="context" @ref-context="referenceContext" @open-url="openUrl" @comparison-base="comparisonBase=$event" @compare="value=>compareCommits(value.base,value.target)" @retry="workspace.refresh"><template #toolbar><Button class="wb-button" @click="queryOpen=true">{{ text('范围与查询…','Scope and query…') }}</Button><Button class="wb-icon" :title="text('定位 HEAD','Go to HEAD')+' ('+settings.shortcuts.head+')'" @click="workspace.revealHead">HEAD</Button></template><template #inspector><CommitInspector :controller="history" :settings="settings" horizontal @close="detailOpen=false" @follow="followCommit" @adjacent="adjacentCommit" :ratio="workspace.state.value.layout.detailRatio ?? .55" @ratio="resizeRatio" @context="fileContext" @open-url="openUrl"/><SizeHandle :model-value="detailHeight" :min="190" :max="620" axis="y" :owner="workspace.repo.generation" :label="text('调整提交详情高度','Resize commit details height')" @update:model-value="resizeDetails"/></template></HistoryPanel></div>
          <template v-if="showDetails&&settings.detailPosition!=='inline'"><SizeHandle v-if="settings.detailPosition==='right'" :model-value="detailWidth" :min="270" :max="700" reverse :owner="workspace.repo.generation" :label="text('调整提交详情宽度','Resize commit details')" @update:model-value="detailWidth=$event"/><SizeHandle v-else :model-value="detailHeight" :min="190" :max="620" axis="y" reverse :owner="workspace.repo.generation" :label="text('调整提交详情高度','Resize commit details height')" @update:model-value="resizeDetails"/><aside class="detail-host" :style="settings.detailPosition==='right'?{width:`${detailWidth}px`,flex:`0 0 ${detailWidth}px`}:{height:`${detailHeight}px`,flex:`0 0 ${detailHeight}px`}"><CommitInspector :controller="history" :settings="settings" :horizontal="settings.detailPosition!=='right'" @close="detailOpen=false" @follow="followCommit" @adjacent="adjacentCommit" :ratio="workspace.state.value.layout.detailRatio ?? .55" @ratio="resizeRatio" @context="fileContext" @open-url="openUrl"/></aside></template>
        </div></div>
      </main></template>
      <main v-else class="empty-workspace"><FolderGit2 :size="40"/><h1>QGitGraph</h1><p>{{ text('打开单个仓库或包含多个 Git 仓库的目录。所有操作经本机原生宿主执行；未授权时不会执行仓库写入。','Open a repository or a directory containing Git repositories. All operations use the native host. Repository writes require explicit trust.') }}</p><Button class="wb-button primary" @click="showOpenDialog"><FolderOpen :size="15"/>{{ text('打开仓库／目录…','Open repository / directory…') }}</Button><div v-if="workspace.recent.value.length" class="command-list"><Button v-for="item in workspace.recent.value" :key="item.path" @click="openPath(item.path)">{{ item.name }}</Button></div></main>
    </section>
  </div>
  <footer class="statusbar" :aria-label="text('仓库状态','Repository status')"><span>{{ active?active.branch??'HEAD':text('未打开仓库','No repository') }}</span><Button v-if="active" @click="toggleLocal">{{ counts?`${counts.changed} ${text('项修改','changes')} · ${counts.staged} ${text('暂存','staged')} · ${counts.unstaged} ${text('未暂存','unstaged')} · ${counts.untracked} ${text('未跟踪','untracked')}`:text('工作区状态未知','Working state unknown') }}</Button><span v-if="status.tracking.upstream">{{ status.tracking.upstream }} · ↑{{ status.tracking.ahead??'—' }} ↓{{ status.tracking.behind??'—' }}</span><span>{{ workspace.history.commits.length }} {{ text('条已加载提交','loaded commits') }}</span><Badge v-if="workspace.repo.stale">{{ text('状态已陈旧','State is stale') }}</Badge><span class="grow"></span><Button v-if="active" @click="trustOpen=true">{{ active.trusted?text('可信','Trusted'):text('只读模式','Read-only') }}</Button></footer>
  <RepositoryOpenDialog v-model:open="openDialog" :depth="settings.discoveryDepth" :loading="workspace.directory.loading||workspace.repo.loading" :error="workspace.directory.error?errorMessage(workspace.directory.error):visibleError" @request="openRequest" @pick="pick" @cancel="workspace.cancel(workspace.directory.loading?'directory':'open')"/>
  <TrustDialog v-model:open="trustOpen" :host="host" :repo="active" :scope-root="workspace.directory.scope?.root??null" :generation="workspace.repo.generation" @changed="trustChanged" @error="showError"/>
  <SettingsDialog v-model:open="settingsOpen" :settings="settings" :global-settings="workspace.state.value.settings" :repo-patch="active?workspace.state.value.repoSettings[active.id]:undefined" :scope="settingsScope" :repo="active" :host="host" :save-error="settingsError" @save="savePreferences" @reset="resetPreferences" @scope="settingsScope=$event"/>
  <HistoryQueryDialog v-model:open="queryOpen" :refs="workspace.refs.value" :settings="settings" :query="workspace.history.query" @apply="historyQuery"/>
  <BranchPicker v-model:open="branchOpen" :repo="branchTarget" :refs="branchRefs" :generation="workspace.repo.generation" :busy="navigationBusy" @checkout="checkout"/>
  <ActionDialog :controller="actions"/>
  <MetadataDialog v-model:open="metadata.open" :host="host" :repo="active" :generation="workspace.repo.generation" :kind="metadata.kind" :target="metadata.target" :settings="settings" :remotes="[...workspace.remotes.value]" :reviews="active?workspace.state.value.reviews.filter(review=>review.repoId===active?.id):[]" @action="(kind,initial)=>actions.open(kind,initial)" @select="oid=>{detailOpen=true;history.select(oid)}" @resume-review="resumeReview" @error="showError"/>
  <Dialog :open="!!neighbours" @update:open="open=>{if(!open)neighbours=null}"><DialogContent v-if="neighbours" class="native-dialog">
    <DialogTitle>{{ neighbours.direction==='parent'?text('选择父提交','Choose parent'):text('选择子提交','Choose child branch') }}</DialogTitle>
    <DialogDescription>{{ text('选择要跳转的提交','Go to commit') }}</DialogDescription>
    <CommandList><Button v-for="item in neighbours.options" :key="item.oid" @click="goToNeighbour(item.oid)">{{ item.oid.slice(0,10) }} · {{ item.subject }}</Button></CommandList>
    <DialogClose class="wb-button">{{ text('取消','Cancel') }}</DialogClose>
  </DialogContent></Dialog>
  <Dialog v-model:open="commandsOpen"><DialogContent class="native-dialog"><DialogTitle>{{ text('命令与工具','Commands and tools') }}</DialogTitle><DialogDescription>{{ text('所有操作绑定当前仓库，危险操作仍单独确认。','All operations target the current repository. Destructive actions require separate confirmation.') }}</DialogDescription><Input v-model="commandSearch" :aria-label="text('查找操作','Find an operation')" :placeholder="text('查找操作…','Find an operation…')"/><CommandList><Button @click="commandsOpen=false;showOpenDialog()">{{ text('打开仓库／目录…','Open repository / directory…') }}</Button><Button @click="commandsOpen=false;showMetadata('remotes')">{{ text('管理远程…','Manage remotes…') }}</Button><Button @click="commandsOpen=false;showMetadata('archive')">{{ text('导出归档…','Export archive…') }}</Button><Button @click="commandsOpen=false;showMetadata('pull-request')">{{ text('创建合并请求链接…','Create pull request link…') }}</Button><Button @click="commandsOpen=false;showMetadata('reviews')">{{ text('恢复评审会话…','Resume review session…') }}</Button><Button @click="commandsOpen=false;showMetadata('diagnostics')">{{ text('诊断…','Diagnostics…') }}</Button><Button @click="commandsOpen=false;workspace.closeRepository()">{{ text('关闭当前仓库','Close current repository') }}</Button><Button @click="commandsOpen=false;workspace.closeDirectory()">{{ text('关闭目录','Close directory') }}</Button><Button v-for="item in commandItems" :key="item.kind" :disabled="item.disabled" @click="commandsOpen=false;actions.open(item.kind)">{{ resolveText(item.label) }}</Button></CommandList><DialogClose class="wb-button">{{ text('关闭','Close') }}</DialogClose></DialogContent></Dialog>
  <Dialog v-model:open="refMenuOpen"><DialogContent class="native-dialog"><DialogTitle>{{ refMenu?.name }}</DialogTitle><DialogDescription>{{ refMenu?.fullName }} · {{ refMenu?.oid }}</DialogDescription><CommandList><Button @click="referenceAction('history')">{{ text('仅显示此引用历史','Show history for this reference') }}</Button><Button @click="referenceAction('copy')">{{ text('复制完整引用','Copy full reference') }}</Button><Button v-if="refMenu?.kind==='tag'||refMenu?.kind==='stash'" @click="referenceAction('metadata')">{{ text('元数据与签名…','Metadata and signature…') }}</Button>
    <Button v-if="refMenu?.kind==='tag'||refMenu?.kind==='branch'" @click="referenceAction('archive')">{{ text('导出归档…','Export archive…') }}</Button>
    <Button v-if="refMenu?.kind==='branch'&&workspace.remotes.value.length" @click="referenceAction('pull-request')">{{ text('创建合并请求…','Create pull request…') }}</Button>
    <Button v-for="kind in referenceCommands" :key="kind" :data-graph-action="kind" :disabled="actions.bind(kind).disabled" @click="referenceAction(kind)">{{ resolveText(ACTION_LABELS[kind]) }}</Button>
  </CommandList><DialogClose class="wb-button">{{ text('关闭','Close') }}</DialogClose></DialogContent></Dialog>
  <Dialog v-model:open="fileMenuOpen"><DialogContent class="native-dialog"><DialogTitle>{{ text('文件操作','File actions') }}</DialogTitle><DialogDescription>{{ fileMenu?.file.path }}</DialogDescription><CommandList><Button @click="fileTool('copy')">{{ text('复制文件路径','Copy file path') }}</Button><Button @click="fileTool('editor')">{{ text('在编辑器中打开工作文件','Open working file in editor') }}</Button><Button @click="fileTool('old')">{{ text('在外部打开旧快照','Open old snapshot externally') }}</Button><Button @click="fileTool('new')">{{ text('在外部打开新快照','Open new snapshot externally') }}</Button><Button @click="fileTool('external')">{{ text('外部差异工具','External diff tool') }}</Button><Button v-if="!fileMenu?.working" :disabled="!history.state.review.active" @click="fileTool('review')">{{ text('切换已读状态','Toggle reviewed status') }}</Button></CommandList><DialogClose class="wb-button">{{ text('关闭','Close') }}</DialogClose></DialogContent></Dialog>
  <Dialog v-model:open="contextOpen"><DialogContent class="native-dialog"><DialogTitle>{{ text('提交操作','Commit actions') }} · {{ contextCommit?.oid.slice(0,10) }}</DialogTitle><DialogDescription>{{ contextCommit?.subject }}</DialogDescription><CommandList><Button @click="comparisonBase=contextCommit?.oid??null;contextOpen=false">{{ text('设为比较基准','Set comparison base') }}</Button><Button :disabled="!comparisonBase||comparisonBase===contextCommit?.oid" @click="contextOpen=false;contextCommit&&comparisonBase&&compareCommits(comparisonBase,contextCommit.oid)">{{ text('与基准比较','Compare with base') }}</Button><Button :disabled="!active?.head||active?.head===contextCommit?.oid" @click="contextOpen=false;contextCommit&&active?.head&&compareCommits(active.head,contextCommit.oid)">{{ text('与 HEAD 比较','Compare with HEAD') }}</Button><Button @click="contextOpen=false;showMetadata('containment',contextCommit?.oid)">{{ text('包含关系…','Containment…') }}</Button><Button @click="contextCommit&&host.copy(contextCommit.oid);contextOpen=false">{{ text('复制完整 OID','Copy full OID') }}</Button>
    <Button @click="contextOpen=false;contextCommit&&selectCommit(contextCommit,true)">{{ text('查看提交详情','View commit details') }}</Button>
    <Button @click="contextOpen=false;contextCommit&&host.copy(contextCommit.subject).catch(showError)">{{ text('复制提交标题','Copy commit subject') }}</Button>
    <Button @click="contextOpen=false;showMetadata('archive',contextCommit?.oid)">{{ text('导出归档…','Export archive…') }}</Button>
    <Button v-if="stashForCommit" @click="contextOpen=false;showMetadata('stash',stashForCommit.selector)">{{ text('储藏详情','Stash details') }}</Button>
    <Button v-for="kind in commitCommands" :key="kind" :data-graph-action="kind" :disabled="actions.bind(kind).disabled" @click="contextAction(kind)">{{ resolveText(ACTION_LABELS[kind]) }}</Button>
  </CommandList><DialogClose class="wb-button">{{ text('关闭','Close') }}</DialogClose></DialogContent></Dialog>
</div>
</template>
