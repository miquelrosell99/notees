// Self-tests for the web module-boundary gate. Run: node --test scripts/check-web-module-boundaries.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkModuleBoundaries, ALLOWED_CROSS, MODULES } from './check-web-module-boundaries.mjs';

// The map must own every dir it names exactly once — a dir in two modules
// would make the boundary ambiguous, and the gate's own map is its law.
test('every features dir belongs to exactly one module', () => {
  const seen = new Set();
  for (const dirs of Object.values(MODULES)) {
    for (const d of dirs) {
      assert.ok(!seen.has(d), `${d} assigned to two modules`);
      seen.add(d);
    }
  }
  assert.ok(seen.size > 0);
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mod-gate-'));
  const f = (...p) => join(root, 'apps/web/src/features', ...p);
  mkdirSync(f('collection'), { recursive: true });   // records
  mkdirSync(f('sources'), { recursive: true });      // sources
  mkdirSync(f('modals'), { recursive: true });       // shell
  mkdirSync(f('sharing'), { recursive: true });    // sharing
  mkdirSync(f('solo'), { recursive: true });         // unowned
  return root;
}

const IMPORT = (spec) => `export const x = 1;\nimport { y } from "${spec}";\n`;

// The regression the gate exists for: a NEW edge between contexts (one not
// in the measured baseline) must fail, even though both dirs are assigned.
test('a new context-to-context edge outside the baseline is flagged', () => {
  const root = fixture();
  writeFileSync(join(root, 'apps/web/src/features/collection/a.ts'), IMPORT('../sharing/e.js'));
  const { violations } = checkModuleBoundaries(root);
  assert.equal(violations.length, 1);
  assert.ok(/records -> sharing/.test(violations[0]));
});

test('within-module and into-shell edges pass; unassigned dirs are reported', () => {
  const root = fixture();
  writeFileSync(join(root, 'apps/web/src/features/collection/a.ts'), IMPORT('../classview/c.js'));
  writeFileSync(join(root, 'apps/web/src/features/sources/b.ts'), IMPORT('../modals/d.js'));
  const { violations, unassigned } = checkModuleBoundaries(root);
  assert.deepEqual(violations, []);
  assert.deepEqual(unassigned, ['solo']);
});

// A baseline edge (sources -> records IS measured today) must not be
// flagged — the ratchet freezes the measured graph, it does not pretend
// the graph is empty.
test('a measured baseline edge passes without an exception', () => {
  assert.ok(ALLOWED_CROSS.some(([a, b]) => a === 'sources' && b === 'records'));
  const root = fixture();
  writeFileSync(join(root, 'apps/web/src/features/sources/b.ts'), IMPORT('../collection/a.js'));
  const { violations } = checkModuleBoundaries(root);
  assert.deepEqual(violations, []);
});
