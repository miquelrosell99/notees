/**
 * Verifiable `object property set` and `property set --batch` orchestration.
 *
 * A property set only reports online success when:
 *   1. local apply did not LWW-drop into a mismatched value;
 *   2. slot read-back from the local projection equals the normalized value;
 *   3. the relay acknowledged the envelope (online mode; `--offline` explicitly
 *      selects durable local queueing with `acknowledged: false, verified: "local"`).
 *
 * Positional `idx` is an LWW OVERWRITE of that slot, not an append. Prefer
 * `elementId` for element-targeted updates in concurrent multi-value workflows.
 *
 * Batch failure model (pinned):
 * - Structural / strict-`idx` input pre-validation errors exit 2 BEFORE ANY
 *   write in BOTH default and `--atomic` modes (zero writes, `failUsage`).
 * - Semantic pre-validation errors (unknown/ambiguous schema name, missing
 *   schema/node, select resolution, pure value-shape/scope failure):
 *   - default per-item mode collects `failures`/`results` for invalid items,
 *     enqueues valid items in input causal order, pushes ONCE through the
 *     engine's serialized latch, and exits 1 when any item is not `ok`;
 *   - `--atomic` refuses the whole batch before any write with exit 2 and
 *     zero store/outbox mutations;
 *   - `--stop-on-error` (default mode) stops at the first failing item,
 *     marks later items skipped with `aborted: true`, and applies nothing
 *     past the failure point.
 */

import { isDeepStrictEqual } from "node:util";

import {
  readPropertySlotForVerification,
  validatePropertySetInput,
  type Store,
} from "@notees/store";
import type { Envelope } from "@notees/protocol";
import type { SyncPushOutcome } from "@notees/sync";

import { CliError, EXIT, type ExitCode } from "./exit-codes.js";
import type { LocalWorkspace } from "./local-workspace.js";

export const PROPERTY_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Strict non-negative safe-integer slot index (digits only — rejects `2abc`, `0x10`, `+1`, `1.5`, `-1`). */
export function parseSlotIndex(raw: string | number | undefined, what = "--idx"): number {
  if (raw === undefined) return 0;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new CliError(EXIT.usage, `${what} must be a non-negative safe integer`);
    }
    return raw;
  }
  if (!/^(0|[1-9]\d*)$/.test(raw)) {
    throw new CliError(EXIT.usage, `${what} must be a non-negative integer (digits only, got "${raw}")`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new CliError(EXIT.usage, `${what} must be a non-negative safe integer`);
  }
  return value;
}

export interface PropertySchemaDetail {
  id: string;
  name: string;
  type: string;
  options?: Array<{ id: string; label: string }> | null;
}

/**
 * Additive `valueShape` discovery hint (`property get` / `property list`):
 * the accepted wire value per schema type, derived from the SAME shapes the
 * store validator enforces (`assertValueShapeForType` / `assertScalarShapeForType`),
 * so a hint can never contradict the validator. `example` carries placeholder
 * node ids (`<node-uuid>` / `<day-node-uuid>` / `<asset-node-uuid>`) where a
 * live target is required — substitute a real id before validating.
 */
export interface ValueShapeHint {
  /** The schema type the hint describes. */
  type: string;
  /** A value the schema accepts (placeholder ids where a live target is required). */
  example: unknown;
  /** Human description of the accepted shape. */
  notes: string;
}

export function valueShapeHintFor(schema: {
  type: string;
  multi: boolean;
  options?: Array<{ id: string; label: string }> | null;
  targetClassFilter?: string[] | null;
  datePrecision?: string | null;
}): ValueShapeHint {
  const firstOptionId = schema.options !== null && schema.options !== undefined && schema.options.length > 0
    ? schema.options[0]!.id
    : "<option-id>";
  const multiNote = schema.multi === true
    ? "Multi-valued: each write addresses one element — --idx OVERWRITES positional slot n (0-based, LWW; never appends); prefer elementId for concurrent edits."
    : "Single-valued: --idx must be 0.";
  switch (schema.type) {
    case "text":
      return {
        type: "text",
        example: "Plain text value",
        notes:
          'A string, or a node reference { "nodeId": "<node-uuid>" } (a typed link — the ref form rides the shape family; ' +
          "a contentAst token array is NOT a value). " + multiNote,
      };
    case "email":
      return { type: "email", example: "user@example.com", notes: "A string (an email address). " + multiNote };
    case "number":
      return {
        type: "number",
        example: 42,
        notes: "A finite JSON number (a numeric string normalizes to a number; the schema's validationRules may bound min/max). " + multiNote,
      };
    case "boolean":
      return { type: "boolean", example: true, notes: "A JSON boolean (true or false). " + multiNote };
    case "select":
      return {
        type: "select",
        example: firstOptionId,
        notes:
          "An option id (a stored option's id; the CLI also resolves an exact option label to its id — " +
          "anything unmatched fails loud unless --force stores it verbatim). " + multiNote,
      };
    case "multi_select":
      return {
        type: "multi_select",
        example: [firstOptionId],
        notes:
          "A JSON array of option ids (the CLI resolves exact labels to ids per element; --force stores unmatched elements verbatim). " +
          multiNote,
      };
    case "datetime":
      return {
        type: "datetime",
        example: { nodeId: "<day-node-uuid>" },
        notes:
          'A datetime point { "nodeId": "<date-node-uuid>", "time"?: "HH:MM" } or a range ' +
          '{ "start": slot|null, "end": slot|null } — a bare date-node uuid string also normalizes to a point. ' +
          '"time" requires a day-precision date anchor, never coarser. ' +
          (schema.datePrecision != null ? `This schema's precision ceiling is "${schema.datePrecision}". ` : "") +
          multiNote,
      };
    case "object":
      return {
        type: "object",
        example: { nodeId: "<node-uuid>" },
        notes:
          'A node reference { "nodeId": "<node-uuid>" }' +
          (schema.targetClassFilter != null && schema.targetClassFilter.length > 0
            ? `; the target must carry one of the schema's allowed classes (extends-aware). `
            : ". ") +
          multiNote,
      };
    case "asset":
      return {
        type: "asset",
        example: { nodeId: "<asset-node-uuid>" },
        notes: 'A node reference { "nodeId": "<asset-node-uuid>" } pointing at an asset-class node (the type IS the filter). ' + multiNote,
      };
    case "image":
      return {
        type: "image",
        example: "https://example.com/image.png",
        notes: "Stored verbatim (the image type carries no value validation). " + multiNote,
      };
    default:
      return { type: schema.type, example: null, notes: "No shape hint for this type (stored as given). " + multiNote };
  }
}

export interface PropertySetPreparedValue {
  value: unknown;
  machineExtra?: Record<string, unknown>;
  warning?: string;
}

export type PropertyValuePreparer = (
  detail: PropertySchemaDetail,
  raw: unknown,
  force: boolean,
) => PropertySetPreparedValue;

export interface SinglePropertySetInput {
  objectId: string;
  schemaId: string;
  schemaName: string;
  detail: PropertySchemaDetail;
  rawValue: unknown;
  idx: number;
  elementId?: string;
  metadata?: Record<string, unknown>;
  force?: boolean;
  offline?: boolean;
  prepareValue: PropertyValuePreparer;
}

export interface SinglePropertySetOutcome {
  ok: boolean;
  exitCode?: ExitCode;
  reason?: "value_invalid" | "target_missing" | "lww_ignored" | "push_failed" | "push_quarantined";
  objectId: string;
  schemaId: string;
  schemaName: string;
  idx: number;
  elementId?: string | null;
  envelopeId: string | null;
  value: unknown;
  slotValue: unknown;
  applied: boolean;
  acknowledged: boolean;
  verified: boolean | "local";
  outbox: string | null;
  currentSlotHlc?: { physical: number; logical: number } | null;
  envelopeHlc?: { physical: number; logical: number } | null;
  error?: string;
  warning?: string;
  machineExtra?: Record<string, unknown>;
}

/**
 * Pure write-shape/scope/select preparation for verifiable single and batch writes
 * (performs zero writes itself). Runs `prepareValue` (select option resolution) and the
 * store's exact `validatePropertySetInput` without enqueueing or pushing.
 * Throws `CliError` with clean messages on invalid input.
 */
export function prepareVerifiedPropertyValue(
  local: LocalWorkspace,
  args: {
    objectId: string;
    schemaId: string;
    detail: PropertySchemaDetail;
    rawValue: unknown;
    idx: number;
    elementId?: string;
    metadata?: Record<string, unknown>;
    force?: boolean;
    prepareValue: PropertyValuePreparer;
  },
): { value: unknown; metadata: Record<string, unknown> | undefined; prepared: PropertySetPreparedValue } {
  const store: Store = local.store;
  if (!local.hasObject(args.objectId)) {
    throw new CliError(EXIT.domain, `object ${args.objectId} does not exist`, { status: 404 });
  }
  let prepared: PropertySetPreparedValue;
  try {
    prepared = args.prepareValue(args.detail, args.rawValue, args.force === true);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(EXIT.domain, error instanceof Error ? error.message : String(error));
  }
  try {
    const validated = validatePropertySetInput(store.database, {
      objectId: args.objectId,
      propertySchemaId: args.schemaId,
      value: prepared.value,
      idx: args.idx,
      ...(args.elementId !== undefined ? { elementId: args.elementId } : {}),
      ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
    });
    return { value: validated.value, metadata: validated.metadata, prepared };
  } catch (error) {
    throw new CliError(EXIT.domain, error instanceof Error ? error.message : String(error));
  }
}

/** Pure `--dry-run` seam: validates target existence, select resolution, and store shape/scope — zero writes. */
export function dryRunPropertySet(
  local: LocalWorkspace,
  args: SinglePropertySetInput,
): { valid: true; objectId: string; schemaId: string; idx: number; value: unknown } {
  const { value } = prepareVerifiedPropertyValue(local, {
    objectId: args.objectId,
    schemaId: args.schemaId,
    detail: args.detail,
    rawValue: args.rawValue,
    idx: args.idx,
    ...(args.elementId !== undefined ? { elementId: args.elementId } : {}),
    ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
    ...(args.force !== undefined ? { force: args.force } : {}),
    prepareValue: args.prepareValue,
  });
  return { valid: true, objectId: args.objectId, schemaId: args.schemaId, idx: args.idx, value };
}

function outboxLabelOf(local: LocalWorkspace, envelopeId: string): string | null {
  const info = local.engine.getOutboxState(envelopeId);
  if (info === null) return null;
  return info.parked ? "parked" : info.state;
}

function buildPropertySetPayload(input: {
  objectId: string;
  schemaId: string;
  value: unknown;
  idx: number;
  elementId?: string;
  metadata?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    objectId: input.objectId,
    propertySchemaId: input.schemaId,
    value: input.value,
    idx: input.idx,
    ...(input.elementId !== undefined ? { elementId: input.elementId } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

export async function executeSinglePropertySet(
  local: LocalWorkspace,
  input: SinglePropertySetInput,
): Promise<SinglePropertySetOutcome> {
  const base = {
    objectId: input.objectId,
    schemaId: input.schemaId,
    schemaName: input.schemaName,
    idx: input.idx,
    elementId: input.elementId ?? null,
  };
  if (!local.hasObject(input.objectId)) {
    try {
      await local.getObject(input.objectId);
    } catch (error) {
      return {
        ...base,
        ok: false,
        exitCode: error instanceof CliError ? error.exitCode : EXIT.domain,
        reason: "target_missing",
        envelopeId: null,
        value: input.rawValue,
        slotValue: null,
        applied: false,
        acknowledged: false,
        verified: false,
        outbox: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  let normalized: unknown;
  let prepared: PropertySetPreparedValue = { value: input.rawValue };
  try {
    const v = prepareVerifiedPropertyValue(local, {
      objectId: input.objectId,
      schemaId: input.schemaId,
      detail: input.detail,
      rawValue: input.rawValue,
      idx: input.idx,
      ...(input.elementId !== undefined ? { elementId: input.elementId } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      ...(input.force !== undefined ? { force: input.force } : {}),
      prepareValue: input.prepareValue,
    });
    normalized = v.value;
    prepared = v.prepared;
  } catch (error) {
    return {
      ...base,
      ok: false,
      exitCode: error instanceof CliError ? error.exitCode : EXIT.domain,
      reason: "value_invalid",
      envelopeId: null,
      value: input.rawValue,
      slotValue: null,
      applied: false,
      acknowledged: false,
      verified: false,
      outbox: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const payload = buildPropertySetPayload({
    objectId: input.objectId,
    schemaId: input.schemaId,
    value: normalized,
    idx: input.idx,
    ...(input.elementId !== undefined ? { elementId: input.elementId } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  });

  let write: { envelope: Envelope; summary: { ignored: boolean }; pushResult: SyncPushOutcome | null };
  try {
    write = await local.submitWithSummary("property.set", payload, [input.objectId], {
      push: input.offline !== true,
      offline: input.offline === true,
    });
  } catch (error) {
    const readback = readPropertySlotForVerification(local.store.database, {
      objectId: input.objectId,
      propertySchemaId: input.schemaId,
      idx: input.idx,
      ...(input.elementId !== undefined ? { elementId: input.elementId } : {}),
    });
    return {
      ...base,
      ok: false,
      exitCode: error instanceof CliError ? error.exitCode : EXIT.domain,
      reason: "value_invalid",
      envelopeId: null,
      value: normalized,
      slotValue: readback.present ? readback.value : null,
      applied: false,
      acknowledged: false,
      verified: false,
      outbox: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const { envelope, summary, pushResult } = write;
  const readback = readPropertySlotForVerification(local.store.database, {
    objectId: input.objectId,
    propertySchemaId: input.schemaId,
    idx: input.idx,
    ...(input.elementId !== undefined ? { elementId: input.elementId } : {}),
  });
  const hlcFields = { currentSlotHlc: readback.hlc, envelopeHlc: envelope.hlc };
  const slotMatches = readback.present && isDeepStrictEqual(readback.value, normalized);
  const slotValue = readback.present ? readback.value : null;
  const outboxLabel = outboxLabelOf(local, envelope.id);
  const offline = input.offline === true;
  const acknowledged = offline
    ? false
    : pushResult !== null &&
      (pushResult.acknowledgedIds.includes(envelope.id) || outboxLabel === null);

  const machineExtra = prepared.machineExtra !== undefined ? { ...prepared.machineExtra } : undefined;
  const warningField = prepared.warning !== undefined ? { warning: prepared.warning } : {};

  if (!slotMatches) {
    return {
      ...base,
    ...hlcFields,
      ok: false,
      exitCode: EXIT.conflict,
      reason: "lww_ignored",
      envelopeId: envelope.id,
      value: normalized,
      slotValue,
      applied: !summary.ignored,
      acknowledged,
      verified: false,
      outbox: outboxLabel,
      ...(prepared.warning !== undefined ? { warning: prepared.warning } : {}),
      ...(machineExtra !== undefined ? { machineExtra } : {}),
      error: `property set at idx ${input.idx} did not change slot to the requested value (LWW dropped by newer row/tombstone)`,
    };
  }

  if (offline) {
    return {
      ...base,
    ...hlcFields,
      ok: true,
      envelopeId: envelope.id,
      value: normalized,
      slotValue,
      applied: !summary.ignored,
      acknowledged: false,
      verified: "local",
      outbox: outboxLabel,
      ...(prepared.warning !== undefined ? { warning: prepared.warning } : {}),
      ...(machineExtra !== undefined ? { machineExtra } : {}),
    };
  }

  if (!acknowledged) {
    const quarantined =
      outboxLabel === "quarantined" || (pushResult?.quarantinedIds.includes(envelope.id) ?? false);
    const pushErr = pushResult?.error;
    const rawStatus = pushErr !== undefined ? (pushErr as { status?: unknown }).status : undefined;
    const status = typeof rawStatus === "number" ? rawStatus : undefined;
    const exitCode: ExitCode = quarantined
      ? EXIT.conflict
      : status === 401 || status === 403
        ? EXIT.auth
        : status === 409
          ? EXIT.conflict
          : status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429
            ? EXIT.domain
            : EXIT.network;
    return {
      ...base,
    ...hlcFields,
      ok: false,
      exitCode,
      reason: quarantined ? "push_quarantined" : "push_failed",
      envelopeId: envelope.id,
      value: normalized,
      slotValue,
      applied: !summary.ignored,
      acknowledged: false,
      verified: true, // local slot holds value; acknowledged=false distinguishes relay persistence
      outbox: outboxLabel ?? "missing",
      ...(prepared.warning !== undefined ? { warning: prepared.warning } : {}),
      ...(machineExtra !== undefined ? { machineExtra } : {}),
      error: quarantined
        ? "relay rejected envelope with a deterministic 4xx — quarantined in durable outbox"
        : `relay did not acknowledge envelope${pushErr !== undefined ? ` (${pushErr.message})` : " (left queued in durable outbox)"}`,
    };
  }

  return {
    ...base,
    ...hlcFields,
    ok: true,
    envelopeId: envelope.id,
    value: normalized,
    slotValue,
    applied: !summary.ignored,
    acknowledged: true,
    verified: true,
    outbox: null,
    ...(prepared.warning !== undefined ? { warning: prepared.warning } : {}),
    ...(machineExtra !== undefined ? { machineExtra } : {}),
  };
}

export interface BatchPropertySetItem {
  objectId: string;
  schema: string;
  value: unknown;
  idx?: string | number;
  elementId?: string;
  metadata?: Record<string, unknown>;
  force?: boolean;
}

export interface BatchPropertySetFailure {
  index: number;
  error: string;
}

export interface BatchPropertySetItemResult {
  index: number;
  ok: boolean;
  objectId: string;
  schemaId: string | null;
  schemaName?: string;
  idx: number | null;
  elementId?: string | null;
  envelopeId: string | null;
  value: unknown;
  slotValue: unknown;
  applied: boolean;
  acknowledged: boolean;
  verified: boolean | "local";
  remoteVerified?: boolean;
  error?: string;
}

export interface BatchPropertySetMachine {
  set: number;
  objectIds: string[];
  failures: BatchPropertySetFailure[];
  results: BatchPropertySetItemResult[];
  verifiedCount: number;
  failedCount: number;
  atomic: boolean;
  aborted: boolean;
  offline: boolean;
  appliedLocally: boolean;
  acknowledged: boolean;
}

export interface BatchPropertySetExecution {
  exitCode: ExitCode;
  /** When true, caller emits `machine` via `emit(...)` before throwing on failure; else throws `CliError(..., machine)`. */
  emitMachine: boolean;
  errorMessage: string | null;
  machine: BatchPropertySetMachine;
  warnings: string[];
}

export interface BatchPropertySetOptions {
  force?: boolean;
  stopOnError?: boolean;
  atomic?: boolean;
  offline?: boolean;
  verifyRemote?: boolean;
  prepareValue: PropertyValuePreparer;
  getDetail: (schemaId: string) => PropertySchemaDetail;
}

interface PreparedBatchItem {
  index: number;
  objectId: string;
  schemaId: string;
  schemaName: string;
  idx: number;
  elementId?: string;
  metadata?: Record<string, unknown>;
  value: unknown;
  rawValue: unknown;
}

/**
 * Parse and structurally pre-validate batch entries BEFORE any write. Throws
 * `CliError(EXIT.usage, ...)` on JSON/shape/`idx` failure so zero writes occur.
 */
export function prevalidateBatchStructure(entries: unknown[]): Array<{
  index: number;
  raw: Record<string, unknown>;
  objectId: string;
  schemaRef: string;
  idx: number;
}> {
  const out: Array<{ index: number; raw: Record<string, unknown>; objectId: string; schemaRef: string; idx: number }> = [];
  const structuralErrors: Array<{ index: number; error: string }> = [];
  entries.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      structuralErrors.push({ index, error: `--batch entry ${index} is not a JSON object` });
      return;
    }
    const rec = entry as Record<string, unknown>;
    if (typeof rec.objectId !== "string" || rec.objectId.length === 0) {
      structuralErrors.push({ index, error: `--batch entry ${index} needs a string objectId` });
      return;
    }
    if (typeof rec.schema !== "string" || rec.schema.length === 0) {
      structuralErrors.push({ index, error: `--batch entry ${index} needs a string schema (uuid or name)` });
      return;
    }
    try {
      const idx = parseSlotIndex(rec.idx as string | number | undefined, `entry ${index} idx`);
      out.push({ index, raw: rec, objectId: rec.objectId, schemaRef: rec.schema, idx });
    } catch (error) {
      structuralErrors.push({
        index,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
  if (structuralErrors.length > 0) {
    const first = structuralErrors[0]!;
    throw new CliError(
      EXIT.usage,
      structuralErrors.length === 1
        ? first.error
        : `${structuralErrors.length} entries failed input/idx pre-validation before any write (first #${first.index}: ${first.error})`,
      { failures: structuralErrors },
    );
  }
  return out;
}

export async function executeBatchPropertySet(
  local: LocalWorkspace,
  structured: ReturnType<typeof prevalidateBatchStructure>,
  totalEntries: number,
  options: BatchPropertySetOptions,
): Promise<BatchPropertySetExecution> {
  const offline = options.offline === true;
  const atomic = options.atomic === true;
  const stopOnError = options.stopOnError === true;
  const warnings: string[] = [];

  const schemas = local.listPropertySchemas().propertySchemas as Array<{ id: string; name: string }>;
  const byLowerName = new Map<string, Array<{ id: string; name: string }>>();
  for (const s of schemas) {
    const key = s.name.toLowerCase();
    const list = byLowerName.get(key) ?? [];
    list.push({ id: s.id, name: s.name });
    byLowerName.set(key, list);
  }

  const preErrors = new Map<number, string>();
  const preErrorRawSchema = new Map<number, string>();
  const candidates: PreparedBatchItem[] = [];
  const detailCache = new Map<string, PropertySchemaDetail>();
  const detailFor = (id: string): PropertySchemaDetail => {
    let d = detailCache.get(id);
    if (d === undefined) {
      d = options.getDetail(id);
      detailCache.set(id, d);
    }
    return d;
  };

  // Semantic pre-validation pass — pure reads, zero writes, input order.
  for (const item of structured) {
    const { index, raw, objectId, schemaRef, idx } = item;
    try {
      let schemaId: string | null = null;
      let schemaName = schemaRef;
      if (PROPERTY_UUID_PATTERN.test(schemaRef)) {
        schemaId = schemaRef;
      } else {
        const matches = byLowerName.get(schemaRef.trim().toLowerCase()) ?? [];
        if (matches.length === 0) {
          throw new Error(`no property schema named "${schemaRef}"`);
        }
        if (matches.length > 1) {
          throw new Error(`property schema name "${schemaRef}" is ambiguous — pass a schema id`);
        }
        schemaId = matches[0]!.id;
        schemaName = matches[0]!.name;
      }
      const detail = detailFor(schemaId);
      if (!PROPERTY_UUID_PATTERN.test(schemaRef)) schemaName = detail.name || schemaName;

      if (!local.hasObject(objectId)) {
        await local.getObject(objectId); // throws exact 404 objectNotFound message containing "does not exist"
        throw new Error(`object ${objectId} does not exist`);
      }

      const elementId = typeof raw.elementId === "string" ? raw.elementId : undefined;
      const metadata =
        typeof raw.metadata === "object" && raw.metadata !== null && !Array.isArray(raw.metadata)
          ? (raw.metadata as Record<string, unknown>)
          : undefined;
      const force = typeof raw.force === "boolean" ? raw.force : options.force === true;
      const v = prepareVerifiedPropertyValue(local, {
        objectId,
        schemaId,
        detail,
        rawValue: raw.value,
        idx,
        ...(elementId !== undefined ? { elementId } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
        force,
        prepareValue: options.prepareValue,
      });
      if (v.prepared.warning !== undefined) warnings.push(v.prepared.warning);
      candidates.push({
        index,
        objectId,
        schemaId,
        schemaName,
        idx,
        ...(elementId !== undefined ? { elementId } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
        value: v.value,
        rawValue: raw.value,
      });
    } catch (error) {
      preErrors.set(index, error instanceof Error ? error.message : String(error));
      preErrorRawSchema.set(index, schemaRef);
    }
  }

  // --atomic pre-validation refusal: zero writes, exit 2.
  if (atomic && preErrors.size > 0) {
    const results: BatchPropertySetItemResult[] = structured.map((s) => {
      const err = preErrors.get(s.index) ?? "skipped (--atomic pre-validation failure)";
      return {
        index: s.index,
        ok: false,
        objectId: s.objectId,
        schemaId: PROPERTY_UUID_PATTERN.test(s.schemaRef) ? s.schemaRef : null,
        idx: s.idx,
        elementId: null,
        envelopeId: null,
        value: s.raw.value,
        slotValue: null,
        applied: false,
        acknowledged: false,
        verified: false,
        error: err,
      };
    });
    return {
      exitCode: EXIT.usage,
      emitMachine: false,
      errorMessage: `--atomic pre-validation failed for ${preErrors.size}/${totalEntries} entries — zero writes performed`,
      warnings,
      machine: {
        set: 0,
        objectIds: [],
        failures: results.map((r) => ({ index: r.index, error: r.error ?? "pre-validation failed" })),
        results,
        verifiedCount: 0,
        failedCount: results.length,
        atomic: true,
        aborted: true,
        offline,
        appliedLocally: false,
        acknowledged: false,
      },
    };
  }

  // Determine which candidates apply (default mode honours --stop-on-error).
  const firstPreErrorIndex =
    stopOnError && preErrors.size > 0 ? Math.min(...preErrors.keys()) : null;
  const toApply = candidates
    .filter((c) => firstPreErrorIndex === null || c.index < firstPreErrorIndex)
    .sort((a, b) => a.index - b.index);

  const envelopes: Envelope[] = toApply.map((c) =>
    local.makeEnvelope(
      "property.set",
      buildPropertySetPayload({
        objectId: c.objectId,
        schemaId: c.schemaId,
        value: c.value,
        idx: c.idx,
        ...(c.elementId !== undefined ? { elementId: c.elementId } : {}),
        ...(c.metadata !== undefined ? { metadata: c.metadata } : {}),
      }),
      [c.objectId],
    ),
  );

  const appliedInfo = new Map<number, { envelope: Envelope; ignored: boolean }>();
  const applyErrors = new Map<number, string>();
  let applyRolledBackAtomically = false;
  let anyAppliedLocally = false;

  if (toApply.length > 0) {
    try {
      const summaries = local.enqueueMany(envelopes);
      for (let i = 0; i < toApply.length; i += 1) {
        appliedInfo.set(toApply[i]!.index, {
          envelope: envelopes[i]!,
          ignored: summaries[i]?.ignored ?? true,
        });
      }
      anyAppliedLocally = true;
    } catch (error) {
      if (atomic) {
        // enqueueMany rolled back the store transaction AND removed new outbox rows.
        applyRolledBackAtomically = true;
        const message = error instanceof Error ? error.message : String(error);
        for (const c of toApply) applyErrors.set(c.index, message);
      } else {
        // Default mode: unexpected apply-time failure falls back to per-item apply in causal order.
        for (const c of toApply) {
          const payload = buildPropertySetPayload({
            objectId: c.objectId,
            schemaId: c.schemaId,
            value: c.value,
            idx: c.idx,
            ...(c.elementId !== undefined ? { elementId: c.elementId } : {}),
            ...(c.metadata !== undefined ? { metadata: c.metadata } : {}),
          });
          try {
            const w = await local.submitWithSummary("property.set", payload, [c.objectId], { push: false });
            appliedInfo.set(c.index, { envelope: w.envelope, ignored: w.summary.ignored });
            anyAppliedLocally = true;
          } catch (itemErr) {
            applyErrors.set(c.index, itemErr instanceof Error ? itemErr.message : String(itemErr));
          }
        }
      }
    }
  }

  if (atomic && applyRolledBackAtomically) {
    const results: BatchPropertySetItemResult[] = toApply.map((c) => {
      const error = applyErrors.get(c.index) ?? "atomic batch rolled back";
      return {
        index: c.index,
        ok: false,
        objectId: c.objectId,
        schemaId: c.schemaId,
        schemaName: c.schemaName,
        idx: c.idx,
        elementId: c.elementId ?? null,
        envelopeId: null,
        value: c.value,
        slotValue: null,
        applied: false,
        acknowledged: false,
        verified: false,
        error,
      };
    });
    const failures = results.map((r) => ({ index: r.index, error: r.error ?? "rolled back" }));
    return {
      exitCode: EXIT.domain,
      emitMachine: false,
      errorMessage: `--atomic batch apply rolled back with zero writes (${failures[0]?.error ?? ""})`,
      warnings,
      machine: {
        set: 0,
        objectIds: [],
        failures,
        results,
        verifiedCount: 0,
        failedCount: results.length,
        atomic: true,
        aborted: true,
        offline,
        appliedLocally: false,
        acknowledged: false,
      },
    };
  }

  const pushResult = offline || !anyAppliedLocally ? null : await local.pushOutcome();

  let remotePullOk: boolean | null = null;
  if (options.verifyRemote === true && !offline && anyAppliedLocally) {
    try {
      await local.refresh();
      remotePullOk = true;
    } catch {
      remotePullOk = false;
    }
  }

  const resultsByIndex = new Map<number, BatchPropertySetItemResult>();
  const failuresByIndex = new Map<number, string>();
  const localSlotMatchedIds: string[] = [];

  for (const item of toApply) {
    const applied = appliedInfo.get(item.index);
    const idx = item.idx;
    const readback = readPropertySlotForVerification(local.store.database, {
      objectId: item.objectId,
      propertySchemaId: item.schemaId,
      idx,
      ...(item.elementId !== undefined ? { elementId: item.elementId } : {}),
    });
    const slotMatches = readback.present && isDeepStrictEqual(readback.value, item.value);
    const slotValue = readback.present ? readback.value : null;
    if (slotMatches) localSlotMatchedIds.push(item.objectId);

    const envelopeId = applied?.envelope.id ?? null;
    const outboxLabel = envelopeId !== null ? outboxLabelOf(local, envelopeId) : null;
    const acknowledged = offline
      ? false
      : pushResult !== null &&
        envelopeId !== null &&
        (pushResult.acknowledgedIds.includes(envelopeId) || outboxLabel === null);

    let remoteVerified: boolean | undefined;
    if (remotePullOk !== null) {
      if (!remotePullOk) remoteVerified = false;
      else {
        const post = readPropertySlotForVerification(local.store.database, {
          objectId: item.objectId,
          propertySchemaId: item.schemaId,
          idx,
          ...(item.elementId !== undefined ? { elementId: item.elementId } : {}),
        });
        remoteVerified = post.present && isDeepStrictEqual(post.value, item.value);
      }
    }

    const itemApplyError = applyErrors.get(item.index);
    const verified: boolean | "local" = offline ? (slotMatches ? "local" : false) : slotMatches;
    const ok =
      itemApplyError === undefined &&
      applied !== undefined &&
      slotMatches &&
      (offline || acknowledged) &&
      (remoteVerified !== false);

    let error: string | undefined;
    if (itemApplyError !== undefined) error = itemApplyError;
    else if (!slotMatches) error = `lww_ignored: slot value differs after local apply at idx ${idx}`;
    else if (!offline && !acknowledged) {
      error =
        outboxLabel === "quarantined"
          ? "relay rejected envelope deterministically (4xx) — quarantined in durable outbox"
          : "envelope not acknowledged by relay (still queued in durable outbox)";
    } else if (remoteVerified === false) {
      error = "--verify-remote: converged store after pull does not hold requested slot value";
    }

    resultsByIndex.set(item.index, {
      index: item.index,
      ok,
      objectId: item.objectId,
      schemaId: item.schemaId,
      schemaName: item.schemaName,
      idx,
      elementId: item.elementId ?? null,
      envelopeId,
      value: item.value,
      slotValue,
      applied: applied !== undefined && !applied.ignored,
      acknowledged,
      verified,
      ...(remoteVerified !== undefined ? { remoteVerified } : {}),
      ...(error !== undefined ? { error } : {}),
    });
    if (!ok) failuresByIndex.set(item.index, error ?? "property set failed verification");
  }

  const aborted = firstPreErrorIndex !== null && structured.some((s) => s.index > firstPreErrorIndex);
  for (const item of structured) {
    if (resultsByIndex.has(item.index)) continue;
    const isSkipped =
      firstPreErrorIndex !== null && item.index > firstPreErrorIndex;
    const error = isSkipped
      ? "skipped (--stop-on-error)"
      : (preErrors.get(item.index) ?? "not attempted");
    resultsByIndex.set(item.index, {
      index: item.index,
      ok: false,
      objectId: item.objectId,
      schemaId: PROPERTY_UUID_PATTERN.test(item.schemaRef) ? item.schemaRef : null,
      idx: item.idx,
      elementId: null,
      envelopeId: null,
      value: item.raw.value,
      slotValue: null,
      applied: false,
      acknowledged: false,
      verified: false,
      error,
    });
    failuresByIndex.set(item.index, error);
  }

  const results = [...resultsByIndex.values()].sort((a, b) => a.index - b.index);
  const failures: BatchPropertySetFailure[] = [...failuresByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, error]) => ({ index, error }));

  // Locally slot-matched ids in input order (historical `set` / `objectIds` local-applied semantics).
  const localOkIds = [...localSlotMatchedIds];

  const verifiedCount = results.filter((r) => r.ok).length;
  const failedCount = failures.length;
  const machine: BatchPropertySetMachine = {
    set: localOkIds.length,
    objectIds: localOkIds,
    failures,
    results,
    verifiedCount,
    failedCount,
    atomic,
    aborted: aborted || (atomic && failedCount > 0),
    offline,
    appliedLocally: anyAppliedLocally,
    acknowledged: results.every((r) => r.acknowledged) && !offline,
  };

  if (failedCount > 0) {
    const detail = failures
      .slice(0, 5)
      .map((f) => `#${f.index}: ${f.error}`)
      .join("; ");
    const modeLabel = offline ? "local verified" : "acknowledged + verified";
    return {
      exitCode: EXIT.domain,
      emitMachine: true,
      errorMessage:
        atomic && !anyAppliedLocally
          ? `--atomic: 0/${totalEntries} entries written (${detail})`
          : `--batch: ${failedCount}/${totalEntries} not ${modeLabel} (${detail}${failedCount > 5 ? "; …" : ""})`,
      machine,
      warnings,
    };
  }

  return {
    exitCode: EXIT.ok,
    emitMachine: true,
    errorMessage: null,
    machine,
    warnings,
  };
}
