#!/usr/bin/env node
// Computes the desktop nightly version and writes the tauri --config
// override. Nightly = next patch over src-tauri/tauri.conf.json's version
// with a -nightly.<YYYYMMDD>.<run> prerelease suffix, so a nightly always
// sorts ABOVE the last stable (4.6.0 -> 4.6.1-nightly.*) and the next
// stable sorts above every nightly of its cycle. Used by
// desktop-nightly.yml; the self-tests live in
// desktop-nightly-version.test.mjs (node --test).

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function nextPatch(version) {
  const parts = version.split('.').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n))) {
    throw new Error(`tauri.conf version must be x.y.z (got "${version}")`);
  }
  const [a, b, c] = parts;
  return `${a}.${b}.${c + 1}`;
}

export function nightlyVersion(baseVersion, date, runNumber) {
  const yyyymmdd = date.toISOString().slice(0, 10).replaceAll('-', '');
  return `${nextPatch(baseVersion)}-nightly.${yyyymmdd}.${runNumber}`;
}

export function run(root = join(dirname(fileURLToPath(import.meta.url)), '../..'), runNumber = process.env.GITHUB_RUN_NUMBER) {
  if (runNumber === undefined || runNumber === '') {
    throw new Error('run number required (arg 2 or GITHUB_RUN_NUMBER)');
  }
  const confPath = join(root, 'src-tauri', 'tauri.conf.json');
  const base = JSON.parse(readFileSync(confPath, 'utf8')).version;
  const version = nightlyVersion(base, new Date(), runNumber);
  const outPath = join(root, 'src-tauri', 'nightly-version.json');
  writeFileSync(outPath, JSON.stringify({ version }, null, 2) + '\n');
  return version;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const version = run(undefined, process.argv[2]);
  console.log(`nightly version: ${version}`);
}
