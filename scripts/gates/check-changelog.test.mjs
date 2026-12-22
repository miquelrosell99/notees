// Self-tests for the changelog fragment gate. Run: node --test scripts/gates/check-changelog.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectEntries, checkChangelog } from './check-changelog.mjs';

function tempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notees-changelog-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFragment(root, month, fileName, body) {
  const dir = path.join(root, 'docs/changelog/entries', month);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), body, 'utf8');
}

test('wrong month folder, missing bullet prefix, and headings in fragments are rejected (catches malformed fragments corrupting month pages)', (t) => {
  const root = tempRepo(t);
  writeFragment(root, '2026-11', '2026-12-01-0001-wrong-month.md', '- **fix(a): right month.**\n');
  writeFragment(root, '2026-12', '2026-12-02-0001-no-bullet.md', 'plain prose without bullet\n');
  writeFragment(root, '2026-12', '2026-12-03-0001-has-heading.md', '- **feat(a): x**\n## nested heading\n');
  const { errors } = collectEntries(root);
  assert.ok(errors.some((e) => e.includes('folder must be entries/2026-12')));
  assert.ok(errors.some((e) => e.includes('must start with `- `')));
  assert.ok(errors.some((e) => e.includes('must not contain # or ## headings')));
  writeFragment(root, '2026-12', '2026-12-04-0001-group.md', '### Group label\n- **ok(a): under group**\n');
});

test('impossible calendar dates and duplicate sequence slots fail loud (catches 2026-02-31 and ambiguous ordering)', (t) => {
  const root = tempRepo(t);
  writeFragment(root, '2026-02', '2026-02-31-0001-bad-date.md', '- bad date\n');
  writeFragment(root, '2026-12', '2026-12-01-0001-a.md', '- **first**\n');
  writeFragment(root, '2026-12', '2026-12-01-0001-b.md', '- **collision**\n');
  const { errors } = collectEntries(root);
  assert.ok(errors.some((e) => e.includes('invalid calendar date 2026-02-31')));
  assert.ok(errors.some((e) => e.includes('duplicate date+sequence slot 2026-12-01-0001')));
});

test('higher NNNN sorts above earlier same-day entries and months/dates sort newest first (pins newest-first reading order)', (t) => {
  const root = tempRepo(t);
  writeFragment(root, '2026-12', '2026-12-01-0001-first-of-day.md', '- **first of day**\n  - Verification: kept with parent.\n');
  writeFragment(root, '2026-12', '2026-12-01-0002-later-same-day.md', '- **later same day**\n');
  writeFragment(root, '2026-12', '2026-12-03-0001-newer-day.md', '- **newer day**\n');
  writeFragment(root, '2026-11', '2026-11-30-0001-prev-month.md', '- **prev month**\n');
  assert.deepEqual(checkChangelog(root, 'docs/changelog', { write: true }).problems, []);
  const monthPage = fs.readFileSync(path.join(root, 'docs/changelog/2026-12.md'), 'utf8');
  assert.equal((monthPage.match(/^## /gm) ?? []).length, 2, 'one date heading per day, duplicates merged');
  const laterIdx = monthPage.indexOf('later same day');
  const firstIdx = monthPage.indexOf('first of day');
  const newerDayIdx = monthPage.indexOf('newer day');
  assert.ok(newerDayIdx < laterIdx && laterIdx < firstIdx, 'order must be newer day > higher NNNN > lower NNNN');
  assert.ok(monthPage.includes('first of day**\n  - Verification: kept with parent.\n'), 'sub-bullet stays attached without blank line');
  assert.ok(monthPage.indexOf('newer day') < monthPage.indexOf('later same day'));
  assert.ok(fs.existsSync(path.join(root, 'docs/changelog/2026-11.md')));
});

test('write then check round-trips, and drift from manual edit or unbuilt fragment fails check (catches forgotten pnpm changelog:build)', (t) => {
  const root = tempRepo(t);
  writeFragment(root, '2026-12', '2026-12-22-0001-ok.md', '- **feat(docs): initial**\n');
  assert.equal(checkChangelog(root).problems.length, 2, 'check without build must fail on both missing month page and missing index');
  assert.deepEqual(checkChangelog(root, 'docs/changelog', { write: true }).problems, []);
  assert.deepEqual(checkChangelog(root).problems, []);

  fs.appendFileSync(path.join(root, 'docs/changelog/2026-12.md'), 'hand edit\n');
  assert.ok(checkChangelog(root).problems.some((p) => p.includes('generated file out of sync: docs/changelog/2026-12.md')));

  assert.deepEqual(checkChangelog(root, 'docs/changelog', { write: true }).problems, []);
  writeFragment(root, '2026-12', '2026-12-22-0002-second.md', '- **fix(x): second**\n');
  assert.ok(checkChangelog(root).problems.some((p) => p.includes('generated file out of sync: docs/changelog/README.md')));
});

test('removing the last fragment of a month removes its stale month page on rebuild (catches orphaned month pages)', (t) => {
  const root = tempRepo(t);
  writeFragment(root, '2026-12', '2026-12-22-0001-keep.md', '- **keep**\n');
  writeFragment(root, '2026-11', '2026-11-01-0001-drop.md', '- **drop**\n');
  checkChangelog(root, 'docs/changelog', { write: true });
  assert.ok(fs.existsSync(path.join(root, 'docs/changelog/2026-11.md')));
  fs.rmSync(path.join(root, 'docs/changelog/entries/2026-11', '2026-11-01-0001-drop.md'));
  checkChangelog(root, 'docs/changelog', { write: true });
  assert.equal(fs.existsSync(path.join(root, 'docs/changelog/2026-11.md')), false);
  assert.deepEqual(checkChangelog(root).problems, []);
});

test('index latest-entries links resolve to real fragment files (catches broken relative links from generated index)', (t) => {
  const root = tempRepo(t);
  writeFragment(root, '2026-12', '2026-12-22-0001-title.md', '- **fix(web): title [with] brackets**\n');
  checkChangelog(root, 'docs/changelog', { write: true });
  const index = fs.readFileSync(path.join(root, 'docs/changelog/README.md'), 'utf8');
  const m = /\]\((entries\/[^)]+)\)/.exec(index);
  assert.ok(m, 'index has a recent-entry fragment link');
  assert.ok(fs.existsSync(path.join(root, 'docs/changelog', m[1])));
});
