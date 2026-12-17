import { readFileSync } from "node:fs";

import { contentAstSchema } from "@notees/protocol";

import { CliError, EXIT } from "./exit-codes.js";
import type { LocalWorkspace } from "./local-workspace.js";
import { readStdin } from "./util.js";
import { uuidv7 } from "./uuid.js";

const NODE_KEYS = new Set(["id", "name", "contentAst", "isEmbedded", "classIds", "properties", "children"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TreeImportNode {
  path: string;
  parentIndex: number | null;
  body: Record<string, unknown>;
  explicitId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a tree-import document up front (before any write): a node or an
 * array of nodes, each carrying `name` or `contentAst` (validated against the
 * content grammar), an optional UUID `id` (unique across the file), optional
 * `isEmbedded` / `classIds` / `properties`, and nested `children`.
 */
export function parseTreeDocument(raw: unknown, what: string): TreeImportNode[] {
  const roots = Array.isArray(raw) ? raw : [raw];
  if (roots.length === 0) throw new CliError(EXIT.usage, `${what}: expected at least one node`);
  const seenIds = new Map<string, string>();
  const nodes: TreeImportNode[] = [];

  const visit = (value: unknown, parentIndex: number | null, trail: string): void => {
    if (!isRecord(value)) throw new CliError(EXIT.usage, `${trail}: node must be a JSON object`);
    for (const key of Object.keys(value)) {
      if (!NODE_KEYS.has(key)) {
        throw new CliError(EXIT.usage, `${trail}: unknown key "${key}" (expected id, name, contentAst, isEmbedded, classIds, properties, children)`);
      }
    }
    if (value.name !== undefined && typeof value.name !== "string") {
      throw new CliError(EXIT.usage, `${trail}: "name" must be a string`);
    }
    if (value.contentAst !== undefined) {
      const parsed = contentAstSchema.safeParse(value.contentAst);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const at = issue !== undefined && issue.path.length > 0 ? ` at token ${issue.path.join(".")}` : "";
        throw new CliError(EXIT.usage, `${trail}${at}: invalid contentAst (${issue?.message ?? "shape mismatch"})`);
      }
    }
    if (value.name !== undefined && value.contentAst !== undefined) {
      throw new CliError(EXIT.usage, `${trail}: "name" and "contentAst" are mutually exclusive`);
    }
    if (value.isEmbedded !== undefined && typeof value.isEmbedded !== "boolean") {
      throw new CliError(EXIT.usage, `${trail}: "isEmbedded" must be a boolean`);
    }
    if (value.classIds !== undefined) {
      if (!Array.isArray(value.classIds) || value.classIds.some((id) => typeof id !== "string" || !UUID_PATTERN.test(id))) {
        throw new CliError(EXIT.usage, `${trail}: "classIds" must be an array of class UUIDs`);
      }
    }
    if (value.properties !== undefined && !isRecord(value.properties)) {
      throw new CliError(EXIT.usage, `${trail}: "properties" must be an object of schema id/name → value`);
    }
    let explicitId: string | undefined;
    if (value.id !== undefined) {
      if (typeof value.id !== "string" || !UUID_PATTERN.test(value.id)) {
        throw new CliError(EXIT.usage, `${trail}: "id" must be a UUID`);
      }
      const prior = seenIds.get(value.id.toLowerCase());
      if (prior !== undefined) {
        throw new CliError(EXIT.usage, `${trail}: duplicate id ${value.id} (already used at ${prior})`);
      }
      seenIds.set(value.id.toLowerCase(), trail);
      explicitId = value.id;
    }
    if (Object.keys(value).length === 0) {
      throw new CliError(EXIT.usage, `${trail}: empty node — give it a name or contentAst`);
    }

    const label =
      typeof value.name === "string" && value.name.trim().length > 0
        ? value.name.trim().replace(/\s+/g, " ").slice(0, 60)
        : "(rich content)";
    const parentPath = parentIndex === null ? "" : `${nodes[parentIndex]!.path} / `;
    const index = nodes.length;
    nodes.push({
      path: `${parentPath}${label}`,
      parentIndex,
      ...(explicitId !== undefined ? { explicitId } : {}),
      body: {
        ...(explicitId !== undefined ? { id: explicitId } : {}),
        ...(value.name !== undefined ? { name: value.name } : {}),
        ...(value.contentAst !== undefined ? { contentAst: value.contentAst } : {}),
        ...(value.isEmbedded !== undefined ? { isEmbedded: value.isEmbedded } : {}),
        ...(value.classIds !== undefined ? { classIds: value.classIds } : {}),
        ...(value.properties !== undefined ? { properties: value.properties } : {}),
      },
    });

    if (value.children !== undefined) {
      if (!Array.isArray(value.children)) throw new CliError(EXIT.usage, `${trail}: "children" must be an array`);
      value.children.forEach((child, childIndex) => visit(child, index, `${trail}.children[${childIndex}]`));
    }
  };

  roots.forEach((root, index) => visit(root, null, Array.isArray(raw) ? `[${index}]` : "root"));
  return nodes;
}

export interface TreeImportOptions {
  file: string;
  parent?: string;
  dryRun?: boolean;
  skipExisting?: boolean;
}

export interface TreeImportReport {
  dryRun: boolean;
  parentId: string | null;
  created: number;
  existing: number;
  rootIds: string[];
  ids: string[];
  nodes: Array<{ index: number; parentIndex: number | null; id: string; path: string; parentId: string | null; existing: boolean }>;
}

/** `notees import tree --file tree.json [--parent <id>]` — one atomic op transaction. */
export async function runTreeImport(
  local: LocalWorkspace,
  io: { stdin?: NodeJS.ReadableStream | undefined; stderr: { write(chunk: string): unknown } },
  options: TreeImportOptions,
): Promise<TreeImportReport> {
  const rawText = options.file === "-" ? await readStdin(io) : readFileSyncOrUsage(options.file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new CliError(EXIT.usage, `${options.file}: not valid JSON`);
  }

  const nodes = parseTreeDocument(parsed, options.file);
  if (options.parent !== undefined && !local.hasObject(options.parent)) {
    throw new CliError(EXIT.domain, `parent object ${options.parent} does not exist`);
  }

  const bodies: Record<string, unknown>[] = [];
  const planned: TreeImportReport["nodes"] = [];
  const resolvedIds: string[] = [];
  let existingCount = 0;

  for (const [index, entry] of nodes.entries()) {
    const parentId =
      entry.parentIndex === null ? (options.parent ?? null) : resolvedIds[entry.parentIndex]!;
    const existing = entry.explicitId !== undefined && local.hasObject(entry.explicitId);
    if (existing && options.skipExisting !== true) {
      throw new CliError(
        EXIT.conflict,
        `object ${entry.explicitId} already exists (${entry.path}) — pass --skip-existing to reuse deterministic ids`,
      );
    }
    const id = entry.explicitId ?? uuidv7();
    if (existing) {
      existingCount += 1;
    } else {
      bodies.push({ ...entry.body, id, ...(parentId !== null ? { parentId } : {}) });
    }
    resolvedIds.push(id);
    planned.push({ index, parentIndex: entry.parentIndex, id, path: entry.path, parentId, existing });
  }

  const dryRun = options.dryRun === true;
  if (!dryRun && bodies.length > 0) {
    await local.createObjectsAtomic(bodies);
  }

  const ids = planned.map((entry) => entry.id);
  const rootIds = planned.filter((entry) => entry.parentIndex === null).map((entry) => entry.id);
  for (const entry of planned) {
    io.stderr.write(`${JSON.stringify({ event: entry.existing ? "existing" : dryRun ? "planned" : "created", ...entry })}\n`);
  }

  return {
    dryRun,
    parentId: options.parent ?? null,
    created: bodies.length,
    existing: existingCount,
    rootIds,
    ids,
    nodes: planned,
  };
}

function readFileSyncOrUsage(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new CliError(EXIT.usage, `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
