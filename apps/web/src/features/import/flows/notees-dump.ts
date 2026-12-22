/**
 * notees-dump flow — a Notees JSON export (a `.json` archive or a zip with
 * `dump.json` + optional `assets/`) is validated, replayed against a scratch
 * client-side store, and authored into a NEW keyed workspace as sealed
 * envelopes through a side `WorkspaceClient` (the zero-knowledge server
 * never installs plaintext images — `mode=import` is retired).
 *
 * The zip's asset BYTES are not restorable through the envelope replay (CAS
 * bytes travel the asset endpoints, and re-keying them to their original ids
 * is not supported) — bundled assets are counted and reported, never faked.
 *
 * composeDumpEnvelopes is pure (assertable without a store); the scratch
 * validation + keyed write need a server and an unlocked master key, and
 * fail loud otherwise.
 */

import { unzipSync } from "fflate";
import initSqlJs from "sql.js";
import sqlWasmUrl from "sql.js/dist/sql-wasm.wasm?url";

import {
  JSON_ARCHIVE_FORMAT,
  type JsonArchive,
  type JsonArchiveNode,
} from "@notees/export/json-archive";
import type { Envelope } from "@notees/protocol";
import { newEnvelope } from "@notees/protocol";
import { Store } from "@notees/store";
import { sqljsBackend } from "@notees/store/sqljs";

import { createWorkspace } from "@/core/auth-api.js";
import { currentMasterKey, ensureWorkspaceKey, keyBundleForCreate } from "@/core/crypto-custody.js";
import { WorkspaceClient } from "@/core/workspace-client/index.js";

export interface NoteesDumpArchive {
  archive: JsonArchive;
  /** Assets bundled in a zip — counted for the report, bytes not restored. */
  assetCount: number;
}

const MAX_ARCHIVE_VERSION = 2;

function decodeJson(text: string): JsonArchive {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `The file is not a valid Notees export: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const archive = parsed as Partial<JsonArchive>;
  if (archive.format !== JSON_ARCHIVE_FORMAT || !Array.isArray(archive.nodes)) {
    throw new Error("The file is not a Notees workspace export (notees-json-archive)");
  }
  if (typeof archive.version !== "number" || archive.version > MAX_ARCHIVE_VERSION) {
    throw new Error(
      `The export's archive version ${String(archive.version)} is newer than this app supports`,
    );
  }
  return archive as JsonArchive;
}

/**
 * Extract + validate the picked dump. A zip must carry `dump.json` at its
 * root plus optional `assets/` entries; path-traversal names are rejected
 * outright (fail loud, never guess).
 */
export function parseNoteesDump(fileName: string, bytes: Uint8Array): NoteesDumpArchive {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".zip")) {
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(bytes);
    } catch (error) {
      throw new Error(
        `The zip could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const name of Object.keys(entries)) {
      if (name.startsWith("/") || name.split("/").some((part) => part === "..")) {
        throw new Error(`The zip contains an unsafe path ("${name}") — refusing to import it`);
      }
    }
    const dumpEntry =
      entries["dump.json"] ??
      Object.entries(entries).find(([name]) => name.endsWith("/dump.json"))?.[1];
    if (dumpEntry === undefined) {
      throw new Error('The zip has no "dump.json" at its root — not a Notees dump');
    }
    const assetCount = Object.keys(entries).filter((name) =>
      name.startsWith("assets/") || name.includes("/assets/"),
    ).length;
    return {
      archive: decodeJson(new TextDecoder().decode(dumpEntry)),
      assetCount,
    };
  }
  if (lower.endsWith(".json")) {
    return { archive: decodeJson(new TextDecoder().decode(bytes)), assetCount: 0 };
  }
  throw new Error(`Unsupported file type — pick a .json or .zip export ("${fileName}")`);
}

// --- the envelope replay -----------------------------------------------------

export interface DumpEnvelopeContext {
  workspaceId: string;
  actorId: string;
  deviceId: string;
  /** Envelope clocks derive from this base, +1 ms per envelope (deterministic order). */
  basePhysical: number;
}

/**
 * The archive replayed as envelope-v3 ops over a fresh store: schemas
 * first, classes, then nodes ordered parent-before-child with sibling
 * afterId chaining from the archive's `children` lists, then the wire node
 * fields (cover/banner/alias) and the authored property values.
 */
export function composeDumpEnvelopes(
  archive: JsonArchive,
  ctx: DumpEnvelopeContext,
): Envelope[] {
  const envelopes: Envelope[] = [];
  let clock = ctx.basePhysical;
  const stamp = (): { physical: number; logical: number } => {
    clock += 1;
    return { physical: clock, logical: 0 };
  };
  const emit = (opType: string, payload: Record<string, unknown>, affected: string[]): void => {
    envelopes.push(
      newEnvelope({
        workspaceId: ctx.workspaceId,
        actorId: ctx.actorId,
        deviceId: ctx.deviceId,
        hlc: stamp(),
        timestamp: new Date(clock).toISOString(),
        affectedNodeIds: affected,
        opType,
        payload,
      }),
    );
  };

  const byId = new Map(archive.nodes.map((node) => [node.id, node]));

  // 1. Property schemas (distinct ids across the archive's authored values).
  const seenSchema = new Set<string>();
  for (const node of archive.nodes) {
    for (const prop of node.properties) {
      if (seenSchema.has(prop.schemaId)) continue;
      seenSchema.add(prop.schemaId);
      emit(
        "propertySchema.create",
        {
          propertySchemaId: prop.schemaId,
          name: prop.schemaName,
          ...(prop.schemaType !== undefined ? { type: prop.schemaType } : { type: "text" }),
          ...(prop.schemaOptions !== undefined
            ? { options: prop.schemaOptions.map((option) => ({ id: option.id, label: option.label })) }
            : {}),
        },
        [],
      );
    }
  }

  // 2. Classes, then content nodes parent-before-child.
  const classes = archive.nodes.filter((node) => node.isClass);
  const content = archive.nodes.filter((node) => !node.isClass);
  for (const cls of classes) {
    emit(
      "class.create",
      { classId: cls.id, contentAst: cls.contentAst },
      [cls.id],
    );
  }

  const depthOf = (node: JsonArchiveNode, guard: Set<string>): number => {
    if (node.parentId === null || !byId.has(node.parentId) || guard.has(node.id)) return 0;
    guard.add(node.id);
    return 1 + depthOf(byId.get(node.parentId)!, guard);
  };
  const ordered = [...content].sort((a, b) => depthOf(a, new Set()) - depthOf(b, new Set()));

  // Sibling order: the archive's children lists anchor afterId chains; a
  // node missing from its parent's list appends after the known ones.
  const afterIdOf = new Map<string, string | undefined>();
  for (const node of archive.nodes) {
    const kids = node.children.filter((id) => byId.has(id));
    for (let i = 1; i < kids.length; i++) afterIdOf.set(kids[i]!, kids[i - 1]!);
  }

  for (const node of ordered) {
    const classIds = node.classIds.filter((id) => classes.some((cls) => cls.id === id));
    emit(
      "object.create",
      {
        objectId: node.id,
        isEmbedded: node.isEmbedded,
        ...(node.parentId !== null && byId.has(node.parentId) ? { parentId: node.parentId } : {}),
        contentAst: node.contentAst,
        classIds,
        ...(afterIdOf.has(node.id) ? { afterId: afterIdOf.get(node.id) } : {}),
      },
      [node.id],
    );
    if (node.coverAssetId !== null || node.bannerAssetId !== null || node.aliasedNodeId !== null) {
      emit(
        "object.update",
        {
          objectId: node.id,
          ...(node.coverAssetId !== null ? { coverAssetId: node.coverAssetId } : {}),
          ...(node.bannerAssetId !== null ? { bannerAssetId: node.bannerAssetId } : {}),
          ...(node.aliasedNodeId !== null ? { aliasedNodeId: node.aliasedNodeId } : {}),
        },
        [node.id],
      );
    }
    for (const prop of node.properties) {
      emit(
        "property.set",
        {
          objectId: node.id,
          propertySchemaId: prop.schemaId,
          value: prop.value,
          idx: 0,
          ...(prop.metadata !== undefined ? { metadata: prop.metadata } : {}),
        },
        [node.id],
      );
    }
  }
  return envelopes;
}

// --- the server install --------------------------------------------------------

export interface NoteesDumpResult {
  workspaceId: string;
  name: string;
  nodeCount: number;
  assetCount: number;
  /** Property values that failed validation during the rebuild — skipped, listed. */
  skippedValues: string[];
}

export interface ImportNoteesDumpOptions {
  serverUrl: string;
  credential: string;
  name: string;
  fileName: string;
  bytes: Uint8Array;
}

// Fallback actor when /api/auth/me is unreachable after workspace creation.
const DUMP_IMPORT_ACTOR = "00000000-0000-7000-8000-0000000000d2";

/**
 * Validate → create the keyed workspace → replay + validate the archive in a
 * scratch store → author the envelopes through a keyed side WorkspaceClient
 * (sealed at push). Requires the sync server and an unlocked master key;
 * every failure is loud.
 */
export async function importNoteesDump(
  options: ImportNoteesDumpOptions,
): Promise<NoteesDumpResult> {
  const { archive, assetCount } = parseNoteesDump(options.fileName, options.bytes);
  const baseUrl = options.serverUrl.replace(/\/$/, "");
  const master = currentMasterKey();
  if (master === null) {
    throw new Error("Importing a Notees dump requires an unlocked master key (sign in with email + password)");
  }

  const bundle = await keyBundleForCreate();
  const { id: workspaceId } = await createWorkspace(
    baseUrl,
    options.credential,
    options.name,
    bundle?.wrappedKey,
  );
  const workspaceKey = await ensureWorkspaceKey(baseUrl, options.credential, workspaceId, master);

  let actorId = DUMP_IMPORT_ACTOR;
  try {
    const me = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { authorization: `Bearer ${options.credential}` },
    });
    if (me.ok) {
      const body = (await me.json()) as { id?: string; user?: { id?: string } };
      actorId = body.user?.id ?? body.id ?? actorId;
    }
  } catch {
    // Attribution fallback only — the import itself proceeds.
  }

  const envelopes = composeDumpEnvelopes(archive, {
    workspaceId,
    actorId,
    deviceId: `import-${crypto.randomUUID()}`,
    basePhysical: Date.now() - envelopesCount(archive),
  });

  // Scratch-validate first: a value that no longer validates against the
  // re-authored schema skips loudly; any structural failure aborts before
  // the first write leaves the device.
  const SQL = await initSqlJs({ locateFile: () => sqlWasmUrl });
  const scratch = new Store(sqljsBackend(SQL));
  const skippedValues: string[] = [];
  const valid: Envelope[] = [];
  try {
    for (const envelope of envelopes) {
      try {
        scratch.apply(envelope);
        valid.push(envelope);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (envelope.opType === "property.set") {
          skippedValues.push(
            `${String((envelope.payload as { objectId?: string }).objectId ?? "?")}: ${message}`,
          );
          continue;
        }
        throw new Error(`Failed to rebuild the export: ${message}`);
      }
    }
  } finally {
    scratch.close();
  }

  const side = await WorkspaceClient.createHttp({
    serverUrl: baseUrl,
    apiKey: options.credential,
    workspaceId,
    workspaceKey,
    sqlJsConfig: { locateFile: () => sqlWasmUrl },
  });
  try {
    await side.bootstrapWorkspace(workspaceId);
    const chunkSize = 200;
    for (let start = 0; start < valid.length; start += chunkSize) {
      for (const envelope of valid.slice(start, start + chunkSize)) {
        side.submitEnvelope(envelope);
      }
      await side.push();
    }
  } finally {
    side.close();
  }

  return {
    workspaceId,
    name: options.name,
    nodeCount: archive.nodes.length,
    assetCount,
    skippedValues,
  };
}

/** Rough envelope-count estimate so the clock base stays positive and ordered. */
function envelopesCount(archive: JsonArchive): number {
  return (
    64 +
    archive.nodes.length * 4 +
    archive.nodes.reduce((sum, node) => sum + node.properties.length, 2)
  );
}
