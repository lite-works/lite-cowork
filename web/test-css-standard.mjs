import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFile(resolve(repositoryRoot, path), 'utf8');
const [styles, startStyles, reportStyles, appSource, documentation, checkScript] = await Promise.all([
  read('web/src/styles.css'),
  read('web/src/start.css'),
  read('web/src/reports/reports.css'),
  read('web/src/App.tsx'),
  read('docs/css-standard.zh-CN.md'),
  read('tests/check.ps1'),
]);

function cssBlock(source, selector) {
  const selectorIndex = source.indexOf(selector);
  assert.notEqual(selectorIndex, -1, `missing CSS selector: ${selector}`);
  const openingBrace = source.indexOf('{', selectorIndex);
  assert.notEqual(openingBrace, -1, `missing CSS block for: ${selector}`);
  let depth = 0;
  for (let index = openingBrace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(openingBrace + 1, index);
  }
  assert.fail(`unterminated CSS block for: ${selector}`);
}

const countMatches = (source, needle) => source.split(needle).length - 1;

const requiredTokens = [
  'space-1', 'space-2', 'space-3', 'space-4', 'space-5', 'space-6', 'space-8',
  'layout-content-width', 'layout-page-gutter', 'control-height-compact', 'control-height',
  'control-height-touch', 'control-padding-inline', 'radius-control', 'radius-panel', 'radius-pill',
  'text-caption', 'text-small', 'text-body', 'text-title', 'line-height-ui', 'line-height-body',
  'surface-page', 'surface-raised', 'surface-subtle', 'surface-hover', 'border-subtle', 'border-strong',
  'text-primary', 'text-secondary', 'text-tertiary', 'state-danger', 'state-warning', 'focus-color',
  'focus-outline', 'focus-outline-offset', 'disabled-opacity',
];
for (const token of requiredTokens) {
  assert.match(styles, new RegExp(`--${token}:\\s*[^;]+;`), `missing shared token --${token}`);
}

const darkTheme = cssBlock(styles, '[data-theme="dark"]');
for (const token of ['surface-page', 'surface-raised', 'surface-subtle', 'border-subtle', 'text-primary', 'focus-color']) {
  assert.match(darkTheme, new RegExp(`--${token}:\\s*var\\(`), `dark theme must override --${token}`);
}
assert.match(cssBlock(styles, ':where(button, a, input, textarea, select):focus-visible'), /var\(--focus-outline\)/);
assert.match(cssBlock(styles, 'button:disabled,'), /var\(--disabled-opacity\)/);
assert.match(cssBlock(styles, '.thread-composer > .composer-card'), /var\(--layout-page-gutter\)/);
assert.match(cssBlock(styles, '.settings-nav button'), /var\(--control-height-touch\)/);
assert.match(cssBlock(styles, '.file-viewer-header'), /var\(--control-height\)/);
assert.match(startStyles, /\.workspace-content \.file-first-home\s*\{[^}]*var\(--layout-content-width\)[^}]*var\(--layout-page-gutter\)/s);
assert.match(cssBlock(reportStyles, '.task-entry-input'), /var\(--control-height-touch\)/);
assert.match(cssBlock(reportStyles, '.task-entry-input'), /var\(--line-height-body\)/);
assert.match(cssBlock(reportStyles, '.task-chip'), /var\(--radius-pill\)/);

const threadComposer = cssBlock(styles, '.thread-composer > .composer-card');
assert.match(threadComposer, /var\(--layout-content-width\)/);
assert.match(threadComposer, /margin-inline:\s*auto/);

// The thread has no report row: the report entry points are the sidebar and the home page.
assert.doesNotMatch(styles, /\.thread-report-bar/, 'the removed report bar must stay out of the shared styles');
assert.doesNotMatch(appSource, /report-bar/, 'the removed report bar must stay out of the shell');
const threadBody = appSource.slice(
  appSource.indexOf('className="thread-view"'),
  appSource.indexOf('className="thread-composer"'),
);
assert.ok(threadBody.length > 0, 'the thread view must exist in the shell');
assert.doesNotMatch(threadBody, /open-report|ReportPanel/, 'the thread must not carry a report row');
assert.equal(countMatches(appSource, 'data-testid="open-report-thread"'), 1, 'the sidebar report entry must exist once');
assert.equal(countMatches(appSource, 'data-testid="open-report"'), 1, 'the home report entry must exist once');
const sidebar = appSource.match(/<aside className=\{`sidebar[\s\S]*?<\/aside>/)?.[0];
assert.ok(sidebar?.includes('data-testid="open-report-thread"'), 'keep the report shortcut inside navigation');

// The compact toolbar variable and the viewport height are shared shell rules.
assert.match(styles, /--layout-toolbar-height:\s*64px/);
assert.match(styles, /--layout-toolbar-height-compact:\s*52px/);
assert.match(cssBlock(styles, '.topbar'), /height:\s*var\(--layout-toolbar-height\)/);
const narrowShell = cssBlock(cssBlock(styles, '@media (max-width: 850px)'), '.app-shell');
assert.match(narrowShell, /--layout-toolbar-height:\s*var\(--layout-toolbar-height-compact\)/);
const appShell = cssBlock(styles, '.app-shell');
assert.match(appShell, /height:\s*100vh/);
assert.match(appShell, /height:\s*100dvh/);
assert.doesNotMatch(appShell, /min-height:\s*[1-9]\d*px/, 'the native minimum must not force root scrolling');
assert.match(styles, /\.workspace-explorer\s*\{[^}]*position:\s*absolute;[^}]*top:\s*var\(--layout-toolbar-height\)/);

assert.match(documentation, /共享 UI CSS 标准/);
assert.doesNotMatch(documentation, /\.thread-report-bar/, 'the standard must not document the removed report bar');
assert.match(documentation, /--layout-toolbar-height-compact/);
assert.match(documentation, /100dvh/);
assert.match(documentation, /open-report-thread/);
assert.match(documentation, /`open-report`/);
assert.match(checkScript, /node web\/test-css-standard\.mjs/);

console.log('PASS: shared CSS tokens, themes, surfaces, states, composer sizing, thread report entries, toolbar and viewport, docs and check integration');
