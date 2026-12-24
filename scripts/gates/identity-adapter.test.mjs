import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '../..');
const requireFromWeb = createRequire(join(rootDir, 'apps/web/package.json'));

test('brand identity adapter outputs are fresh and brand-pinned', () => {
  const out = execFileSync(process.execPath, [join(rootDir, 'identity/build-identity.mjs'), '--check'], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  assert.match(out, /identity adapter fresh/);
});

test('Tailwind v4 theme compiles without self-referential variables or default palettes', async () => {
  const themeCss = readFileSync(join(rootDir, 'apps/web/src/styles/theme.css'), 'utf8');
  assert.doesNotMatch(themeCss, /(--[a-z0-9-]+):\s*var\(\1\)/i);

  const { compile } = requireFromWeb('tailwindcss');
  const source = [
    themeCss,
    '@tailwind utilities;',
    '@source inline("bg-primary text-on-surface rounded-card rounded-button shadow-card text-xs font-content");',
  ].join('\n');
  const compiler = await compile(source, { base: rootDir });
  const css = compiler.build([]);
  assert.match(css, /\.rounded-card\s*\{[^}]*border-radius:\s*var\(--radius-card\)/);
  assert.match(css, /--radius-card:\s*20px/);
  assert.match(css, /--radius-button:\s*9999px/);
  assert.doesNotMatch(css, /--color-(red|blue|slate)-500/);
});
