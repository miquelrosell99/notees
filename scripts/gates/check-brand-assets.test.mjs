// Self-tests for the brand snapshot drift gate. Run: node --test scripts/check-brand-assets.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PAIRS, checkBrandAssets } from './check-brand-assets.mjs';

// The gate is only trustworthy if its pair list names real files under
// brand/ and distinct copy targets — a stale or duplicated entry would
// silently stop protecting a snapshot.
test('every pair names a brand/ source and a distinct copy path', () => {
  const copies = PAIRS.map(([, copy]) => copy);
  assert.equal(new Set(copies).size, copies.length, 'duplicate copy target in PAIRS');
  for (const [source, copy] of PAIRS) {
    assert.ok(source.startsWith('brand/'), `${source} is not a brand/ source`);
    assert.notEqual(source, copy);
  }
});

// A tampered copy must be caught — this is the regression the gate exists
// for: identity updates that land in brand/ but never reach the snapshots.
test('a copy whose bytes drift from the source is flagged', () => {
  const root = mkdtempSync(join(tmpdir(), 'brand-gate-'));
  for (const [source, copy] of PAIRS) {
    mkdirSync(join(root, dirnameOf(source)), { recursive: true });
    mkdirSync(join(root, dirnameOf(copy)), { recursive: true });
    writeFileSync(join(root, source), 'brand-bytes');
    writeFileSync(join(root, copy), 'brand-bytes');
  }
  const [firstSource, firstCopy] = PAIRS[0];
  writeFileSync(join(root, firstCopy), 'tampered');
  const failures = checkBrandAssets(root);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].source, firstSource);
  assert.equal(failures[0].copy, firstCopy);
});

test('a missing brand submodule is reported, not crashed', () => {
  const root = mkdtempSync(join(tmpdir(), 'brand-gate-'));
  const failures = checkBrandAssets(root);
  assert.equal(failures.length, PAIRS.length);
  assert.ok(failures.every((f) => /submodule initialized/.test(f.reason)));
});

function dirnameOf(p) {
  return p.slice(0, p.lastIndexOf('/'));
}
