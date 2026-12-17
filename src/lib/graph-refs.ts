import type { AppSettings, GitRef } from '../shared/protocol';

export function visibleRefs(refs: readonly GitRef[], settings: AppSettings): GitRef[] {
  return refs.filter(ref => !(ref.kind === 'remote' && (!settings.showRemotes || (!settings.showRemoteHeads && /\/HEAD$/.test(ref.name)))) && !(ref.kind === 'tag' && !settings.showTags) && !(ref.kind === 'stash' && !settings.showStashes));
}
export function combinedRefs(refs: readonly GitRef[], combine: boolean): GitRef[][] {
  const groups: GitRef[][] = []; const used = new Set<string>();
  for (const ref of refs) {
    if (used.has(ref.fullName)) continue;
    const group = [ref]; used.add(ref.fullName);
    if (combine && ref.kind === 'branch' && ref.upstream) {
      const remote = refs.find(item => item.kind === 'remote' && item.oid === ref.oid && (item.name === ref.upstream || item.fullName === ref.upstream));
      if (remote && !used.has(remote.fullName)) { group.push(remote); used.add(remote.fullName); }
    }
    groups.push(group);
  }
  return groups;
}
