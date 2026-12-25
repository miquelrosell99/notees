#!/usr/bin/env node
/**
 * Versioned brand-kit → application adapter (interface-design-library
 * `identity/procedure.md` step 2, app-development `technology-stack.md` §5).
 *
 * Reads the `brand/` kit plus the app identity data in `identity/` and emits
 * web color tokens, the Tailwind v4 `@theme` map, Flutter's Dart theme and
 * parity matrix, byte-exact icon snapshots, and a deterministic provenance
 * manifest with measured WCAG contrast ratios.
 *
 *   node identity/build-identity.mjs [--skill <skill-dir>]
 *   node identity/build-identity.mjs --check [--skill <skill-dir>] [--root <dir>]
 */
import { createHash } from 'node:crypto';
import {
  existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const checkMode = args.includes('--check');
const rootFlagIdx = args.indexOf('--root');
const rootOverride = rootFlagIdx !== -1 ? args[rootFlagIdx + 1] : (process.env.NOTEES_IDENTITY_ROOT || null);
const rootDir = rootOverride ? resolve(rootOverride) : defaultRootDir;
const skillFlagIdx = args.indexOf('--skill');
const skillDir = resolve(
  skillFlagIdx !== -1
    ? args[skillFlagIdx + 1]
    : (process.env.INTERFACE_DESIGN_LIBRARY_DIR || join(homedir(), '.agents/skills/interface-design-library')),
);

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const sha256Text = (text) => createHash('sha256').update(text).digest('hex');
const sha256File = (path) => sha256Text(readFileSync(path));

function srgbChannel(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}
export function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * srgbChannel((n >> 16) & 255)
    + 0.7152 * srgbChannel((n >> 8) & 255)
    + 0.0722 * srgbChannel(n & 255);
}
export function contrastRatio(hexA, hexB) {
  const la = luminance(hexA), lb = luminance(hexB);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
const round2 = (n) => Math.round(n * 100) / 100;

function verifyBrandAndContrast({ brandPalette, brandIdentity, palette, accents, config, surfacesFor }) {
  const errors = [];
  const eqHex = (a, b, label) => {
    if (typeof a !== 'string' || typeof b !== 'string' || a.toLowerCase() !== b.toLowerCase()) {
      errors.push(`${label}: ${a} != brand ${b}`);
    }
  };
  const brandIronInk = brandPalette.brand.find((b) => b.name === 'Iron Ink')?.hex;
  eqHex(palette.light.background, brandPalette.modes.light.background, 'light.background');
  eqHex(palette.light.surface, brandPalette.modes.light.surface, 'light.surface');
  eqHex(palette.dark.background, brandPalette.modes.dark.background, 'dark.background');
  eqHex(palette.oled.background, '#000000', 'oled.background');
  eqHex(accents.moss?.light?.[0], brandPalette.modes.light.primary, 'moss.light.primary');
  eqHex(accents.moss?.dark?.[0], brandPalette.modes.dark.primary, 'moss.dark.primary');
  eqHex(accents.monochrome?.light?.[0], brandIronInk, 'monochrome.light seed (Iron Ink)');
  eqHex(accents.azure?.light?.[0], brandPalette.modes.light.info, 'azure.light seed (brand info)');
  eqHex(accents.azure?.dark?.[0], brandPalette.modes.dark.info, 'azure.dark seed (brand info)');

  const expectedIds = [...config.identity.accents].sort();
  const actualIds = Object.keys(accents).sort();
  if (JSON.stringify(expectedIds) !== JSON.stringify(actualIds)) {
    errors.push(`accent ids ${actualIds.join(',')} != configured 5 swatches ${expectedIds.join(',')}`);
  }
  if (config.identity.accents.length !== 5 || !config.identity.accents.includes('moss') || !config.identity.accents.includes('monochrome')) {
    errors.push('curated picker must hold Moss brand default + Monochrome + 3 curated hues');
  }

  const contrast = {};
  for (const [id, entry] of Object.entries(accents)) {
    if (typeof entry.name !== 'string' || entry.name.trim() === '') {
      errors.push(`accent ${id} lacks display name`);
    }
    contrast[id] = {};
    for (const mode of ['light', 'dark']) {
      const [p, onP] = entry[mode] ?? [];
      const onPrimaryRatio = contrastRatio(onP, p);
      const surfs = surfacesFor(palette.id, mode, { [palette.id]: palette });
      const onSurfaceRatio = contrastRatio(p, surfs.surface);
      const onBackgroundRatio = contrastRatio(p, surfs.background);
      contrast[id][mode] = {
        onPrimary: round2(onPrimaryRatio),
        primaryOnSurface: round2(onSurfaceRatio),
        primaryOnBackground: round2(onBackgroundRatio),
      };
      if (onPrimaryRatio < 4.5) errors.push(`${id}/${mode} on-primary/primary ${round2(onPrimaryRatio)} < 4.5`);
      if (onSurfaceRatio < 4.5) errors.push(`${id}/${mode} primary/surface ${round2(onSurfaceRatio)} < 4.5`);
      if (onBackgroundRatio < 4.5) errors.push(`${id}/${mode} primary/background ${round2(onBackgroundRatio)} < 4.5`);
    }
  }
  for (const mode of ['light', 'dark', 'oled']) {
    const s = surfacesFor(palette.id, mode, { [palette.id]: palette });
    const minText = Math.min(
      ...[s.surface, s.background, s.surfaceContainerLowest, s.surfaceContainerLow, s.surfaceContainer, s.surfaceContainerHigh, s.surfaceContainerHighest]
        .map((bg) => contrastRatio(s.onSurface, bg)),
    );
    const minSecondary = Math.min(
      ...[s.surface, s.background, s.surfaceContainer, s.surfaceContainerHigh]
        .map((bg) => contrastRatio(s.onSurfaceVariant, bg)),
    );
    contrast.neutral ??= {};
    contrast.neutral[mode] = { minOnSurface: round2(minText), minOnSurfaceVariant: round2(minSecondary) };
    if (minText < 4.5) errors.push(`${mode} minimum on-surface contrast ${round2(minText)} < 4.5`);
    if (minSecondary < 4.5) errors.push(`${mode} minimum on-surface-variant contrast ${round2(minSecondary)} < 4.5`);
  }

  const tagline = brandIdentity.brand?.name;
  if (tagline !== 'Notees') errors.push(`unexpected brand name ${tagline}`);

  if (errors.length) {
    console.error('Brand identity adapter verification failed:\n  - ' + errors.join('\n  - '));
    process.exit(2);
  }
  return contrast;
}

const SHADCN_ALIASES = [
  'background', 'foreground', 'card', 'card-foreground', 'popover', 'popover-foreground',
  'primary', 'primary-foreground', 'secondary', 'secondary-foreground', 'muted', 'muted-foreground',
  'accent', 'accent-foreground', 'destructive', 'destructive-foreground', 'border', 'input', 'ring',
];

function buildTailwindTheme(colorTokensCss, extensionCss, scales, accents) {
  const colorNames = new Set();
  for (const source of [colorTokensCss, extensionCss]) {
    for (const m of source.matchAll(/(--md-sys-color-[a-z0-9-]+)\s*:/g)) colorNames.add(m[1]);
  }
  const lines = [
    '/**',
    ' * Tailwind v4 token map — GENERATED by identity/build-identity.mjs.',
    ' * Do NOT edit by hand; run `node identity/build-identity.mjs`.',
    ' * Preflight and default Tailwind color/radius/shadow themes are not loaded:',
    ' * only token-backed utilities exist. @theme inline aliases map onto --md-sys-*',
    ' * roles (distinct names); literal radius/spacing entries come from SCALES.',
    ' */',
    '',
    '@theme {',
    `  --spacing: ${scales.spacing[1]};`,
    `  --radius-card: ${scales.radii.card};`,
    `  --radius-sheet: ${scales.radii.sheet};`,
    `  --radius-dialog: ${scales.radii.dialog};`,
    `  --radius-button: ${scales.radii.buttonLg};`,
    `  --radius-button-sm: ${scales.radii.buttonSm};`,
    `  --radius-input: ${scales.radii.input};`,
    `  --radius-item: ${scales.radii.item};`,
    `  --radius-popover: ${scales.radii.popover};`,
    `  --radius-badge: ${scales.radii.badge};`,
    `  --radius-full: ${scales.radii.full};`,
    '}',
    '',
    '@theme inline {',
  ];
  const entries = [];
  for (const alias of SHADCN_ALIASES) entries.push([`--color-${alias}`, `var(--${alias})`]);
  for (const token of [...colorNames].sort()) {
    entries.push([`--color-${token.slice('--md-sys-color-'.length)}`, `var(${token})`]);
  }
  entries.push(
    ['--font-sans', 'var(--font-family-base)'],
    ['--font-content', 'var(--font-family-content)'],
    ['--font-mono', 'var(--font-family-mono)'],
  );
  for (const step of ['2xs', 'xs', 'sm', 'md', 'lg', 'xl']) {
    entries.push([`--text-${step}`, `var(--font-size-${step})`]);
  }
  entries.push(
    ['--shadow-card', 'var(--elevation-1)'],
    ['--shadow-popover', 'var(--elevation-2)'],
    ['--shadow-dialog', 'var(--elevation-3)'],
    ['--shadow-focus', 'var(--shadow-focus-ring)'],
    ['--transition-duration-short', 'var(--motion-short)'],
    ['--transition-duration-medium', 'var(--motion-medium)'],
    ['--transition-duration-long', 'var(--motion-long)'],
    ['--ease-standard', 'var(--easing-standard)'],
    ['--ease-decelerate', 'var(--easing-decelerate)'],
    ['--ease-accelerate', 'var(--easing-accelerate)'],
    ['--ease-tactile', 'var(--easing-tactile)'],
  );
  for (const [k, v] of entries) {
    if (v.includes(`var(${k})`)) throw new Error(`circular @theme entry ${k}: ${v}`);
    lines.push(`  ${k}: ${v};`);
  }
  lines.push('}', '');
  lines.push(':root {');
  for (const [id, entry] of Object.entries(accents)) {
    lines.push(`  --accent-swatch-light-${id}: ${entry.light[0]};`);
    lines.push(`  --accent-swatch-dark-${id}: ${entry.dark[0]};`);
  }
  lines.push('}', '');
  return lines.join('\n');
}

const HEX64 = /^[0-9a-f]{64}$/;

function checkOfflineProvenance({ config, accents, manifest }) {
  const errors = [];
  if (manifest.schema !== 'notees-identity-manifest/1') errors.push('manifest schema mismatch');
  if (manifest.adapterVersion !== config.version) errors.push('manifest adapterVersion != config.version');
  if (JSON.stringify(manifest.identity) !== JSON.stringify(config.identity)) errors.push('manifest.identity != config.identity');
  for (const rel of ['identity/config.json', 'identity/palette.json', 'identity/accents.json']) {
    if (manifest.inputs?.[rel] !== sha256File(join(rootDir, rel))) errors.push(`manifest input hash mismatch: ${rel}`);
  }
  for (const rel of ['brand/palette.json', 'brand/identity.json']) {
    if (!HEX64.test(manifest.inputs?.[rel] ?? '')) errors.push(`manifest brand input hash invalid: ${rel}`);
  }
  if (!/^[0-9a-f]{40}$/.test(manifest.brandCommit ?? '')) errors.push('manifest brandCommit invalid');
  for (const [rel, hash] of Object.entries(manifest.outputs ?? {})) {
    const p = join(rootDir, rel);
    if (!existsSync(p) || sha256File(p) !== hash) errors.push(`output hash mismatch: ${rel}`);
  }
  for (const id of Object.keys(accents)) {
    const modes = manifest.contrast?.[id];
    for (const mode of ['light', 'dark']) {
      const m = modes?.[mode];
      for (const k of ['onPrimary', 'primaryOnSurface', 'primaryOnBackground']) {
        if (typeof m?.[k] !== 'number' || m[k] < 4.5) errors.push(`contrast below AA: ${id}/${mode}/${k}`);
      }
    }
  }
  return errors;
}

async function main() {
  const config = readJson(join(rootDir, 'identity/config.json'));
  const palette = readJson(join(rootDir, 'identity/palette.json'));
  const accents = readJson(join(rootDir, 'identity/accents.json'));
  const brandAvailable = existsSync(join(rootDir, 'brand/palette.json')) && existsSync(join(rootDir, 'brand/identity.json'));
  const skillAvailable = existsSync(join(skillDir, 'scripts/build-tokens.mjs')) && existsSync(join(skillDir, 'scripts/palettes.mjs')) && existsSync(join(skillDir, 'scripts/rulings.mjs'));

  if (checkMode && (!brandAvailable || !skillAvailable)) {
    // CI gate / checkout without private brand submodule or local skill repo:
    // verify committed provenance manifest, input hashes, output/icon hashes,
    // and recorded AA contrast ratios. Full regeneration runs whenever both exist.
    const manifestPath = join(rootDir, config.outputs.manifest);
    if (!existsSync(manifestPath)) {
      console.error(`missing manifest: ${config.outputs.manifest}`);
      process.exit(1);
    }
    const manifest = readJson(manifestPath);
    const errors = checkOfflineProvenance({ config, accents, manifest });
    if (errors.length) {
      console.error(`Brand identity provenance/outputs stale — run node identity/build-identity.mjs with brand and skill checkouts:\n  ${errors.join('\n  ')}`);
      process.exit(1);
    }
    const missing = [!brandAvailable ? 'brand submodule' : null, !skillAvailable ? 'interface-design-library checkout' : null].filter(Boolean).join(' + ');
    console.log(`identity adapter fresh (offline manifest/input/output provenance verified; full regeneration needs ${missing})`);
    return;
  }

  if (!brandAvailable || !skillAvailable) {
    throw new Error(`full generation requires brand/ submodule and interface-design-library checkout (brand=${brandAvailable}, skill=${skillAvailable})`);
  }

  const brandPalette = readJson(join(rootDir, 'brand/palette.json'));
  const brandIdentity = readJson(join(rootDir, 'brand/identity.json'));

  const { surfacesFor } = await import(pathToFileURL(join(skillDir, 'scripts/palettes.mjs')).href);
  const { SCALES } = await import(pathToFileURL(join(skillDir, 'scripts/rulings.mjs')).href);
  const contrast = verifyBrandAndContrast({ brandPalette, brandIdentity, palette, accents, config, surfacesFor });

  const tmp = mkdtempSync(join(tmpdir(), 'notees-identity-'));
  const produced = new Map();
  try {
    const genScript = join(skillDir, 'scripts/build-tokens.mjs');
    const common = [
      '--palette', config.identity.palette,
      '--palette-data', join(rootDir, 'identity/palette.json'),
      '--accents', join(rootDir, 'identity/accents.json'),
      '--default-accent', config.identity.defaultAccent,
    ];
    execFileSync(process.execPath, [genScript, ...common, '--out', join(tmp, 'full')], { stdio: 'pipe' });

    const colorCss = readFileSync(join(tmp, 'full/variables.css'), 'utf8');
    const extensionPath = join(rootDir, 'apps/web/src/styles/tokens.css');
    const extensionCss = existsSync(extensionPath) ? readFileSync(extensionPath, 'utf8') : '';
    const themeCss = buildTailwindTheme(colorCss, extensionCss, SCALES, accents);

    produced.set(config.outputs.webColorTokens, colorCss);
    produced.set(config.outputs.webTailwindTheme, themeCss);
    produced.set(config.outputs.dartTheme, readFileSync(join(tmp, 'full/fleet_theme.g.dart'), 'utf8'));
    produced.set(config.outputs.parityMatrix, readFileSync(join(tmp, 'full/parity_matrix.json'), 'utf8'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const iconCopies = [];
  for (const [srcRel, dstRel] of config.iconCopies) {
    const srcBuf = readFileSync(join(rootDir, srcRel));
    iconCopies.push({ srcRel, dstRel, buf: srcBuf });
  }

  const generatorVersion = readFileSync(join(skillDir, 'assets/VERSION'), 'utf8').trim();
  let brandCommit = null;
  try {
    brandCommit = execFileSync('git', ['-C', join(rootDir, 'brand'), 'rev-parse', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch { /* non-git checkout */ }

  const outputsForHash = {};
  for (const [rel, content] of [...produced.entries()].sort()) {
    outputsForHash[rel] = sha256Text(content);
  }
  for (const { dstRel, buf } of iconCopies) {
    outputsForHash[dstRel] = sha256Text(buf);
  }

  const manifest = {
    schema: 'notees-identity-manifest/1',
    adapterVersion: config.version,
    designLibrary: config.designLibrary,
    generatorVersion,
    generatorSha256: sha256File(join(skillDir, 'scripts/build-tokens.mjs')),
    brandCommit,
    identity: config.identity,
    inputs: {
      'brand/palette.json': sha256File(join(rootDir, 'brand/palette.json')),
      'brand/identity.json': sha256File(join(rootDir, 'brand/identity.json')),
      'identity/config.json': sha256File(join(rootDir, 'identity/config.json')),
      'identity/palette.json': sha256File(join(rootDir, 'identity/palette.json')),
      'identity/accents.json': sha256File(join(rootDir, 'identity/accents.json')),
    },
    outputs: outputsForHash,
    contrast,
  };
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';

  if (checkMode) {
    const stale = [];
    for (const [rel, expected] of produced) {
      const p = join(rootDir, rel);
      if (!existsSync(p) || readFileSync(p, 'utf8') !== expected) stale.push(rel);
    }
    for (const { srcRel, dstRel } of iconCopies) {
      const dst = join(rootDir, dstRel);
      if (!existsSync(dst) || readFileSync(dst).compare(readFileSync(join(rootDir, srcRel))) !== 0) stale.push(dstRel);
    }
    if (!existsSync(join(rootDir, config.outputs.manifest)) || readFileSync(join(rootDir, config.outputs.manifest), 'utf8') !== manifestJson) {
      stale.push(config.outputs.manifest);
    }
    const offlineErrors = checkOfflineProvenance({ config, accents, manifest });
    if (stale.length || offlineErrors.length) {
      console.error(`Brand identity outputs stale — run node identity/build-identity.mjs:\n  ${[...stale, ...offlineErrors].join('\n  ')}`);
      process.exit(1);
    }
    console.log('identity adapter fresh — brand anchors, WCAG AA contrast, web/Flutter parity and icon copies match (full regeneration)');
    return;
  }

  for (const [rel, content] of produced) {
    const dst = join(rootDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, content);
  }
  for (const { srcRel, dstRel, buf } of iconCopies) {
    const dst = join(rootDir, dstRel);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, buf);
  }
  writeFileSync(join(rootDir, config.outputs.manifest), manifestJson);
  console.log(`identity generated — web CSS + Tailwind v4 theme, Dart theme, OLED parity matrix, ${iconCopies.length} icons, provenance manifest (generator v${generatorVersion})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
