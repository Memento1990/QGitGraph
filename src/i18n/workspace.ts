import { defineMessages } from '../lib/i18n';

const en = {
  global: 'Application actions', repository: 'Current repository actions',
  openDirectory: 'Open directory', noRepository: 'No repository selected',
  local: 'Local changes', history: 'Commit graph',
  refresh: 'Refresh current repository', more: 'More repository actions',
  branch: 'Switch branch', detached: 'Detached HEAD', unborn: 'Unborn branch',
  branches: 'Local and remote branches', searchBranches: 'Filter branches',
  localBranches: 'Local branches', remoteBranches: 'Remote branches',
  noBranches: 'No matching branches', currentBranch: 'Current branch',
  trackingHint: 'Remote branch selection creates a local tracking branch.',
  close: 'Close', localPlacement: 'Local changes placement',
  middle: 'Separate middle pane', inline: 'Below repository row',
  resizeLocal: 'Resize local changes pane',
  loading: 'Reading repository state…', graphOptions: 'History display and search options',
  remoteBranchesVisible: 'Remote branches',
};
const zh: Record<keyof typeof en, string> = {
  global: '应用全局操作', repository: '当前仓库操作',
  openDirectory: '打开目录', noRepository: '未选择仓库',
  local: '本地修改', history: '提交图',
  refresh: '刷新当前仓库', more: '当前仓库的更多操作',
  branch: '切换分支', detached: '分离 HEAD', unborn: '尚无提交的分支',
  branches: '本地与远程分支', searchBranches: '筛选分支',
  localBranches: '本地分支', remoteBranches: '远程分支',
  noBranches: '没有匹配的分支', currentBranch: '当前分支',
  trackingHint: '选择远程分支后，建立本地跟踪分支。',
  close: '关闭', localPlacement: '本地修改显示方式',
  middle: '独立中栏', inline: '左侧仓库行内展开',
  resizeLocal: '调整本地修改面板宽度',
  loading: '正在读取仓库状态…', graphOptions: '历史显示与搜索选项',
  remoteBranchesVisible: '远程分支',
};
export const { m } = defineMessages('workspace', en, zh);
