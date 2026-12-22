/**
 * MCP tool implementations (M1) — the agent-facing surface over the same
 * LocalWorkspace session the CLI uses (key custody, E2EE envelope seam,
 * verifiable property writes, freshness barrier). Native JSON arguments end
 * the shell-quoting bug class; `dry_run` on every mutating tool runs the same
 * validation with zero writes.
 */

import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { chainNodeIds } from "@notees/domain";

import type { ApiClient } from "../client.js";
import { assertObjectExists } from "../assets-lib.js";
import { CliError, EXIT } from "../exit-codes.js";
import { openLocalWorkspace, type LocalWorkspace } from "../local-workspace.js";
import { dryRunPropertySet, executeSinglePropertySet, parseSlotIndex } from "../property-write.js";

export interface McpToolResult {
  isError?: boolean;
  result?: unknown;
  error?: { code: string; message: string; exitCode: number; details?: unknown };
}

const ok = (result: unknown): McpToolResult => ({ result });
const fail = (error: unknown): McpToolResult => {
  if (error instanceof CliError) {
    const code =
      error.exitCode === EXIT.auth
        ? "auth"
        : error.exitCode === EXIT.conflict
          ? "conflict"
          : error.exitCode === EXIT.network
            ? "network"
            : error.exitCode === EXIT.usage
              ? "usage"
              : "domain";
    return { isError: true, error: { code, message: error.message, exitCode: error.exitCode, details: error.details } };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, error: { code: "internal", message, exitCode: EXIT.domain } };
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Compact row projection for budgeted listings (contentAst only on demand). */
function compactRow(row: Record<string, unknown>, full?: Record<string, unknown>): Record<string, unknown> {
  const object = (full ?? row) as Record<string, unknown>;
  return {
    id: object.id,
    title: typeof object.name === "string" ? object.name : null,
    isClass: object.isClass === true,
    isEmbedded: object.isEmbedded === true,
    parentId: typeof object.parentId === "string" ? object.parentId : null,
    classIds: Array.isArray(object.classIds) ? object.classIds : [],
    tagIds: Array.isArray(object.tagIds) ? object.tagIds : [],
    linkTarget: typeof object.linkTarget === "string" ? object.linkTarget : null,
    titleKind: object.titleKind === "link" ? "link" : "content",
    updatedAt: typeof object.updatedAt === "string" ? object.updatedAt : null,
    ...(full !== undefined && full.contentAst !== undefined ? { contentAst: full.contentAst } : {}),
  };
}

export class McpSession {
  private localPromise: Promise<LocalWorkspace> | null = null;
  private workspaceId = "";
  /** One mutating critical section at a time, in process, per session. */
  private writeChain: Promise<unknown> = Promise.resolve();
  private tempDir: string | null = null;

  constructor(
    private readonly client: ApiClient,
    private readonly statePath: string,
  ) {}

  private async local(): Promise<LocalWorkspace> {
    if (this.localPromise === null) {
      this.localPromise = (async () => {
        this.workspaceId = (await this.client.workspaceId()) ?? "00000000-0000-0000-0000-000000000000";
        // Per-process private projection: no two MCP processes (or an MCP
        // process and `notees serve`) ever share a mutable SQLite file; the
        // temp dir is removed on close. Realtime accelerates push acks.
        const mcpRoot = join(dirname(this.statePath), "mcp-stores", this.workspaceId);
        mkdirSync(mcpRoot, { recursive: true });
        this.tempDir = join(mcpRoot, `proc-${process.pid}`);
        mkdirSync(this.tempDir, { recursive: true });
        const session = await openLocalWorkspace({
          server: this.client.server,
          apiKey: this.client.apiKey,
          workspaceId: this.workspaceId,
          storeDir: this.tempDir,
          statePath: this.statePath,
          stateKey: "mcp",
        });
        try {
          session.engine.startRealtime();
        } catch {
          // Realtime unavailable — HTTP catch-up covers gaps.
        }
        return session;
      })();
    }
    return this.localPromise;
  }

  /** Serialize every mutating critical section through one promise chain. */
  private async serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(work, work);
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async close(): Promise<void> {
    try {
      if (this.localPromise !== null) {
        await (await this.localPromise).close();
      }
    } finally {
      if (this.tempDir !== null) rmSync(this.tempDir, { recursive: true, force: true });
    }
  }

  // --- reads -----------------------------------------------------------------

  async objectGet(args: unknown): Promise<McpToolResult> {
    try {
      const p = requireArgs(args, ["id"]);
      const local = await this.local();
      const live = p.live !== false;
      const verifiedAtSeq = live ? (await local.ensureFresh()).verifiedAtSeq : null;
      const body = await local.getObject(requireUuid(p.id, "id"));
      const object = body.object as Record<string, unknown>;
      return ok({
        object: p.include_content === true ? object : { ...object, ...(object.contentAst !== undefined ? { contentAst: undefined } : {}) },
        verifiedAtSeq,
        ...(object.contentAst !== undefined && p.include_content !== true ? { hasContent: true } : {}),
      });
    } catch (error) {
      return fail(error);
    }
  }

  async objectChildren(args: unknown): Promise<McpToolResult> {
    try {
      const p = requireArgs(args, ["id"]);
      const local = await this.local();
      const limit = clampLimit(p.limit, 50, 200);
      const live = p.live !== false;
      const verifiedAtSeq = live ? (await local.ensureFresh()).verifiedAtSeq : null;
      const body = local.listObjects({
        parent: requireUuid(p.id, "id"),
        limit,
        ...(typeof p.cursor === "string" ? { cursor: p.cursor } : {}),
      });
      const items: Array<Record<string, unknown>> = [];
      for (const row of body.objects) {
        if (p.include_content === true) {
          const full = (await local.getObject(String(row.id))).object as Record<string, unknown>;
          items.push(compactRow(row as unknown as Record<string, unknown>, full));
        } else {
          items.push(compactRow(row as unknown as Record<string, unknown>));
        }
      }
      return ok({ items, nextCursor: body.nextCursor, verifiedAtSeq });
    } catch (error) {
      return fail(error);
    }
  }

  async search(args: unknown): Promise<McpToolResult> {
    try {
      const p = isRecord(args) ? args : {};
      const local = await this.local();
      const limit = clampLimit(p.limit, 50, 200);
      const live = p.live !== false;
      const verifiedAtSeq = live ? (await local.ensureFresh()).verifiedAtSeq : null;
      let ids: string[];
      if (typeof p.query_ast === "object" && p.query_ast !== null) {
        const res = local.runQueryAst(p.query_ast as never) as { ids: string[] };
        ids = res.ids;
      } else {
        const queryText = typeof p.query_text === "string" ? p.query_text : typeof p.q === "string" ? p.q : undefined;
        if (queryText === undefined && p.class_ids === undefined && p.parent_id === undefined) {
          throw new CliError(EXIT.usage, "search requires query_text (plain FTS), query_ast (structured), class_ids, or parent_id");
        }
        const body = local.listObjects({
          ...(queryText !== undefined ? { q: queryText } : {}),
          ...(typeof p.parent_id === "string" ? { parent: requireUuid(p.parent_id, "parent_id") } : {}),
          limit,
          ...(typeof p.cursor === "string" ? { cursor: p.cursor } : {}),
        });
        ids = body.objects
          .filter((row) => {
            if (!Array.isArray(p.class_ids)) return true;
            const carried = Array.isArray(row.classIds) ? row.classIds : [];
            return (p.class_ids as string[]).every((id) => carried.includes(id));
          })
          .map((row) => String(row.id));
      }
      const window = ids.slice(0, limit);
      const items: Array<Record<string, unknown>> = [];
      for (const id of window) {
        try {
          const row = (await local.getObject(id)).object as Record<string, unknown>;
          items.push(p.include_content === true ? compactRow(row, row) : compactRow(row));
        } catch {
          // a row raced out of existence stays absent, like the CLI listing
        }
      }
      return ok({
        items,
        total: ids.length,
        nextCursor: ids.length > limit ? String(window[window.length - 1]) : null,
        verifiedAtSeq,
      });
    } catch (error) {
      return fail(error);
    }
  }

  // --- mutating tools (all accept dry_run) ------------------------------------

  async objectCreate(args: unknown): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, []);
        const body: Record<string, unknown> = {};
        if (typeof p.title === "string") body.contentAst = [{ type: "text", text: p.title }];
        if (Array.isArray(p.content_ast)) body.contentAst = p.content_ast;
        if (typeof p.parent_id === "string") body.parentId = requireUuid(p.parent_id, "parent_id");
        if (Array.isArray(p.class_ids)) body.classIds = p.class_ids.map((id) => requireUuid(id, "class_ids[]"));
        if (p.is_embedded === true) body.isEmbedded = true;
        if (p.is_class === true) body.isClass = true;
        if (typeof p.id === "string") body.id = requireUuid(p.id, "id");
        if (p.properties !== undefined) body.properties = p.properties;
        if (p.dry_run === true) return ok({ dry_run: true, would_change: true, body });
        const local = await this.local();
        await local.ensureFresh();
        const created = await local.createObject(body);
        return ok({ id: created.id, created: true, object: created.object });
      } catch (error) {
        return fail(error);
      }
    });
  }

  async objectFindOrCreate(args: unknown): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, ["title"]);
        const scope = Array.isArray(p.class_ids) || typeof p.parent_id === "string";
        if (!scope) {
          throw new CliError(EXIT.usage, "object.find_or_create requires a collision scope: parent_id and/or class_ids");
        }
        const title = String(p.title);
        const classIds = Array.isArray(p.class_ids) ? p.class_ids.map((id) => requireUuid(id, "class_ids[]")) : [];
        const parentId = typeof p.parent_id === "string" ? requireUuid(p.parent_id, "parent_id") : undefined;
        const local = await this.local();
        await local.ensureFresh();
        const listing = local.listObjects({
          ...(parentId !== undefined ? { parent: parentId } : {}),
          ...(classIds.length === 1 ? { class: classIds[0]! } : {}),
          limit: 10_000,
        });
        const matches = listing.objects.filter((object) => {
          if (object.name !== title) return false;
          if (classIds.length > 0) {
            const carried = Array.isArray(object.classIds) ? object.classIds : [];
            if (!classIds.every((id) => carried.includes(id))) return false;
          }
          if (parentId !== undefined && object.parentId !== parentId) return false;
          return true;
        });
        if (matches.length > 1) {
          throw new CliError(EXIT.conflict, `object.find_or_create: ${matches.length} live objects titled "${title}" in scope — refusing to pick one silently`, {
            candidates: matches.map((m) => ({ id: m.id, parentId: m.parentId ?? null, classIds: m.classIds ?? [], name: m.name ?? null })),
          });
        }
        if (matches.length === 1) return ok({ id: matches[0]!.id, created: false, object: matches[0] });
        if (p.dry_run === true) return ok({ dry_run: true, would_change: true, title, parent_id: parentId ?? null, class_ids: classIds });
        const created = await local.createObject({
          contentAst: [{ type: "text", text: title }],
          ...(parentId !== undefined ? { parentId } : {}),
          ...(classIds.length > 0 ? { classIds } : {}),
        });
        return ok({ id: created.id, created: true, object: created.object });
      } catch (error) {
        return fail(error);
      }
    });
  }

  async objectUpdate(args: unknown): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, ["id"]);
        const id = requireUuid(p.id, "id");
        const body: Record<string, unknown> = {};
        if (typeof p.title === "string") body.contentAst = [{ type: "text", text: p.title }];
        if (Array.isArray(p.content_ast)) body.contentAst = p.content_ast;
        if (p.is_embedded === true || p.is_embedded === false) body.isEmbedded = p.is_embedded;
        if (typeof p.icon === "string") body.icon = p.icon;
        if (typeof p.color === "string") body.color = p.color.toLowerCase() === "none" ? null : p.color;
        if (Object.keys(body).length === 0) throw new CliError(EXIT.usage, "object.update requires at least one of title, content_ast, is_embedded, icon, color");
        if (p.dry_run === true) return ok({ dry_run: true, would_change: true, id, body });
        const local = await this.local();
        await local.ensureFresh();
        const updated = await local.updateObject(id, body);
        return ok({ id, object: updated.object });
      } catch (error) {
        return fail(error);
      }
    });
  }

  async objectMove(args: unknown): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, ["id", "parent_id"]);
        const id = requireUuid(p.id, "id");
        const parentId = requireUuid(p.parent_id, "parent_id");
        const payload: Record<string, unknown> = { objectId: id, parentId };
        if (typeof p.after_id === "string") payload.afterId = requireUuid(p.after_id, "after_id");
        if (typeof p.before_id === "string") payload.beforeId = requireUuid(p.before_id, "before_id");
        if (p.dry_run === true) return ok({ dry_run: true, would_change: true, id, payload });
        const local = await this.local();
        await local.ensureFresh();
        await local.submit("object.move", payload, [id, parentId]);
        return ok({ moved: id, parent: parentId });
      } catch (error) {
        return fail(error);
      }
    });
  }

  async objectDelete(args: unknown): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, ["id"]);
        const id = requireUuid(p.id, "id");
        const permanent = p.permanent === true;
        if (permanent && p.confirm !== true) {
          throw new CliError(EXIT.usage, "object.delete permanent purge requires confirm: true", { id, permanent: true, confirmed: false });
        }
        if (p.dry_run === true) return ok({ dry_run: true, would_change: true, id, permanent });
        const local = await this.local();
        await local.ensureFresh();
        const result = await local.deleteObject(id, { permanent });
        return ok(result);
      } catch (error) {
        return fail(error);
      }
    });
  }

  async propertySet(args: unknown): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, ["object_id", "schema", "value"]);
        const objectId = requireUuid(p.object_id, "object_id");
        const local = await this.local();
        await local.ensureFresh();
        const schema = resolveSchema(local, String(p.schema));
        const idx = parseSlotIndex(p.idx as string | number | undefined);
        if (p.dry_run === true) {
          const validation = dryRunPropertySet(local, {
            objectId,
            schemaId: schema.id,
            schemaName: schema.name,
            detail: schema.detail,
            rawValue: p.value,
            idx,
            force: p.force === true,
            prepareValue: (detail, raw) => (detail.type === "select" || detail.type === "multi_select" ? prepareSelect(detail, raw, p.force === true) : { value: raw }),
          });
          return ok({ dry_run: true, valid: true, objectId, schemaId: schema.id, idx, value: validation.value });
        }
        const outcome = await executeSinglePropertySet(local, {
          objectId,
          schemaId: schema.id,
          schemaName: schema.name,
          detail: schema.detail,
          rawValue: p.value,
          idx,
          force: p.force === true,
          offline: false,
          prepareValue: (detail, raw) => (detail.type === "select" || detail.type === "multi_select" ? prepareSelect(detail, raw, p.force === true) : { value: raw }),
        });
        if (!outcome.ok) {
          throw new CliError(outcome.exitCode ?? EXIT.domain, outcome.error ?? "property.set failed", {
            reason: outcome.reason,
            slotValue: outcome.slotValue,
            expectedShape: schema.detail.type,
          });
        }
        return ok({ objectId, schemaId: schema.id, idx, slotValue: outcome.slotValue, applied: outcome.applied, acknowledged: outcome.acknowledged, verified: outcome.verified });
      } catch (error) {
        return fail(error);
      }
    });
  }

  async tagAssign(args: unknown, assign: boolean): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, ["object_id", "tag"]);
        const objectId = requireUuid(p.object_id, "object_id");
        const local = await this.local();
        await local.ensureFresh();
        const tag = resolveTag(local, String(p.tag));
        if (p.dry_run === true) return ok({ dry_run: true, would_change: true, object_id: objectId, tag_id: tag.id, assign });
        const result = assign ? await local.assignTag(objectId, tag.id) : await local.unassignTag(objectId, tag.id);
        return ok({ object_id: objectId, tag_id: tag.id, assigned: assign, object: result.object });
      } catch (error) {
        return fail(error);
      }
    });
  }

  async assetAttach(args: unknown, attach: boolean): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, ["asset_id", "object_id"]);
        const assetId = requireUuid(p.asset_id, "asset_id");
        const objectId = requireUuid(p.object_id, "object_id");
        const local = await this.local();
        await local.ensureFresh();
        await assertObjectExists(local, objectId);
        if (p.dry_run === true) {
          // Dry-run validates ids + target existence only; the attach
          // metadata fetch happens on the real path.
          return ok({ dry_run: true, would_change: true, assetId, objectId, attach });
        }
        if (attach) {
          const info = await this.client.getJson<{ assetId: string; hash: string; mimeType: string; size: number; originalName: string }>(
            `/api/assets/${encodeURIComponent(assetId)}/info`,
          );
          await local.submitEnvelope(await local.makeEnvelope("asset.attach", { objectId, assetId: info.assetId, hash: info.hash, mimeType: info.mimeType, size: info.size, originalName: info.originalName }, [objectId, info.assetId]));
          return ok({ assetId: info.assetId, objectId, attached: true });
        }
        await local.submitEnvelope(await local.makeEnvelope("asset.detach", { objectId, assetId }, [objectId]));
        return ok({ assetId, objectId, detached: true });
      } catch (error) {
        return fail(error);
      }
    });
  }

  async importTree(args: unknown): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, ["tree"]);
        const bodies = flattenTree(p.tree, typeof p.parent_id === "string" ? requireUuid(p.parent_id, "parent_id") : null);
        if (p.dry_run === true) {
          return ok({ dry_run: true, would_change: true, count: bodies.length, sample: bodies.slice(0, 50).map((b) => b.id).filter((id) => typeof id === "string"), truncated: bodies.length > 50 });
        }
        const local = await this.local();
        await local.ensureFresh();
        const created = await local.createObjectsAtomic(bodies);
        return ok({ created: created.length, ids: created.map((c) => c.id) });
      } catch (error) {
        return fail(error);
      }
    });
  }

  async merge(args: unknown): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, ["source", "target"]);
        const source = requireUuid(p.source, "source");
        const target = requireUuid(p.target, "target");
        const local = await this.local();
        await local.ensureFresh();
        const dryRun = p.dry_run !== false; // merge previews by default
        if (dryRun) {
          const plan = (await local.mergeObjects(source, target, { dryRun: true })) as { summary: unknown; fingerprint: string };
          return ok({ dry_run: true, source, target, summary: plan.summary, fingerprint: plan.fingerprint });
        }
        if (typeof p.expect_fingerprint !== "string") {
          throw new CliError(EXIT.usage, "merge apply requires expect_fingerprint from the dry-run preview (merge previews by default: pass dry_run: false with the fingerprint)");
        }
        const merged = (await local.mergeObjects(source, target, { dryRun: false, expectFingerprint: p.expect_fingerprint })) as { merged: boolean; targetId: string; summary: unknown };
        return ok({ merged: merged.merged, targetId: merged.targetId, summary: merged.summary });
      } catch (error) {
        return fail(error);
      }
    });
  }

  async dateEnsure(args: unknown): Promise<McpToolResult> {
    return this.serialized(async () => {
      try {
        const p = requireArgs(args, ["date"]);
        if (typeof p.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(p.date)) {
          throw new CliError(EXIT.usage, "date.ensure expects an ISO calendar date YYYY-MM-DD");
        }
        const ids = chainNodeIds(p.date);
        if (p.dry_run === true) return ok({ dry_run: true, would_change: true, yearId: ids.year, monthId: ids.month, dayId: ids.day });
        const local = await this.local();
        await local.ensureFresh();
        for (const [id, parentId, label] of [
          [ids.year, null, p.date.slice(0, 4)],
          [ids.month, ids.year, p.date.slice(0, 7)],
          [ids.day, ids.month, p.date],
        ] as const) {
          try {
            await local.getObject(id);
          } catch {
            await local.createObject({
              id,
              ...(parentId !== null ? { parentId } : {}),
              contentAst: [{ type: "text", text: label }],
            });
          }
        }
        return ok({ yearId: ids.year, monthId: ids.month, dayId: ids.day });
      } catch (error) {
        return fail(error);
      }
    });
  }
}

// --- helpers -------------------------------------------------------------------

function requireArgs(args: unknown, required: string[]): Record<string, unknown> {
  if (!isRecord(args)) throw new CliError(EXIT.usage, "tool arguments must be a JSON object");
  for (const key of required) {
    if (args[key] === undefined) throw new CliError(EXIT.usage, `missing required argument "${key}"`);
  }
  return args;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new CliError(EXIT.usage, `${field} expects a UUID (got ${JSON.stringify(value)})`);
  }
  return value;
}

function clampLimit(value: unknown, defaultLimit: number, max: number): number {
  if (value === undefined) return defaultLimit;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1) throw new CliError(EXIT.usage, `limit must be an integer 1..${max}`);
  return Math.min(n, max);
}

function resolveSchema(local: LocalWorkspace, ref: string): { id: string; name: string; detail: { id: string; name: string; type: string; options: Array<{ id: string; label: string }> | null } } {
  const rows = local.listPropertySchemas().propertySchemas as Array<{ id: string; name: string; type: string; options: Array<{ id: string; label: string }> | null }>;
  const match = UUID_PATTERN.test(ref) ? rows.find((r) => r.id === ref) : rows.filter((r) => r.name.toLowerCase() === ref.trim().toLowerCase());
  const found = Array.isArray(match) ? match : match !== undefined ? [match] : [];
  if (found.length === 0) throw new CliError(EXIT.usage, `no property schema named "${ref}" (pass a schema id or one of the listed names)`);
  if (found.length > 1) throw new CliError(EXIT.usage, `property schema name "${ref}" is ambiguous — pass a schema id`);
  const schema = found[0]!;
  return { id: schema.id, name: schema.name, detail: { id: schema.id, name: schema.name, type: schema.type, options: schema.options ?? null } };
}

function prepareSelect(
  detail: { name: string; type: string; options?: Array<{ id: string; label: string }> | null },
  raw: unknown,
  force: boolean,
): { value: unknown } {
  const options = detail.options ?? [];
  const resolveOne = (element: unknown): string => {
    if (typeof element !== "string" || element.length === 0) {
      throw new CliError(EXIT.usage, `${detail.name}: select values are option ids or option labels`);
    }
    if (options.some((o) => o.id === element)) return element;
    const byLabel = options.filter((o) => o.label.toLowerCase() === element.toLowerCase());
    if (byLabel.length === 1) return byLabel[0]!.id;
    if (force) return element;
    throw new CliError(EXIT.usage, `${detail.name}: "${element}" matches no stored option — pass an option id/label or force: true`);
  };
  if (detail.type === "multi_select") {
    if (!Array.isArray(raw)) throw new CliError(EXIT.usage, `${detail.name}: multi_select values are a JSON array of option ids or labels`);
    return { value: raw.map(resolveOne) };
  }
  return { value: resolveOne(raw) };
}

function resolveTag(local: LocalWorkspace, ref: string): { id: string } {
  const rows = (local.listObjects({ isClass: true, limit: 10_000 }).objects as Array<{ id: string; name?: string | null }>);
  const byId = rows.filter((r) => r.id === ref);
  if (byId.length === 1) return { id: byId[0]!.id };
  const byName = rows.filter((r) => typeof r.name === "string" && r.name.toLowerCase() === ref.trim().toLowerCase());
  if (byName.length === 1) return { id: byName[0]!.id };
  throw new CliError(EXIT.usage, byName.length > 1 ? `tag name "${ref}" is ambiguous — pass the tag node id` : `no tag named or id'd "${ref}"`);
}

function flattenTree(node: unknown, parentId: string | null | undefined, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (!isRecord(node)) throw new CliError(EXIT.usage, "import.tree expects a nested tree object");
  const body: Record<string, unknown> = {};
  if (typeof node.title === "string") body.contentAst = [{ type: "text", text: node.title }];
  if (typeof node.id === "string") body.id = requireUuid(node.id, "tree node id");
  if (parentId !== null) body.parentId = parentId;
  if (Array.isArray(node.class_ids)) body.classIds = node.class_ids;
  if (node.properties !== undefined) body.properties = node.properties;
  out.push(body);
  if (node.children !== undefined) {
    if (!Array.isArray(node.children)) throw new CliError(EXIT.usage, "tree children must be an array");
    // Children address their parent by the parent's explicit id — require it.
    const childParent = typeof node.id === "string" ? (body.id as string) : null;
    if (node.children.length > 0 && childParent === null) {
      throw new CliError(EXIT.usage, "import.tree: a node with children needs an explicit id so children can address it");
    }
    for (const child of node.children) flattenTree(child, childParent, out);
  }
  return out;
}

