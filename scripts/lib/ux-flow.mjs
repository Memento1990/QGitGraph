import assert from 'node:assert/strict';
import { samePath } from './run.mjs';
import { assertFourRoots, commitRow, localFile, SELECTORS, selectOption } from '../test-vue-desktop.mjs';

const ctrl = '\uE009', shift = '\uE008', esc = '\uE00C', tab = '\uE004';
const search = '#history-search', toggleTheme = '.native-titlebar button[aria-label="Toggle theme"]';
const root = kind => `.repository-tree .root-row[data-node-kind="${kind}"] .root-label`;
const repo = path => `.repository-row[data-repository-path=${JSON.stringify(path)}]`;
const graph = oid => `${commitRow(oid)} .hp-graph`;

async function context(wd, oid) {
  const at = await wd.script(`const r=document.querySelector(arguments[0]).getBoundingClientRect();
    return {x:Math.round(r.left+4),y:Math.round(r.top+r.height/2)};`, [graph(oid)]);
  try {
    await wd.call('POST', `${wd.prefix}/actions`, { actions: [{ type: 'pointer', id: 'ux-menu', parameters: { pointerType: 'mouse' }, actions: [
      { type: 'pointerMove', origin: 'viewport', duration: 0, ...at }, { type: 'pointerDown', button: 2 }, { type: 'pointerUp', button: 2 },
    ] }] });
  } finally { await wd.call('DELETE', `${wd.prefix}/actions`); }
  await wd.wait('requested commit context', 'return [...document.querySelectorAll("[role=dialog]")].some(e=>e.textContent.includes(arguments[0]));', [oid.slice(0, 10)]);
}

// Additional interactions between the full suite's real directory switch and settings stages.
// The application is changed only through WebDriver actions. No injected events or host IPC.
export async function exerciseWorkbench({ wd, fixture, capture, wait, observe, historyTab, selectCommit, openSettings, editSettings, saveSettings, nativeDrag, theme }) {
  const { review, parent1, parent2, repositories: { alpha, bravo } } = fixture;
  const selected = (v, oid) => v.history.rows.some(row => row.selected && row.oid === oid);
  const close = async () => { await wd.keys([esc]); await wait('dialog closed', v => !v.dialogs.length); };
  const visible = selector => wd.wait('visible control', 'return !!document.querySelector(arguments[0])?.getClientRects().length;', [selector]);
  const focused = selector => wd.wait('real keyboard focus', 'return document.activeElement?.matches(arguments[0]);', [selector]);
  const position = async value => {
    await openSettings(); await editSettings('appearance', { detailPosition: value }); await saveSettings();
    await visible(`.history-split.${value} .ci-panel`);
  };
  const activate = async (path, head) => {
    await wd.click(`${repo(path)} .repository-name`);
    const view = await wait('active directory selection', v => samePath(v.shell.path, path) && v.shell.head === head && v.shell.task === 'idle');
    assertFourRoots(view, path); assert(view.repositories.some(item => item.current === 'true' && samePath(item.path, path)));
  };
  await wd.click(root('directory-root')); await wait('folded directory', v => v.roots[0].expanded === 'false' && !v.repositories.length);
  await wd.click(root('directory-root')); await wait('unfolded directory', v => v.roots[0].expanded === 'true' && v.repositories.length >= 2);
  await activate(bravo, fixture.bravoHead); await activate(alpha, review); await capture(3);
  for (const item of (await observe()).roots.slice(1)) if (item.expanded !== 'true') await wd.click(root(item.kind));
  const expanded = await wait('all four current roots expanded', v => v.roots.every(item => item.expanded === 'true'));
  assertFourRoots(expanded, alpha);
  for (const kind of ['submodule', 'tag', 'stash']) await visible(`.reference-row[data-node-kind="${kind}"]`);
  await capture(4);
  const branch = `${repo(alpha)} .branch-button`;
  await wd.click(branch); await visible('.branch-picker .ref-option'); await focused('.branch-picker input');
  await capture(5); await close(); await focused(branch); assert.equal((await observe()).shell.head, review);

  await historyTab();
  if ((await observe()).inspector.visible) await wd.click('.ci-panel button[aria-label="Close commit inspector"]');
  await visible('.hp-more button');
  const count = await wd.script('return Number(document.querySelector(".hp-count").textContent);');
  await wd.click('.hp-more button');
  await wd.wait('second page actually loaded', 'return Number(document.querySelector(".hp-count").textContent)>arguments[0] && document.querySelector(".hp-list").scrollTop>0;', [count]);
  await wd.chord(ctrl, 'h'); await wait('merge selected after pagination', v => selected(v, review) && v.inspector.oids.includes(review));
  await wd.click(`${commitRow(review)} .hp-ref.current`);
  await wait('HEAD reference menu', v => v.dialogs.some(d => d.text.includes('refs/heads/main'))); await capture(6); await close();
  await wd.fill(search, 'Merge actual two-parent review');
  await wait('matching merge only', v => v.history.rows.length === 1 && v.history.rows[0].oid === review);
  await wd.fill(search, 'fixture-no-such-message-99501'); await visible('.hp-empty');
  assert.equal((await observe()).history.rows.length, 0); await capture(7);
  await wd.fill(search, ''); await wait('original range restored', v => v.history.rows.some(row => row.oid === review) && v.history.rows.length > 1);
  await wd.wait('full range restored', 'return Number(document.querySelector(".hp-count").textContent)>arguments[0];', [count]);
  // 仅操作来宾合成引用，验证实际标签内容、分支限定和恢复全部历史。
  const tag = '.hp-ref[data-ref="refs/tags/vue-fixture-tag"]';
  await visible(tag); await wd.click(tag);
  await wait('tag actions', v => v.dialogs.some(d => d.text.includes('refs/tags/vue-fixture-tag')));
  await wd.clickText('[role=dialog] .command-list button', 'Metadata and signature…');
  await wait('complete tag annotation', v => v.dialogs.some(d => ['vue@example.invalid', 'Fixture annotated tag', 'Tag detail and review metadata.'].every(part => d.text.includes(part))));
  await close();
  const branchRef = '.hp-ref[data-ref="refs/heads/feature-parent"]';
  await visible(branchRef); await wd.click(branchRef);
  await wait('branch actions', v => v.dialogs.some(d => d.text.includes('refs/heads/feature-parent')));
  await wd.clickText('[role=dialog] .command-list button', 'Show history for this reference');
  await wait('named scope', v => v.shell.task === 'idle' && v.history.rows.some(r => r.oid === parent2) && !v.history.rows.some(r => r.oid === review || r.oid === parent1));
  await selectOption(wd, '.hp-toolbar label:first-of-type select', 'all');
  await wait('scope restored', v => v.shell.task === 'idle' && [review, parent1, parent2].every(oid => v.history.rows.some(r => r.oid === oid)));
  if ((await observe()).inspector.visible) await wd.click('.ci-panel button[aria-label="Close commit inspector"]');
  await selectCommit(review); await visible('.hp-inline-inspector .ci-panel');
  assert(await wd.script('const slot = document.querySelector(".hp-inline-inspector"); return !!slot?.closest(".hp-list") && slot.getBoundingClientRect().height >= 140;'), 'Inline details must occupy a visible slot inside the virtual list.');
  await position('bottom'); await position('right');
  const handle = '.size-handle[aria-label="Resize commit details"]';
  const size = () => wd.script('return Number(document.querySelector(arguments[0]).getAttribute("aria-valuenow"));', [handle]);
  const previous = await size(); await nativeDrag(handle, -36, 0); assert((await size()) > previous); await capture(8);
  await position('bottom');

  await context(wd, parent1); await wd.clickText('[role=dialog] .command-list button', 'Set comparison base');
  await visible('.hp-base'); await context(wd, review); await wd.clickText('[role=dialog] .command-list button', 'Compare with base');
  const compared = await wait('oriented two-commit comparison', v => v.inspector.busy === 'false' && v.inspector.oids.length === 2 && v.inspector.files.some(f => f.title === 'side.txt'));
  assert.deepEqual(compared.inspector.oids, [parent1, review]); await capture(9);
  await wd.click('.ci-panel button[aria-label="Close commit inspector"]');
  await selectCommit(review); assert.deepEqual((await observe()).inspector.parents, [parent1, parent2]);
  await context(wd, review); await wd.keys([tab]); await focused('[role=dialog] button');
  assert(await wd.script('const r=document.querySelector("[role=dialog]").getBoundingClientRect();return r.left>=0&&r.top>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1;'));
  await capture(12); await close();

  await openSettings(); await editSettings('appearance', { detailPosition: 'inline' }); await wd.click(SELECTORS.settingsClose);
  await visible('[data-action="confirm-settings"]'); await wd.click('[data-action="confirm-settings"]'); await wait('draft discarded', v => !v.settings.visible);
  await visible('.history-split.bottom .ci-panel'); await position('inline'); await openSettings();
  const saved = await observe(); assert.equal(saved.settings.values.detailPosition, 'inline'); assert(saved.settings.saveDisabled);
  await capture(13); await wd.click(SELECTORS.settingsClose);
  for (const expected of [theme === 'dark' ? 'light' : 'dark', theme]) {
    await wd.click(toggleTheme); await wait('theme applied without losing selection', v => v.theme === expected && selected(v, review));
  }
  await capture(14);
  await openSettings(); await editSettings('appearance', { language: 'zh-CN' }); await saveSettings();
  await wait('Chinese with unchanged repository', v => v.locale === 'zh-CN' && selected(v, review) && samePath(v.shell.path, alpha));
  await wd.click('.native-titlebar button[aria-label="打开全局设置"]'); await wait('Chinese settings', v => v.settings.visible);
  await wd.click('[data-settings-dialog] [data-section="history"]'); await capture(15);
  await editSettings('appearance', { language: 'en' }); await saveSettings(); await wait('English restored', v => v.locale === 'en');
  await wd.keys([tab]); await wd.chord(shift, tab); await wd.chord(ctrl, 'f'); await focused(search);
  await wd.keys([tab]); await wd.chord(shift, tab); await focused(search); await capture(16);
  await wd.keys([esc]); await wd.click(SELECTORS.historyTab);
  const before = await observe(); await wd.chord(ctrl, 'r');
  await wait('keyboard refresh', v => Number(v.shell.sequence) > Number(before.shell.sequence) && v.shell.task === 'idle');
  await wd.chord(ctrl, 'h'); await wait('keyboard locate', v => selected(v, review));

  // The UI disables switching during activation. Submit the next intent at first availability,
  // then supersede a commit and a local preview without waiting for their reads to settle.
  await activate(bravo, fixture.bravoHead); await activate(alpha, review); await historyTab();
  await wd.click(graph(parent1)); await wd.click(graph(review));
  await wait('latest commit only', v => selected(v, review) && v.inspector.busy === 'false' && v.inspector.oids[0] === review);
  await wd.click(SELECTORS.localTab); await wait('local files available', v => v.local.visible && !v.local.hasWriter);
  await wd.click(`${localFile('staged', fixture.overlap)} .ch-file-open`);
  await wd.click(`${localFile('unstaged', fixture.overlap)} .ch-file-open`);
  await wait('latest diff only', v => v.shell.task === 'idle' && v.shell.head === review && v.diff.group === 'unstaged' && v.diff.path === fixture.overlap && v.diff.busy === 'false' && v.diff.code.join(' ').includes('WORKTREE independently unstaged bytes'));
  await capture(19); await historyTab();
}
