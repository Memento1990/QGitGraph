import { describe, expect, it } from 'vitest';
import { posix } from 'node:path';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';

// Read raw sources only. Production includes non-component helpers, dynamic imports and style dependencies.
const sources = import.meta.glob('../src/**/*.{ts,vue,css}', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>;
const native = /^(?:button|input|textarea|select|summary|details|dialog|hr|progress|meter)$/;
const color = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(|\b(?:color|background|border-color)\s*:\s*(?:white|black|red|blue)\b|\b(?:text|bg|ring|border)-(?:white|black|(?:red|blue|green|gray|slate)-\d+)\b/i;
const base = 'src/components/ui/';
function audit(file: string, source: string): string[] {
  const issues = new Set<string>(), primitive = file.startsWith(base);
  function checkImport(id: string) {
    const path = posix.normalize(id.startsWith('@/') ? 'src/' + id.slice(2) : id.startsWith('.') ? posix.join(posix.dirname(file), id) : id).split('?')[0];
    if (/^\/?src\/ui(?:\/|$)/.test(path)) issues.add('legacy');
    if (primitive && path.startsWith('src/') && !path.startsWith(base) && !/^src\/lib\/utils(?:\.ts)?$/.test(path)) issues.add('reverse');
    if (!primitive && path === 'reka-ui') issues.add('bypass');
  }
  function inspectScript(code: string) {
    const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) checkImport(node.moduleSpecifier.text);
      } else if (ts.isCallExpression(node)) {
        const first = node.arguments[0], fn = node.expression.getText(tree);
        if (first && ts.isStringLiteralLike(first)) {
          if (['import', 'require', 'import.meta.glob'].includes(fn)) checkImport(first.text);
          if (!primitive && /(?:^|\.)(?:h|createElement|createVNode)$/.test(fn) && native.test(first.text)) issues.add('native');
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  if (file.endsWith('.vue')) {
    const { descriptor, errors } = parse(source, { filename: file });
    if (errors.length) throw errors[0];
    for (const block of [descriptor.script, descriptor.scriptSetup]) if (block) inspectScript(block.content);
    if (!primitive) {
      const template = descriptor.template?.content ?? '';
      for (const match of template.matchAll(/<([a-z][\w-]*)\b/g)) if (native.test(match[1])) issues.add('native');
      if (/<component\b[^>]*\bis\s*=\s*["']\s*['"]?(?:button|input|select|textarea)\b/.test(template)) issues.add('native');
      if (/<(?:div|span|p|section|small)\b[^>]*\brole="(?:alert|status|tooltip|button|separator|tab|tablist|menu|dialog|checkbox)"/.test(template)) issues.add('bypass');
    }
  } else if (file.endsWith('.ts')) inspectScript(source);
  for (const match of source.matchAll(/@import\s+['"]([^'"]+)/g)) checkImport(match[1]);
  if (file.endsWith('.css') || file.endsWith('.vue') || file.startsWith(base)) {
    const css = file === 'src/styles/workbench.css' ? source.replace(/:root(?:\[data-theme='light'\])?\s*\{[^}]*\}/g, '') : source;
    if (color.test(css)) issues.add('theme');
  }
  return [...issues];
}

describe('formal frontend boundaries', () => {
  it('rejects reintroduced legacy files even if they have no importers', () => {
    expect(Object.keys(import.meta.glob('../src/ui/**/*'))).toEqual([]);
  });
  it('keeps production off the legacy UI, all generic controls local and primitives free of business imports', () => {
    expect(sources['../src/App.vue']).toContain('components/ui/');
    expect(sources['../src/main.ts']).toContain('./App.vue');
    const failures = Object.entries(sources).flatMap(([relative, source]) => {
      const path = relative.slice(3);
      return audit(path, source).map(reason => path + ': ' + reason);
    });
    expect(failures).toEqual([]);
  });
  it.each([
    ['src/App.vue', '<template><button /></template>', 'native'],
    ['src/components/RepositorySidebar.vue', "<script setup>import { DialogRoot } from 'reka-ui'</script>", 'bypass'],
    ['src/components/X.vue', '<template><component :is="\'input\'" /></template>', 'native'],
    ['src/components/X.ts', "h('textarea')", 'native'],
    ['src/lib/helper.ts', "export * from '../ui/dom'", 'legacy'],
    ['src/App.vue', "<script setup>import('@/ui/app')</script>", 'legacy'],
    ['src/styles/new.css', "@import '../ui/details.css';", 'legacy'],
    ['src/components/ui/X.ts', "import type { Host } from '@/shared/protocol'", 'reverse'],
    ['src/components/ui/nested/X.ts', "import '../../../controllers/actions'", 'reverse'],
    ['src/components/X.vue', '<template><div role="alert" /></template>', 'bypass'],
    ['src/components/X.vue', '<template><div style="color:#fff" /></template>', 'theme'],
    ['src/styles/workbench.css', ':root { --brand: #fff; } .x { color:rgb(1,2,3) }', 'theme'],
  ])('rejects %s: %s', (file, source, reason) => expect(audit(file, source)).toContain(reason));
});
