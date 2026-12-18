import { afterEach, describe, expect, it, vi } from 'vitest';
import { contentRows, detailBytes, diffBytes, fileTree, FileTreeCache, fileWindow, parsePatch, PatchModelCache, textLines } from '../src/lib/diff';
import { formatDate, LruCache, matchesCommit } from '../src/lib/format';
import { getLocale } from '../src/lib/i18n';
import type { ChangedFile, Commit, CommitDetail, DiffResult } from '../src/shared/protocol';
import { diffDocument, DiffRowLayout, minimalDiffScrollTop, projectDiff, type DiffContextContent } from '../src/lib/diff';

afterEach(() => vi.restoreAllMocks());
const oid = (character: string) => character.repeat(40);
const file = (path: string, extra: Partial<ChangedFile> = {}): ChangedFile => ({ path, oldPath: null, status: 'M', additions: 1, deletions: 1, staged: false, unstaged: false, ...extra });
const commit = (id = oid('a')): Commit => ({ oid: id, parents: [], subject: `Subject ${id}`, author: 'Author', email: 'a@example.test', authoredAt: 1, committedAt: 2, refs: [] });
const detail = (id = oid('a'), files = [file('one.ts'), file('two.ts')]): CommitDetail => ({ commit: commit(id), files, base: null, body: '', committer: 'Author', committerEmail: 'a@example.test', signature: { status: 'N', signer: '', key: '' } });
const patch = (name = 'changed'): DiffResult => ({ patch: `@@ -1 +1 @@\n-old\n+${name}\n`, binary: false, truncated: false, oldContent: null, newContent: null });
const multiple = '@@ -1,9 +1,10 @@\n lead\n-old-one\n+new-one\n middle\n-old-two\n+new-two\n+extra\n after\n-old-three\n+new-three\n tail\n';
const result = (patch = multiple, extra: Partial<DiffResult> = {}): DiffResult => ({ patch, binary: false, truncated: false, oldContent: null, newContent: null, ...extra });
const loaded = (content: string | null, extra: Partial<DiffContextContent> = {}): DiffContextContent => ({ content, binary: false, truncated: false, ...extra });

describe('bounded diff models and tree preparation', () => {
  it('stops parsing at the budget, accurately distinguishes an exact boundary, and bounds header-only input', () => {
    expect(parsePatch('@@ -0,0 +1,2 @@\n+a\n+b\n', 3).limited).toBeUndefined();
    const limited = parsePatch('@@ -0,0 +1,3 @@\r\n+a\r\n+b\r\n+c\r\n', 3);
    expect(limited.limited).toBe(true); expect(limited.hunks[0].lines.map(line => line.text)).toEqual(['a', 'b']);
    expect(parsePatch('header\n'.repeat(1_000_000), 4)).toEqual({ headers: ['header', 'header', 'header', 'header'], hunks: [], limited: true });
    expect(textLines('a\r\nb\r\n', 2)).toEqual({ lines: ['a', 'b'], limited: false });
    expect(contentRows('a\nb\nc\n', 'old', 2)).toMatchObject({ limited: true, lines: [{ old: 1, next: null }, { old: 2, next: null }] });
    expect(contentRows('a\nb\n', 'new', 2).limited).toBe(false);
  });
  it('reuses parsed hunks and each row variant by result identity, with byte and entry eviction', () => {
    const cache = new PatchModelCache(100, 2, 32_000), result = patch();
    const unified = cache.prepare(result, false), split = cache.prepare(result, true);
    expect(cache.prepare(result, false)).toBe(unified); expect(cache.prepare(result, true)).toBe(split); expect(cache.parsePasses).toBe(1); expect(cache.rowPasses).toBe(2);
    cache.prepare(patch('two'), false); cache.prepare(patch('three'), false);
    expect(cache.size).toBe(2); cache.prepare(result, false); expect(cache.parsePasses).toBe(4); expect(cache.bytes).toBeLessThanOrEqual(32_000);
    const tiny = new PatchModelCache(100, 20, 100); tiny.prepare(result, false); expect(tiny.size).toBe(0); expect(tiny.bytes).toBe(0);
  });
  it('indexes broad directories without child-array searching, preserves numeric/Unicode sorting and memoizes each compact variant', () => {
    const find = vi.spyOn(Array.prototype, 'find');
    const files = Array.from({ length: 5000 }, (_, index) => ({ path: `目录/folder${index}/file.ts` })); files.push({ path: 'root10.ts' }, { path: 'root2.ts' });
    const cache = new FileTreeCache<{ path: string }>(), compact = cache.get(files, true);
    expect(find).not.toHaveBeenCalled(); expect(compact.map(node => node.name)).toEqual(['目录', 'root2.ts', 'root10.ts']);
    expect(cache.get(files, true)).toBe(compact); expect(cache.buildPasses).toBe(1);
    const expanded = cache.get(files, false); expect(expanded).not.toBe(compact); expect(cache.get(files, false)).toBe(expanded); expect(cache.buildPasses).toBe(2);
    expect(fileTree([{ path: 'a/b/c.ts' }])[0]).toMatchObject({ name: 'a/b', path: 'a/b' });
    expect(fileWindow(50_000, 24 * 20_000, 240)).toEqual({ first: 19992, last: 20018 });
  });
  it('measures large DTOs without JSON serialization and leaves generic cache mutation semantics intact', () => {
    const result = patch(); result.patch += 'x'.repeat(100_000);
    const stringify = vi.spyOn(JSON, 'stringify').mockImplementation(() => { throw new Error('must not serialize'); });
    expect(diffBytes(result)).toBeGreaterThan(200_000); expect(detailBytes(detail())).toBeGreaterThan(0);
    const measure = vi.fn(diffBytes), cache = new LruCache<DiffResult>(20, 32 * 1024 * 1024, measure); cache.set('a', result); for (let index = 0; index < 20; index++) expect(cache.get('a')).toBe(result);
    expect(measure).toHaveBeenCalledOnce(); expect(stringify).not.toHaveBeenCalled();
    const generic = new LruCache<{ weight: number }>(2, 20, value => value.weight), mutable = { weight: 1 }; generic.set('x', mutable); mutable.weight = 100; generic.set('x', mutable); expect(generic.size).toBe(0);
  });
  it('returns unfiltered commits before reading fields and only materializes required search fields', () => {
    const unreadable = new Proxy(commit(), { get: () => { throw new Error('read'); } });
    expect(matchesCommit(unreadable, { text: ' ', mode: 'all' })).toBe(true);
    const item = commit(); Object.defineProperty(item, 'refs', { get: () => { throw new Error('refs read'); } }); Object.defineProperty(item, 'authoredAt', { get: () => { throw new Error('date read'); } });
    expect(matchesCommit(item, { text: 'SUBJECT', mode: 'message' })).toBe(true); expect(matchesCommit(item, { text: 'AUTHOR', mode: 'author' })).toBe(true);
    const value = Date.parse('2026-01-02T12:00:00Z') / 1000;
    expect(formatDate(value, 'local')).toBe(new Date(value * 1000).toLocaleString(getLocale(), { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }));
  });
});

describe('patch-first semantic change blocks and gaps', () => {
  it('counts three continuous changes inside one hunk, not one change per hunk', () => {
    const cache = new PatchModelCache(), unified = cache.prepare(result(), false), document = unified.document!;
    expect(unified.hunkCount).toBe(1); expect(document.changes).toHaveLength(3);
    expect(document.changes.map(change => [change.oldStart, change.oldCount, change.newStart, change.newCount])).toEqual([[2, 1, 2, 1], [4, 1, 4, 2], [6, 1, 7, 1]]);
    expect(document.sections.map(section => section.kind)).toEqual(['gap', 'change', 'gap', 'change', 'gap', 'change', 'gap']);
    expect(projectDiff(document, false).changes).toHaveLength(3);
  });
  it('preserves IDs across unified/split projection and different context/hunk boundaries', () => {
    const source = result(), cache = new PatchModelCache(), a = cache.prepare(source, false), b = cache.prepare(source, true);
    expect(a.document).toBe(b.document); expect(cache.parsePasses).toBe(1);
    const unified = projectDiff(a.document!, false), split = projectDiff(b.document!, true);
    expect(unified.changes?.map(change => change.id)).toEqual(split.changes?.map(change => change.id));
    expect(unified.changes?.map(change => change.last - change.first)).toEqual([3, 4, 3]);
    expect(split.changes?.map(change => change.last - change.first)).toEqual([2, 3, 2]);
    const noContext = diffDocument(parsePatch('@@ -2 +2 @@\n-old-one\n+new-one\n@@ -4 +4,2 @@\n-old-two\n+new-two\n+extra\n@@ -6 +7 @@\n-old-three\n+new-three\n'));
    expect(noContext.changes.map(change => change.id)).toEqual(a.document!.changes.map(change => change.id));
    expect(new Set(noContext.sections.map(section => section.id)).size).toBe(noContext.sections.length);
  });
  it('merges changes across artificial adjacent hunk boundaries but not omitted context', () => {
    const adjacent = diffDocument(parsePatch('@@ -1 +1 @@\n-a\n+b\n@@ -2 +2 @@\n-c\n+d\n'));
    expect(adjacent.changes).toHaveLength(1); expect(adjacent.changes[0].oldCount).toBe(2);
    const separated = diffDocument(parsePatch('@@ -1 +1 @@\n-a\n+b\n@@ -4 +4 @@\n-c\n+d\n'));
    expect(separated.changes).toHaveLength(2);
    expect(separated.sections.find(section => section.kind === 'gap' && section.oldStart === 2)).toMatchObject({ oldEnd: 4, newEnd: 4 });
  });
  it('uses independent cursors for root additions, empty ranges, deletions and no-newline markers', () => {
    const addition = diffDocument(parsePatch('@@ -0,0 +1,2 @@\n+a\n+b\n\\ No newline at end of file\n'));
    expect(addition.changes[0]).toMatchObject({ oldStart: 1, newStart: 1, oldCount: 0, newCount: 2 });
    const insertion = diffDocument(parsePatch('@@ -8,0 +9 @@\n+insert\n'));
    expect(insertion.changes[0]).toMatchObject({ oldStart: 9, newStart: 9 });
    const deletion = diffDocument(parsePatch('@@ -3 +2,0 @@\n-remove\n'));
    expect(deletion.changes[0]).toMatchObject({ oldStart: 3, newStart: 3, oldCount: 1, newCount: 0 });
    expect(projectDiff(addition, true).changes).toHaveLength(1);
  });
  it('does not materialize full context until explicitly expanded, then uses verified real content', () => {
    const document = diffDocument(parsePatch('@@ -3 +3 @@\n-old\n+new\n'));
    const old = loaded('one\ntwo\nold\nfour\nfive\n'), next = loaded('one\ntwo\nnew\nfour\nfive\n');
    const collapsed = projectDiff(document, false, { oldContent: old, newContent: next });
    expect(collapsed.lines.filter(line => line.kind === 'context')).toHaveLength(0);
    const expanded = projectDiff(document, false, { oldContent: old, newContent: next, showUnchanged: true });
    expect(expanded.lines.filter(line => line.kind === 'context').map(line => [line.left, line.old, line.next])).toEqual([['one', 1, 1], ['two', 2, 2], ['four', 4, 4], ['five', 5, 5]]);
    expect(expanded.lines.filter(line => line.kind === 'gap').map(line => line.gapCount)).toEqual([2, 2]);
    expect(expanded.lines.some(line => line.kind === 'gap-status')).toBe(false);
  });
  it.each([
    { name: 'missing', old: loaded(null), next: loaded('one\ntwo\nnew\nfour\n') },
    { name: 'binary', old: loaded('one\ntwo\nold\nfour\n', { binary: true }), next: loaded('one\ntwo\nnew\nfour\n') },
    { name: 'truncated', old: loaded('one\ntwo\nold\nfour\n', { truncated: true }), next: loaded('one\ntwo\nnew\nfour\n') },
    { name: 'inconsistent', old: loaded('one\ntwo\nold\nfour\n'), next: loaded('different\ntwo\nnew\nfour\n') },
  ])('never invents omitted lines for $name content', ({ old, next }) => {
    const document = diffDocument(parsePatch('@@ -3 +3 @@\n-old\n+new\n'));
    const rows = projectDiff(document, false, { oldContent: old, newContent: next, showUnchanged: true });
    expect(rows.lines.filter(line => line.old === 1 || line.next === 1)).toHaveLength(0);
    expect(rows.lines.some(line => line.kind === 'gap-status')).toBe(true);
  });
  it('retains only known patch context with a truthful limited marker for truncated output', () => {
    const document = diffDocument(parsePatch('@@ -2,3 +2,3 @@\n known\n-old\n+new\n tail\n')); document.limited = true;
    const rows = projectDiff(document, false, { showUnchanged: true, oldContent: loaded('unknown\nknown\nold\ntail\n'), newContent: loaded('unknown\nknown\nnew\ntail\n') });
    expect(rows.lines.filter(line => line.kind === 'context').map(line => line.left)).toEqual(['known', 'tail']);
    expect(rows.lines.some(line => line.left === 'unknown')).toBe(false); expect(rows.limited).toBe(true);
    expect(rows.lines.filter(line => line.kind === 'gap-status').every(line => line.gapStatus === 'limited')).toBe(true);
  });
});

describe('measured split row offset index', () => {
  it('maintains exact prefix boundaries after measurements without scanning preceding rows', () => {
    const layout = new DiffRowLayout([20, 60, 20, 100]);
    expect([0, 1, 2, 3, 4].map(index => layout.offsetAt(index))).toEqual([0, 20, 80, 100, 200]);
    expect([0, 19, 20, 79, 80, 199, 200].map(offset => layout.indexAt(offset))).toEqual([0, 0, 1, 1, 2, 3, 4]);
    expect(layout.measure(1, 120)).toBe(true); expect(layout.height).toBe(260); expect(layout.offsetAt(3)).toBe(160);
    expect(layout.measure(1, 120.1)).toBe(false); expect(layout.measure(8, 30)).toBe(false); expect(layout.measure(0, 0)).toBe(false);
    expect(new DiffRowLayout([]).indexAt(20)).toBe(0);
  });
  it('keeps exact viewport edges, ignores hidden geometry and moves only the obscured distance', () => {
    expect(minimalDiffScrollTop(80, 120, 80, 200)).toBe(80);
    expect(minimalDiffScrollTop(80, 0, 10, 20)).toBe(80);
    expect(minimalDiffScrollTop(80, 120, 75, 110)).toBe(75);
    expect(minimalDiffScrollTop(80, 120, 180, 207)).toBe(87);
  });
  it('reveals the start rather than the tail of an oversized change', () => {
    expect(minimalDiffScrollTop(0, 100, 300, 3000, 20)).toBe(280);
    expect(minimalDiffScrollTop(300, 100, 300, 3000, 20)).toBe(300);
  });
});
