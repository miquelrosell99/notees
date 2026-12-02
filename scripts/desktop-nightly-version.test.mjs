import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { nightlyVersion, nextPatch, run } from './desktop-nightly-version.mjs';

test('nextPatch bumps only the patch component', () => {
  assert.equal(nextPatch('4.6.0'), '4.6.1');
  assert.equal(nextPatch('0.0.9'), '0.0.10');
  assert.equal(nextPatch('10.20.30'), '10.20.31');
});

test('nextPatch rejects non-semver input', () => {
  assert.throws(() => nextPatch('4.6'), /x\.y\.z/);
  assert.throws(() => nextPatch('4.6.x'), /x\.y\.z/);
});

test('nightlyVersion composes next-patch + dated run suffix', () => {
  const v = nightlyVersion('4.6.0', new Date('2026-12-02T10:00:00Z'), '42');
  assert.equal(v, '4.6.1-nightly.20261202.42');
});

test('a nightly sorts above the last stable and below the next stable', () => {
  // Semver precedence, the property the updater relies on.
  const nightly = nightlyVersion('4.6.0', new Date('2026-12-02T10:00:00Z'), '1');
  assert.ok(nightly > '4.6.0', `${nightly} > 4.6.0`);
  assert.ok('4.7.0' > nightly, `4.7.0 > ${nightly}`);
});

test('run writes the tauri --config override file', () => {
  const root = mkdtempSync(join(tmpdir(), 'notees-nightly-version-'));
  try {
    mkdirSync(join(root, 'src-tauri'));
    writeFileSync(join(root, 'src-tauri', 'tauri.conf.json'), JSON.stringify({ version: '4.6.0' }));
    const version = run(root, '7');
    assert.match(version, /^4\.6\.1-nightly\.\d{8}\.7$/);
    const written = JSON.parse(readFileSync(join(root, 'src-tauri', 'nightly-version.json'), 'utf8'));
    assert.equal(written.version, version);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('run requires a run number', () => {
  assert.throws(() => run('/nonexistent', ''), /run number required/);
});
