// Self-tests for the docs link gate. Run: node --test scripts/gates/check-docs-links.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkDocsLinks, slugIndexForMarkdown } from './check-docs-links.mjs';

function tempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notees-docs-link-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'docs/features'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/features/pages.md'), '# Pages\n\n## Page role & blocks\n\n### Duplicate\n### Duplicate\n', 'utf8');
  return dir;
}

test('broken relative file and broken heading anchor both fail with exact line numbers (catches moved or renamed pages)', (t) => {
  const root = tempRepo(t);
  fs.writeFileSync(path.join(root, 'docs/index.md'), [
    'ok',
    '[missing](features/nope.md)',
    '[bad anchor](features/pages.md#page-role)',
    '[good anchor](features/pages.md#page-role--blocks)',
    '[dup anchor](features/pages.md#duplicate-1)',
  ].join('\n'), 'utf8');
  const { problems } = checkDocsLinks(root);
  assert.equal(problems.length, 2);
  assert.ok(problems[0].startsWith('docs/index.md:2 -> features/nope.md'));
  assert.ok(problems[1].startsWith('docs/index.md:3 -> features/pages.md#page-role'));
});

test('link lookalikes inside fenced code, inline code, and HTML comments never false-positive (catches the [label](href) docs false positive)', (t) => {
  const root = tempRepo(t);
  fs.writeFileSync(path.join(root, 'docs/index.md'), [
    'Example: `[label](href)` and ``[two](href)``.',
    '<!-- [hidden](missing.md) -->',
    '```markdown',
    '[fenced](missing-too.md)',
    '```',
    'Real link: [pages](features/pages.md).',
  ].join('\n'), 'utf8');
  assert.deepEqual(checkDocsLinks(root).problems, []);
});

test('GitHub slug rules handle punctuation, unicode, inline code, and duplicate headings (pins anchor slug algorithm)', (t) => {
  const slugs = slugIndexForMarkdown('## 1. Config & `setup`\n\n## Añadir tareas\n\n## Same\n## Same\n');
  assert.ok(slugs.has('1-config--setup'), 'punctuation removed while spaces each become a hyphen');
  assert.ok(slugs.has('añadir-tareas'));
  assert.ok(slugs.has('same') && slugs.has('same-1'));
});

test('Markdown links into .plans/, .audits/, or docs/superpowers fail while backticked paths pass (enforces no-transient-pointer law)', (t) => {
  const root = tempRepo(t);
  fs.mkdirSync(path.join(root, '.plans/foo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.plans/foo/plan.md'), '# plan\n', 'utf8');
  fs.writeFileSync(path.join(root, 'docs/index.md'), [
    'Backticked is workflow prose: `.plans/` and `.audits/`.',
    '[bad proposal link](../.plans/foo/plan.md)',
    '[bad audit link](../.audits/report.md)',
  ].join('\n'), 'utf8');
  const { problems } = checkDocsLinks(root);
  assert.equal(problems.length, 2);
  assert.ok(problems.every((p) => p.includes('transient folder')));
});

test('HTML <img src> and <source srcset> paths are checked; external and /api links ignored (catches broken hero images)', (t) => {
  const root = tempRepo(t);
  fs.mkdirSync(path.join(root, 'docs/img'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs/img/a.png'), 'fake', 'utf8');
  fs.writeFileSync(path.join(root, 'docs/index.md'), [
    '<picture>',
    '<source media="(prefers-color-scheme: dark)" srcset="../img/missing-dark.png">',
    '<img src="img/a.png" alt="ok">',
    '</picture>',
    '[external](https://example.com/missing) [api](/api/relay/v2) [mail](mailto:a@b.c)',
  ].join('\n'), 'utf8');
  const { problems } = checkDocsLinks(root);
  assert.equal(problems.length, 1);
  assert.ok(problems[0].includes('../img/missing-dark.png'));
});

test('default scan checks generated month pages, index links, and fragment links alike (catches broken links wherever they live)', (t) => {
  const root = tempRepo(t);
  fs.mkdirSync(path.join(root, 'docs/changelog/entries/2026-12'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs/changelog/entries/2026-12/2026-12-01-0001-old.md'), '- refs: `old-script.mjs` (code, not a link)\n', 'utf8');
  fs.writeFileSync(path.join(root, 'docs/changelog/2026-12.md'), '[frag](entries/2026-12/2026-12-01-0001-old.md)\n', 'utf8');
  assert.deepEqual(checkDocsLinks(root).problems, []);
  fs.writeFileSync(path.join(root, 'docs/changelog/entries/2026-12/2026-12-01-0001-old.md'), '- [broken](../../../../missing.md)\n', 'utf8');
  assert.equal(checkDocsLinks(root).problems.length, 1);
  fs.writeFileSync(path.join(root, 'docs/changelog/entries/2026-12/2026-12-01-0001-old.md'), '- ok\n', 'utf8');
  fs.writeFileSync(path.join(root, 'docs/changelog/2026-12.md'), '[frag](entries/2026-12/missing.md)\n', 'utf8');
  assert.equal(checkDocsLinks(root).problems.length, 1);
});

test('reference-style link definitions and URL-encoded spaces resolve (catches spaces in asset filenames)', (t) => {
  const root = tempRepo(t);
  fs.writeFileSync(path.join(root, 'docs/my file.md'), '# My file\n', 'utf8');
  fs.writeFileSync(path.join(root, 'docs/index.md'), '[ref link][guide]\n\n[guide]: my%20file.md\n', 'utf8');
  assert.deepEqual(checkDocsLinks(root).problems, []);
});

test('unclosed code fence fails with opening line number (catches a mermaid or code block swallowing page prose)', (t) => {
  const root = tempRepo(t);
  fs.writeFileSync(path.join(root, 'docs/broken-fence.md'), 'line one\n```mermaid\nflowchart LR\n  A --> B\n**Prose swallowed**\n', 'utf8');
  const { problems } = checkDocsLinks(root);
  assert.equal(problems.length, 1);
  assert.ok(problems[0].startsWith('docs/broken-fence.md:2 unclosed code fence'));
});
