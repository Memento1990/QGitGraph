import assert from 'node:assert/strict';

export const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export function advance(active, receipt) {
  assert(Array.isArray(active) && (active.length === 0 || active.length === 2 && active[0] !== active[1]) && active.every(isDigest));
  if (receipt.mode !== 'release' || receipt.scope !== 'final' || receipt.status !== 'passed' || receipt.checked !== true || receipt.visual !== 'passed') return active;
  const { beforeSource, source } = receipt;
  assert(isDigest(beforeSource) && isDigest(source) && beforeSource !== source, '基线身份不完整或未变化');
  if (active.at(-1) === source && active[0] === beforeSource) return active;
  assert(!active.length || (active.at(-1) === beforeSource && !active.includes(source)), '基线链不连续或倒退');
  return [beforeSource, source];
}

export function classify(item, active) {
  if (!item.owned || item.tracked || item.pinned || item.shared) return '保护或引用未解除';
  if (!item.complete) return '尚未验收或尚未回收';
  if (item.reparse || item.links !== 1 || !item.free || !item.matched) return '文件身份、占用或摘要异常';
  if (item.kind === 'cache') return '候选';
  if (active.length !== 2 || !item.sources?.length || !item.sources.every(isDigest)) return '无有效基线';
  if (item.kind === 'input') return item.sources.some(id => active.includes(id)) ? '当前或上一基线' : '候选';
  if (item.kind === 'comparison' && item.sources.length === 2) return item.sources.every(id => active.includes(id)) ? '当前或上一基线' : '候选';
  return '非可再生中间产物';
}

export function validateApproval(approved, current) {
  assert(isDigest(approved.hash) && approved.hash === current.hash && current.paths.length, '清单已变化或为空，需重新预览确认');
  assert.deepEqual(approved.paths, current.paths, '路径已变化，需重新确认');
}

// 每次对比都封存独立的 A/B 输入。新轮两侧已验收、复核通过才淘汰早轮的重复副本。
export function retentionInputs(runs) {
  return runs.flatMap(({ receipt, inputs }, i) => {
    const { id, source, beforeSource } = receipt;
    return ['before.tar','project.tar'].map(name => {
      const items = inputs.filter(entry => entry.folder === 'QGInput' && entry.name === name);
      assert(items.length === 1 && isDigest(items[0].sha256), '基线输入缺失或重复：' + name);
      const latest = i === runs.length - 1;
      return { id: receipt.inputId ?? id, name, sha256: items[0].sha256, kind: latest ? 'input' : 'comparison',
        sources: latest ? [name === 'before.tar' ? beforeSource : source] : [beforeSource, source] };
    });
  });
}
