/**
 * Capture endpoint (the Firefox connector's direct-REST transport):
 * POST /api/capture/web-page — stamps object.create (class web_page) +
 * property.set (url, accessDate) + a note child block + (readlater)
 * collection.member.add envelopes through the one write path. The accessDate
 * value links today's deterministic date-chain day node, so the route
 * ensures the chain (year → month → day) first. Session Bearer or a
 * capture.write-scoped API key; E2EE workspaces are rejected (409
 * e2ee_required — no plaintext channel into encrypted stores); the
 * readItLater feature row gates the route (403 feature_disabled).
 */

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { uuidv7 } from "uuidv7";

import {
  chainNodeIds,
  dateNodeLabel,
  parseIsoDate,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_UUIDS,
} from "@notees/domain";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import {
  normalizeIdentifier,
  resolveSourceMetadata,
  type SourceMetadataRecord,
} from "./resolve-source.js";
import { workspaceFor } from "./routes-objects.js";
import type { Store } from "@notees/store";

export const captureBodySchema = z
  .object({
    url: z
      .string()
      .url()
      .max(2048)
      .refine((u) => {
        try {
          const protocol = new URL(u).protocol;
          return protocol === "http:" || protocol === "https:";
        } catch {
          return false;
        }
      }, "url must be http or https"),
    title: z.string().trim().min(1).max(500),
    mode: z.enum(["source", "readlater"]),
    identifiers: z
      .object({
        doi: z.string().trim().min(1).max(255).optional(),
        isbn: z.string().trim().min(1).max(32).optional(),
      })
      .strict()
      .optional(),
    note: z.string().trim().max(10_000).optional(),
  })
  .strict();

/**
 * Best-effort resolver enrichment for a captured page: the raw identifiers
 * are stamped regardless (the capture is the artifact); a successful
 * resolveSourceMetadata fills authors/publicationDate/publisher/doi. A
 * resolver miss/failure (404/502/disabled) DEGRADES to the unresolved
 * capture — the URL capture is never held hostage by Crossref/OpenLibrary.
 * publicationDate is a datetime schema: the year links the deterministic
 * date-chain YEAR node (ensured through the same write path — the store
 * fails loud on a ref to a missing node), never a bare year string.
 */
async function stampResolvedFields(
  ctx: ServerContext,
  workspaceId: string,
  objectId: string,
  identifiers: { doi?: string | undefined; isbn?: string | undefined },
): Promise<void> {
  const setProp = (propertySchemaId: string, value: unknown, elementId?: string) =>
    ctx.submit({
      workspaceId,
      opType: "property.set",
      payload: { objectId, propertySchemaId, value, ...(elementId ? { elementId } : {}) },
      affectedNodeIds: [objectId],
      client: "capture",
    });
  // The raw identifiers are stamped regardless — the intent stays visible.
  if (identifiers.doi !== undefined) {
    await setProp(SYSTEM_PROPERTY_UUIDS.doi, normalizeIdentifier("doi", identifiers.doi));
  }
  if (identifiers.isbn !== undefined) {
    await setProp(SYSTEM_PROPERTY_UUIDS.isbn, normalizeIdentifier("isbn", identifiers.isbn));
  }
  const params = identifiers.doi !== undefined ? { doi: identifiers.doi } : { isbn: identifiers.isbn! };
  let record: SourceMetadataRecord;
  try {
    record = await resolveSourceMetadata(ctx, workspaceId, params);
  } catch {
    return;
  }
  for (const author of record.authors) {
    await setProp(SYSTEM_PROPERTY_UUIDS.authors, author, uuidv7());
  }
  if (record.year !== undefined) {
    const yearIso = `${record.year}-01-01`;
    const yearId = chainNodeIds(yearIso).year;
    const store = await ctx.workspaces.storeFor(workspaceId);
    const yearExists = store.database.prepare("SELECT 1 FROM node WHERE id = ?").get(yearId) !== undefined;
    if (!yearExists) {
      await ctx.submit({
        workspaceId,
        opType: "object.create",
        payload: {
          objectId: yearId,
          parentId: null,
          isEmbedded: false,
          classIds: [SYSTEM_CLASS_UUIDS.year],
          contentAst: [{ type: "text", text: dateNodeLabel(parseIsoDate(yearIso), "year") }],
        },
        affectedNodeIds: [yearId],
        client: "capture",
      });
    }
    await setProp(SYSTEM_PROPERTY_UUIDS.publicationDate, { nodeId: yearId });
  }
  if (record.publisher !== undefined) {
    await setProp(SYSTEM_PROPERTY_UUIDS.publisher, record.publisher);
  }
  if (record.doi !== undefined) {
    await setProp(SYSTEM_PROPERTY_UUIDS.doi, normalizeIdentifier("doi", record.doi));
  }
}

/**
 * Idempotency lookup: an active web_page node in this workspace already
 * carrying this URL (property_value.value is JSON-encoded by the applier, so
 * the equality bind is the encoded string). Re-capture returns the existing
 * node instead of stamping a duplicate.
 */
function findWebPageByUrl(store: Store, workspaceId: string, url: string): string | undefined {
  const row = store.database
    .prepare(
      `SELECT n.id AS id FROM node n
         JOIN class_member_set m ON m.node_id = n.id AND m.present = 1
         JOIN property_value v ON v.node_id = n.id AND v.property_schema_id = ?
       WHERE n.workspace_id = ? AND n.is_class = 0 AND n.is_active = 1
         AND m.class_id = ? AND v.value = ?
       LIMIT 1`,
    )
    .get(SYSTEM_PROPERTY_UUIDS.url, workspaceId, SYSTEM_CLASS_UUIDS.web_page, JSON.stringify(url)) as
    | { id: string }
    | undefined;
  return row?.id;
}

function isCollectionMember(store: Store, collectionId: string, objectId: string): boolean {
  const row = store.database
    .prepare("SELECT present FROM collection_member WHERE collection_id = ? AND object_id = ?")
    .get(collectionId, objectId) as { present: number } | undefined;
  return row?.present === 1;
}

/**
 * The read-later inbox collection is a plain node (collections ARE nodes — no
 * collection.create op); the remembered id is server-local relay bookkeeping
 * (auth.ts), so the create is stamped once per workspace. The remembered id
 * is NOT authoritative for liveness: the node can be trashed (or the
 * workspace rebuilt from the log with a fresh store), so every capture
 * verifies it is still an active node and otherwise reconciles: re-bind to a
 * live "Read later" collection by name if one exists, create a fresh one
 * otherwise. Without this a trashed inbox would swallow every readlater
 * capture silently (the member add lands on an inactive node — the fail-loud
 * law).
 */
async function ensureReadLaterCollection(ctx: ServerContext, workspaceId: string): Promise<string> {
  const store = await ctx.workspaces.storeFor(workspaceId);
  const remembered = ctx.auth.getReadLaterCollectionId(workspaceId);
  if (remembered !== undefined) {
    const alive =
      store.database.prepare("SELECT 1 FROM node WHERE id = ? AND is_active = 1").get(remembered) !==
      undefined;
    if (alive) {
      return remembered;
    }
  }
  // The title IS the content (title-is-content): the by-name lookup binds
  // the flattened contentAst JSON, the same encoded-equality precedent as
  // findWebPageByUrl.
  const byName = store.database
    .prepare(
      `SELECT n.id AS id FROM node n
         JOIN class_member_set m ON m.node_id = n.id AND m.present = 1
       WHERE n.workspace_id = ? AND n.is_class = 0 AND n.is_active = 1
         AND m.class_id = ? AND n.content = ?
       LIMIT 1`,
    )
    .get(
      workspaceId,
      SYSTEM_CLASS_UUIDS.collection,
      JSON.stringify([{ type: "text", text: "Read later" }]),
    ) as { id: string } | undefined;
  if (byName !== undefined) {
    ctx.auth.setReadLaterCollectionId(workspaceId, byName.id);
    return byName.id;
  }
  const collectionId = uuidv7();
  await ctx.submit({
    workspaceId,
    opType: "object.create",
    payload: {
      objectId: collectionId,
      classIds: [SYSTEM_CLASS_UUIDS.collection],
      contentAst: [{ type: "text", text: "Read later" }],
      isEmbedded: false,
    },
    affectedNodeIds: [collectionId],
    client: "capture",
  });
  ctx.auth.setReadLaterCollectionId(workspaceId, collectionId);
  return collectionId;
}

export function registerCaptureRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/capture/web-page", async (request, reply) => {
    const parsed = captureBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new AppError(
        422,
        "validation_failed",
        parsed.error.issues[0]?.message ?? "invalid capture body",
      );
    }
    const workspaceId = workspaceFor(ctx, request);
    // The readItLater feature row gates the endpoint (F2: an absent row is
    // enabled); a disabled row loses to validation but wins over E2EE.
    const featureStore = await ctx.workspaces.storeFor(workspaceId);
    const featureRow = featureStore.getFeatureRow(workspaceId, "readItLater");
    if (featureRow !== undefined && !featureRow.enabled) {
      throw new AppError(
        403,
        "feature_disabled",
        "the workspace's readItLater feature is disabled",
      );
    }
    // UNCONDITIONAL — every workspace is client-encrypted (E2EE is the only
    // mode): the server holds no plaintext channel into encrypted stores,
    // so capture is rejected before any store lookup or stamping (the
    // client captures through the tab relay instead).
    void reply;
    throw new AppError(
      409,
      "e2ee_required",
      "workspace is end-to-end encrypted — capture through an open Notees client (tab relay)",
    );
  });
}
