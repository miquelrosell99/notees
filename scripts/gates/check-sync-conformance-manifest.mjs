#!/usr/bin/env node
/**
 * Verifies `packages/protocol/conformance/sync/manifest.json` pins every vector
 * file by sha256, every vector file is listed exactly once, ids are unique,
 * and sibling groups carry identical `expected` blocks. Both language runners
 * also check this in-process; CI runs this script as a fast standalone gate.
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const dir = join(root, "packages/protocol/conformance/sync");
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

if (manifest.vectorVersion !== 1) {
  throw new Error(`unsupported vectorVersion: ${manifest.vectorVersion}`);
}
if (!Array.isArray(manifest.vectors) || manifest.count !== manifest.vectors.length) {
  throw new Error("manifest count does not match vectors list length");
}

const jsonFiles = readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "manifest.json");
if (jsonFiles.length !== manifest.count) {
  throw new Error(`manifest lists ${manifest.count} vectors but directory has ${jsonFiles.length} vector files`);
}

const ids = new Set();
const files = new Set();
const groups = new Map();

for (const entry of manifest.vectors) {
  if (ids.has(entry.id)) throw new Error(`duplicate vector id: ${entry.id}`);
  if (files.has(entry.file)) throw new Error(`duplicate vector file: ${entry.file}`);
  ids.add(entry.id);
  files.add(entry.file);

  const bytes = readFileSync(join(dir, entry.file));
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== entry.sha256) {
    throw new Error(`sha256 mismatch for ${entry.file}: manifest ${entry.sha256}, actual ${digest}`);
  }
  const vec = JSON.parse(bytes.toString("utf8"));
  if (vec.vectorVersion !== 1 || vec.id !== entry.id) {
    throw new Error(`vector header/id mismatch in ${entry.file}`);
  }
  if (vec.siblingGroup) {
    const prev = groups.get(vec.siblingGroup);
    const encoded = JSON.stringify(vec.expected);
    if (prev !== undefined && prev !== encoded) {
      throw new Error(`sibling group ${vec.siblingGroup} has non-identical expected blocks (${entry.file})`);
    }
    groups.set(vec.siblingGroup, encoded);
  }
}

for (const file of jsonFiles) {
  if (!files.has(file)) throw new Error(`unlisted vector file in corpus: ${file}`);
}

console.log(`sync conformance manifest OK: ${manifest.count} vectors verified`);
