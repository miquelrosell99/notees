import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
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

test('offline provenance check passes without brand submodule or skill checkout and fails on drift', () => {
  const manifest = JSON.parse(readFileSync(join(rootDir, 'identity/manifest.json'), 'utf8'));
  const relFiles = ['identity/config.json', 'identity/palette.json', 'identity/accents.json', 'identity/manifest.json', ...Object.keys(manifest.outputs)];
  const tmpRoot = mkdtempSync(join(tmpdir(), 'notees-identity-ci-'));
  try {
    for (const rel of relFiles) {
      const dst = join(tmpRoot, rel);
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(join(rootDir, rel), dst);
    }
    const adapter = join(rootDir, 'identity/build-identity.mjs');
    const out = execFileSync(process.execPath, [
      adapter, '--check', '--root', tmpRoot, '--skill', join(tmpRoot, 'no-skill'),
    ], { encoding: 'utf8' });
    assert.match(out, /identity adapter fresh \(offline/);

    // Tampering with an output must fail the offline gate even though manifest was not edited.
    const firstOutput = Object.keys(manifest.outputs)[0];
    const outPath = join(tmpRoot, firstOutput);
    writeFileSync(outPath, readFileSync(outPath, 'utf8') + '\n');
    assert.throws(() => execFileSync(process.execPath, [
      adapter, '--check', '--root', tmpRoot, '--skill', join(tmpRoot, 'no-skill'),
    ], { stdio: 'pipe' }), (err) => err.status === 1);

    // Tampering with a brand icon copy must also fail via its manifest output hash.
    cpSync(join(rootDir, firstOutput), outPath);
    const iconRel = Object.keys(manifest.outputs).find((rel) => rel.endsWith('.svg') || rel.endsWith('.png'));
    const iconPath = join(tmpRoot, iconRel);
    writeFileSync(iconPath, 'tampered');
    assert.throws(() => execFileSync(process.execPath, [
      adapter, '--check', '--root', tmpRoot, '--skill', join(tmpRoot, 'no-skill'),
    ], { stdio: 'pipe' }), (err) => err.status === 1);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
