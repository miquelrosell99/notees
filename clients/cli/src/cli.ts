#!/usr/bin/env node
/**
 * `notees` — the Notees CLI.
 *
 * Every command supports --json (stable machine output; JSON-dump commands
 * also emit pure JSON when stdout is piped), --verbose, --server <url> and
 * --key <credential> (env NOTEES_SERVER / NOTEES_API_KEY as fallbacks), the
 * global --workspace <name|id> (env NOTEES_WORKSPACE) and --profile. The
 * credential is whatever the server resolves: the operator key, a user API
 * key, or an account session token — the client sends it verbatim and maps
 * the server's 401; there is no client-side shape check. Exit codes: 0 ok,
 * 1 domain error, 2 usage, 3 auth, 4 conflict, 5 network. Destructive
 * commands require confirmation: --yes, or a y/N prompt on an interactive
 * TTY. Non-interactive invocations (--json or no TTY) never prompt — they
 * print a blast-radius preview and exit 2, byte-identical to before. The
 * auth commands likewise prompt for missing credentials on a TTY (hidden
 * input for secrets), so `auth login` / `auth store` work bare-handed.
 */

import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  existsSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { FreshnessError } from "@notees/sync";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { Command, CommanderError, Option } from "commander";

import {
  SYSTEM_CLASS_UUIDS,
  SYSTEM_PROPERTY_SPECS,
  SYSTEM_PROPERTY_UUIDS,
  SYSTEM_SOURCE_CLASS_BINDINGS,
  WORKFLOWS,
  WORKSPACE_FEATURE_MAP,
  chainNodeIds,
  classifySourceInput,
  dateNodeId,
  dateNodeLabel,
  deriveDisplayName,
  fullTitleOf,
  gateSourceFillCandidates,
  generateCitekey,
  parseDateNodeId,
  parseIsoDate,
  planSourceFill,
  planWorkflowToggle,
  sourceBindingPropertyOf,
  workflowAnchorId,
  type FamilyFeature,
  type SourceFillCandidate,
  type SystemClassName,
  type SystemPropertyName,
  type WorkflowId,
  type WorkflowOpStep,
} from "@notees/domain";
import {
  parseBibtex,
  serializeBibEntry,
} from "@notees/export/bibtex";
import { concatBundleMarkdown } from "@notees/export/bundle";
import {
  bibToCsl,
  cslToBib,
  cslToNodeSpecs,
  cslTypeToClassName,
  nodeToCsl,
  sourceClassOf,
  yearFromDate,
  type CslItem,
} from "@notees/export/csl";
import { renderJsonArchive } from "@notees/export/json-archive";
import {
  OP_CATALOG,
  WORKSPACE_FEATURES,
  b64uDecode,
  b64uEncode,
  contentAstSchema,
  describeOp,
  deriveMachineKey,
  importMasterKey,
  unwrapMasterKeyWithBytes,
  wrapWorkspaceKey,
  type ContentAst,
  type WorkspaceFeature,
} from "@notees/protocol";
import {
  looksLikeQueryLanguage,
  parseQueryLanguage,
  type QueryAst,
} from "@notees/query";

import { ApiClient } from "./client.js";
import { expandAssetInputs, uploadAssetFile, assertObjectExists } from "./assets-lib.js";
import { parseCslJson } from "./csl-json.js";
import { parseKoreaderSidecar } from "./koreader.js";
import { CliError, EXIT } from "./exit-codes.js";
import {
  dryRunPropertySet,
  executeBatchPropertySet,
  executeSinglePropertySet,
  parseSlotIndex,
  prevalidateBatchStructure,
  valueShapeHintFor,
  type PropertySchemaDetail,
} from "./property-write.js";
import { ensureAccountPrivateSeed, mapSyncError, openLocalWorkspace, probeMachineCustody, type KeySource, type LocalWorkspace } from "./local-workspace.js";
import {
  createSharedSpace,
  openSharedSpaceById,
} from "./shared-space-runtime.js";
import {
  buildMarkdownBundle,
  collectClosure,
  fetchSchemaIndex,
  isRecord,
  makeObjectResolver,
} from "./markdown-export.js";
import { buildJsonArchiveDocument } from "./json-export.js";
import { runLogseqDbImport } from "./import-logseq-db.js";
import { runTreeImport } from "./import-tree.js";
import { resolveServeConfig } from "./serve/config.js";
import { createCiteRenderer } from "./serve/cite.js";
import { dispatchDocument } from "./serve/document.js";
import { startBridge, type Bridge } from "./serve/server.js";
import { resolveWordServeConfig } from "./word/config.js";
import { EMBEDDED_WORD_ASSETS, EMBEDDED_WORD_MANIFEST_TEMPLATE } from "./word/embedded.generated.js";
import { wordCacheDir, resolveWordStatics } from "./word/paths.js";
import { startWordServe, type WordServeSession } from "./word/serve.js";
import { openBridgeSession } from "./serve/session.js";
import { runShell } from "./shell.js";
import { runMcpServer } from "./mcp/server.js";
import { fetchReleaseIndex, isVersionGreater, versionParts, type ReleaseEntry } from "./release-index.js";
import { RELEASE_SIGNING_PUBKEY_B64, verifyMinisign, SignatureVerificationError } from "./release-sign.js";
import { canPrompt, confirm, promptLine, promptSecret, stdinIsTty } from "./prompt.js";
import { cachedMasterKey, clearCachedMasterKey, defaultConfigPath, defaultStatePath, profileDefaults, serverState, updateProfileDefaults, updateServerState, type StoredCredential } from "./state.js";
import { formatTable, readStdin } from "./util.js";
import { DEFAULT_WORKSPACE_ID, deriveUuid, uuidv7 } from "./uuid.js";
import {
  authKeyShow,
  inviteWorkspaceMember,
  revokeWorkspaceMember,
  rotateWorkspaceKey,
  workspaceMembers,
  type WorkspaceRole,
} from "./workspace-sharing.js";
import { parseZoteroRdf, type ZoteroItem, type ZoteroRdfParseResult } from "./zotero-rdf.js";

export interface CliIo {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  stdin?: NodeJS.ReadableStream | undefined;
  isTty?: boolean;
}

const defaultIo: CliIo = {
  stdout: process.stdout,
  stderr: process.stderr,
  isTty: process.stdout.isTTY === true,
};

interface GlobalOptions {
  json?: boolean;
  verbose?: boolean;
  server?: string;
  key?: string;
  workspace?: string;
  profile?: string;
  /** Queue local writes without pushing (durable outbox; no relay-ack barrier). */
  offline?: boolean;
  /** Verify the projection against the live relay head up front (`verifiedAtSeq` reported). */
  live?: boolean;
  /** Allow reads on a non-fresh projection instead of failing the barrier. */
  allowDegraded?: boolean;
}

interface CommandContext {
  io: CliIo;
  opts: GlobalOptions;
  client: ApiClient;
  statePath: string;
  /** `${profile}:${server}` — the state-file key for this invocation. */
  stateKey: string;
  /**
   * The local-first content session (derived store + sync engine), opened
   * lazily on first content access — coordination-only commands (auth,
   * config, assets, property-schema CRUD, features, workflows) never pay
   * for a sync cycle. One-shot commands open a PRIVATE ephemeral
   * projection (S5: never the persistent `<state-dir>/stores/<ws>.db`);
   * `notees shell` and `--offline` reads pass `{ persistent: true }` to own
   * or read the durable projection instead.
   */
  local(options?: { persistent?: boolean }): Promise<LocalWorkspace>;
  /** Barrier target from the most recent `ensureFresh`/`--live` verification (for `verifiedAtSeq`). */
  freshTarget?: import("@notees/sync").FreshnessTarget;
}

/** Surface a failed best-effort push without failing the (locally durable) write. */
async function warnIfPushPending(ctx: CommandContext, local: LocalWorkspace): Promise<void> {
  if (local.pushWarning !== null) {
    ctx.io.stderr.write(`warning: ${local.pushWarning} — the write is saved locally and will sync on the next successful \`notees sync\`\n`);
  }
}

/**
 * Read-side freshness barrier for content reads: verifies the projection is
 * `fresh` at the observed relay head before the read. Skipped for `--offline`
 * and `--allow-degraded` (degraded reads proceed against the local store);
 * `--live` already barriered at session open and reports `verifiedAtSeq`.
 */
async function ensureReadFresh(ctx: CommandContext, local: LocalWorkspace): Promise<void> {
  if (ctx.opts.offline === true || ctx.opts.allowDegraded === true || ctx.opts.live === true) return;
  try {
    ctx.freshTarget = await local.ensureFresh();
  } catch (error) {
    throw error instanceof FreshnessError ? mapFreshnessFailure(error) : mapSyncError(error, ctx.client.server);
  }
}

/** Freshness barrier failures become exit-1 domain errors with structured health detail. */
function mapFreshnessFailure(error: FreshnessError): CliError {
  return new CliError(
    EXIT.domain,
    `local projection is not fresh (health: ${error.health}) — run \`notees sync\` to heal, or re-read with --allow-degraded`,
    {
      projectionHealth: error.health,
      cursorSeq: error.detail.cursorSeq,
      latestSeq: error.detail.latestSeq,
      restoreEpoch: error.detail.restoreEpoch,
      pendingDependencyCount: error.detail.pendingDependencyCount,
      remoteQuarantinedCount: error.detail.remoteQuarantinedCount,
    },
  );
}

/**
 * The local-first write seam for op-producing commands: one envelope
 * (protocol v3, stamped notees-cli) applied to the local store and pushed
 * through the engine's outbox — replacing the old "build an envelope and
 * POST it to /api/relay/v2/batch" blocks, with the same fail-loud applier
 * guards. `options.push: false` batches the push to the caller.
 */
async function submitEnvelope(
  ctx: CommandContext,
  opType: string,
  payload: Record<string, unknown>,
  affectedNodeIds: string[],
  options: { push?: boolean } = {},
): Promise<void> {
  const local = await ctx.local();
  await local.submit(opType, payload, affectedNodeIds, options);
  if (options.push !== false) await warnIfPushPending(ctx, local);
}

/**
 * `--json` is the explicit machine surface. Commands whose human output is a
 * JSON dump (`object get`, `object update`, `object property set`, …) pass
 * `jsonWhenPiped` so piping stdout also yields pure JSON with zero prose
 * decoration; tables, previews, raw exports, and scalar ids keep their
 * script-friendly plain output unless `--json` is passed.
 */
function emit(ctx: CommandContext, human: string, machine: unknown, options: { jsonWhenPiped?: boolean } = {}): void {
  if (ctx.opts.json === true || (ctx.io.isTty !== true && options.jsonWhenPiped === true)) {
    ctx.io.stdout.write(`${JSON.stringify(machine, null, 2)}\n`);
  } else {
    ctx.io.stdout.write(human);
  }
}

function failUsage(message: string): never {
  throw new CliError(EXIT.usage, message);
}

/**
 * The destructive-confirmation seam. --yes proceeds. An interactive TTY
 * (never --json, never a pipe) prints the preview and asks y/N — anything
 * but an explicit yes aborts with exit 2. Everything else keeps the
 * historical refusal byte-for-byte: the caller's refusal text on stderr +
 * exit 2, so scripts see no behavior change.
 */
async function confirmDestructive(
  ctx: CommandContext,
  options: { yes?: boolean },
  texts: { preview: string; refusal: string; detail: unknown },
): Promise<void> {
  if (options.yes === true) return;
  if (canPrompt(ctx.io, ctx.opts)) {
    ctx.io.stderr.write(`${texts.preview}\n`);
    if (await confirm(ctx.io, "Proceed? [y/N] ")) return;
    ctx.io.stderr.write("aborted\n");
    throw new CliError(EXIT.usage, "destructive command not confirmed", texts.detail);
  }
  ctx.io.stderr.write(texts.refusal);
  throw new CliError(EXIT.usage, "destructive command requires --yes", texts.detail);
}

/**
 * Server/workspace resolution order: flag (`--server` / `--workspace`) >
 * env (`NOTEES_SERVER` / `NOTEES_WORKSPACE`) > the stored per-profile
 * defaults from `notees config set` (server: and workspace:). Non-throwing —
 * `requireServer` fails usage on the missing case, `doctor` reports it as a
 * failing check instead.
 */
/**
 * Server/workspace resolution order: flag (`--server` / `--workspace`) >
 * env (`NOTEES_SERVER` / `NOTEES_WORKSPACE`) > the stored per-profile
 * defaults from `notees config set` (the CONFIG file — preferences live in
 * the XDG config home, not the state file; see state.ts's split). Non-
 * throwing — `requireServer` fails usage on the missing case, `doctor`
 * reports it as a failing check instead.
 */
function resolveServer(
  opts: GlobalOptions,
  configPath: string,
): { server: string | undefined; workspace: string | undefined } {
  const defaults = profileDefaults(configPath, opts.profile ?? "default");
  const server = opts.server ?? process.env.NOTEES_SERVER ?? defaults.server;
  const workspace = opts.workspace ?? process.env.NOTEES_WORKSPACE ?? defaults.workspace;
  return { server, workspace };
}

function requireServer(
  opts: GlobalOptions,
  configPath: string,
): { server: string; workspace: string | undefined } {
  const { server, workspace } = resolveServer(opts, configPath);
  if (server === undefined || server.length === 0) {
    failUsage(
      "server URL required: pass --server <url>, set NOTEES_SERVER, or run `notees config set server <url>`",
    );
  }
  return { server, workspace };
}

/**
 * Credential resolution order: --key > NOTEES_API_KEY > the credential stored
 * by `notees auth login` / `notees auth store` for this profile+server. No
 * client-side shape check:
 * the server resolves operator keys, user API keys, and session tokens, and
 * answers 401 when invalid — a local regex can only reject valid credentials.
 */
function resolveKey(
  opts: GlobalOptions,
  statePath: string,
  stateKey: string,
  allowMissing: boolean,
): { apiKey: string; stored: StoredCredential | undefined } {
  const flag = opts.key ?? process.env.NOTEES_API_KEY;
  if (flag !== undefined && flag.length > 0) return { apiKey: flag, stored: undefined };
  const stored = serverState(statePath, stateKey).credential;
  if (stored !== undefined && stored.token.length > 0) return { apiKey: stored.token, stored };
  if (allowMissing) return { apiKey: "", stored: undefined };
  failUsage("credential required: pass --key, set NOTEES_API_KEY, or run `notees auth login` (or `notees auth store --key`) for this server");
}

// --- command handlers --------------------------------------------------------

type ContentFormat = "plain" | "markdown";

function parseContentFormat(raw: string | undefined): ContentFormat | undefined {
  if (raw === undefined) return undefined;
  if (raw !== "plain" && raw !== "markdown") failUsage(`--format expects "plain" or "markdown" (got "${raw}")`);
  return raw;
}

function withRenderedContent(
  local: LocalWorkspace,
  object: Record<string, unknown>,
  format: ContentFormat | undefined,
): Record<string, unknown> {
  if (format === undefined) return object;
  const ast = Array.isArray(object.contentAst) ? (object.contentAst as ContentAst) : [];
  return { ...object, rendered: local.renderContentAst(ast, format) };
}

function groupPropertiesBySchema(object: Record<string, unknown>): Record<string, unknown[]> {
  const grouped: Record<string, unknown[]> = {};
  const properties = Array.isArray(object.properties) ? object.properties : [];
  for (const entry of properties) {
    if (!isRecord(entry) || typeof entry.schemaId !== "string") continue;
    (grouped[entry.schemaId] ??= []).push(entry);
  }
  return grouped;
}

function groupedPropertyLines(object: Record<string, unknown>): string {
  const grouped = groupPropertiesBySchema(object);
  const properties = Array.isArray(object.properties) ? object.properties : [];
  const names = new Map<string, string>();
  for (const entry of properties) {
    if (isRecord(entry) && typeof entry.schemaId === "string") {
      names.set(entry.schemaId, typeof entry.schemaName === "string" ? entry.schemaName : entry.schemaId);
    }
  }
  const keys = Object.keys(grouped).sort((a, b) =>
    (names.get(a) ?? a).localeCompare(names.get(b) ?? b) || a.localeCompare(b),
  );
  if (keys.length === 0) return "Properties: —";
  return keys
    .map((schemaId) => {
      const rows = [...(grouped[schemaId] ?? [])].sort((a, b) => {
        const ai = isRecord(a) && typeof a.idx === "number" ? a.idx : 0;
        const bi = isRecord(b) && typeof b.idx === "number" ? b.idx : 0;
        return ai - bi;
      });
      const rendered = rows
        .map((row) => {
          const idx = isRecord(row) && typeof row.idx === "number" ? row.idx : 0;
          const value = isRecord(row) ? row.value : row;
          return `[${idx}] ${typeof value === "string" ? value : JSON.stringify(value)}`;
        })
        .join(", ");
      return `${names.get(schemaId) ?? schemaId} (${schemaId}): ${rendered}`;
    })
    .join("\n");
}

async function objectGet(
  ctx: CommandContext,
  id: string,
  options: { format?: string; groupBySchema?: boolean } = {},
): Promise<void> {
  const format = parseContentFormat(options.format);
  const local = await ctx.local();
  await ensureReadFresh(ctx, local);
  const body = await local.getObjectFresh(id);
  const object = withRenderedContent(local, body.object, format);
  const machine = {
    ...(ctx.freshTarget !== undefined ? { verifiedAtSeq: ctx.freshTarget.verifiedAtSeq } : {}),
    object: options.groupBySchema === true ? { ...object, propertiesBySchema: groupPropertiesBySchema(object) } : object,
  };
  const wantsJson = ctx.opts.json === true || ctx.io.isTty !== true;
  if (ctx.opts.json !== true && ctx.io.isTty === true) {
    const summary = options.groupBySchema === true
      ? `${objectMembershipLines(object)}\n${groupedPropertyLines(object)}`
      : objectMembershipLines(object);
    ctx.io.stderr.write(`${summary}\n\n`);
  }
  if (!wantsJson && format !== undefined) {
    emit(ctx, `${String(object.rendered ?? "")}\n`, machine);
    return;
  }
  emit(ctx, `${JSON.stringify(machine.object, null, 2)}\n`, machine, { jsonWhenPiped: true });
}

/**
 * The `Classes:` / `Tags:` summary lines above `object get`'s JSON dump:
 * resolved names from the projection's `classes` / `tags` arrays (same
 * slot, added server-side with the tags surface), falling back to the raw
 * id arrays when a row is unresolvable, `—` when empty. An absent `tags`
 * field (a server predating the tags surface) reads as no tags, never an
 * error.
 */
function objectMembershipLines(object: Record<string, unknown>): string {
  const names = (resolvedKey: "classes" | "tags", idsKey: "classIds" | "tagIds"): string => {
    const resolved = object[resolvedKey];
    if (Array.isArray(resolved)) {
      const entries = resolved.flatMap((entry) =>
        isRecord(entry) && typeof entry.name === "string" ? [entry.name] : [],
      );
      if (entries.length > 0) return entries.join(", ");
    }
    const ids = object[idsKey];
    if (Array.isArray(ids) && ids.length > 0) return ids.map(String).join(", ");
    return "—";
  };
  return `Classes: ${names("classes", "classIds")}\nTags: ${names("tags", "tagIds")}`;
}

/** `notees object get --ids <uuid…>` — multi-read: one fetch per id, in
 * argument order (verification scripts audit bulk imports without a loop).
 * A missing id no longer fails the whole call: it lands in `missing` and the
 * command still exits 0 (additive --json shape; any NON-404 failure stays
 * loud — the listing is only tolerant of absent rows). */
async function objectGetMany(ctx: CommandContext, ids: string[]): Promise<void> {
  const objects: unknown[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    try {
      const body = await (await ctx.local()).getObject(id);
      objects.push(body.object);
    } catch (error) {
      const absent =
        error instanceof CliError && error.exitCode === EXIT.domain &&
        isRecord(error.details) && error.details.status === 404;
      if (!absent) throw error;
      missing.push(id);
    }
  }
  const human = objects.map((object) => `${JSON.stringify(object, null, 2)}\n`).join("");
  emit(ctx, human, { objects, missing }, { jsonWhenPiped: true });
}

/** Shared create-body assembly for `object create` / `object upsert`. */
function buildCreateBody(options: {
  id?: string;
  isEmbedded?: boolean;
  isClass?: boolean;
  name?: string;
  class?: string[];
  parent?: string;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  // Revision 11 render state: --isClass declares a class node (a root —
  // rejected server-side alongside --parent/--class); --isEmbedded/--no-isEmbedded set
  // the render bit (server default: true when parentless, false when
  // parented).
  if (options.id !== undefined) body.id = options.id;
  if (options.isClass === true) body.isClass = true;
  if (options.isEmbedded !== undefined) body.isEmbedded = options.isEmbedded;
  if (options.name !== undefined) body.name = options.name;
  if (options.parent !== undefined) body.parentId = options.parent;
  const classIds = options.class ?? [];
  if (classIds.length > 0) body.classIds = classIds;
  return body;
}

/**
 * `--content <json>`: a contentAst token array (mentions, markdown links as
 * `[label](href)` spans inside text tokens, …). The content grammar
 * (SCHEMA.md "Content grammar") is the strict shape gate and it is checked
 * CLIENT-SIDE, before any write: retired token keys — a mention's captured
 * `text`/`displayText`, replaced by the optional `customLabel` — fail as
 * usage, never as a wire error. The array-ness is validated too so a
 * mistyped scalar fails as usage.
 */
function parseContentAstOption(raw: string | undefined, what = "--content"): unknown[] | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError(EXIT.usage, `${what} is not valid JSON`);
  }
  if (!Array.isArray(parsed)) failUsage(`${what} expects a JSON array of content tokens (a contentAst)`);
  assertContentAst(parsed, what);
  return parsed;
}

/** Read an exact UTF-8 payload from a file or stdin, stripping only a leading UTF-8 BOM. */
async function readTextPayload(io: CliIo, file: string | undefined, stdin: boolean | undefined, what: string): Promise<string> {
  if (file !== undefined && stdin === true) failUsage(`${what}-file and ${what}-stdin are mutually exclusive`);
  if (file !== undefined) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      failUsage(`cannot read ${what}-file "${file}": ${error instanceof Error ? error.message : String(error)}`);
    }
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }
  return readStdin(io);
}

/**
 * Resolve `--content` / `--content-file` / `--content-stdin` into a validated
 * contentAst. File/stdin bytes never pass through a shell quoting layer.
 */
async function resolveContentOption(
  io: CliIo,
  options: { content?: string; contentFile?: string; contentStdin?: boolean; name?: string },
): Promise<unknown[] | undefined> {
  const sources = [options.content !== undefined, options.contentFile !== undefined, options.contentStdin === true].filter(Boolean);
  if (sources.length > 1) failUsage("--content, --content-file, and --content-stdin are mutually exclusive");
  if (sources.length === 1 && options.name !== undefined) {
    failUsage("--name and --content/--content-file/--content-stdin are mutually exclusive (--name becomes one text token; content carries the whole contentAst)");
  }
  if (options.content !== undefined) return parseContentAstOption(options.content);
  if (options.contentFile !== undefined || options.contentStdin === true) {
    const raw = await readTextPayload(io, options.contentFile, options.contentStdin, "--content");
    return parseContentAstOption(raw, options.contentFile !== undefined ? "--content-file" : "--content-stdin");
  }
  return undefined;
}

/** Strict non-negative integer slot index: digits only, no hex/whitespace/trailing junk. */

/**
 * The content grammar's strict check (the retired-key rejection, SCHEMA.md
 * "Content grammar"): a mention stores an optional `customLabel` and never a
 * captured `text`. `what` names the surface in the usage error.
 */
function assertContentAst(value: unknown, what: string): void {
  const result = contentAstSchema.safeParse(value);
  if (result.success) return;
  const issue = result.error.issues[0];
  const path = issue !== undefined && issue.path.length > 0 ? ` at token ${issue.path.join(".")}` : "";
  failUsage(
    `${what}${path}: invalid content token (${issue?.message ?? "shape mismatch"}) — ` +
      "mentions carry an optional customLabel, never a captured text key",
  );
}

/** Flag value that must parse as a non-negative integer (undefined passes through). */
function nonNegativeIntOption(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < 0) failUsage(`${flag} must be a non-negative integer`);
  return value;
}

const UUID_FLAG_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function objectCreate(ctx: CommandContext, options: {
  id?: string;
  isEmbedded?: boolean;
  isClass?: boolean;
  name?: string;
  content?: string;
  contentFile?: string;
  contentStdin?: boolean;
  class?: string[];
  parent?: string;
  stdin?: boolean;
  icon?: string;
  color?: string;
  ifAbsent?: boolean;
  ignoreCase?: boolean;
}): Promise<void> {
  if (options.ifAbsent === true) {
    const classScope = options.class !== undefined && options.class.length > 0;
    if (!classScope && options.parent === undefined) {
      failUsage("object create --if-absent requires a collision scope: --parent <id> and/or --class <id> (without a scope a workspace-wide title match is too dangerous)");
    }
    if (options.name === undefined || options.name.length === 0) {
      failUsage("object create --if-absent requires --name <title> (the exact flattened title to match)");
    }
  }
  let body: Record<string, unknown> = {};
  if (options.stdin === true) {
    if (options.contentFile !== undefined || options.contentStdin === true || options.content !== undefined) {
      failUsage("--stdin and --content/--content-file/--content-stdin are mutually exclusive");
    }
    const raw = await readStdin(ctx.io);
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new CliError(EXIT.usage, "--stdin body is not valid JSON");
    }
    if (body.contentAst !== undefined) assertContentAst(body.contentAst, "--stdin body contentAst");
  }
  // Title-is-content: --name IS single-token content, so a rich --content
  // array and --name cannot combine (the server would see both shapes).
  const contentAst = await resolveContentOption(ctx.io, options);
  if (options.id !== undefined && !UUID_FLAG_PATTERN.test(options.id)) {
    failUsage(`--id expects a UUID (got "${options.id}")`);
  }
  const local = await ctx.local();
  if (options.ifAbsent === true) {
    // Freshness barrier on the read phase: the absence decision must be made
    // against a verified head, never a stale projection (a stale empty read
    // is precisely what turns --if-absent into a duplicate creator).
    await ensureReadFresh(ctx, local);
    const name = options.name!;
    const classIds = options.class ?? [];
    // Scope listing WITHOUT the FTS `q` path: exact flattened-title matching
    // must not depend on tokenization (a punctuation-heavy title can escape
    // the FTS index and falsely read as absence → duplicate creation). The
    // listing is active-only (live nodes; trashed rows never match).
    const listing = local.listObjects({
      ...(options.parent !== undefined ? { parent: options.parent } : {}),
      // A single-class scope narrows the SQL; a multi-class scope filters
      // membership exactly below.
      ...(classIds.length === 1 ? { class: classIds[0]! } : {}),
      limit: 10_000,
    });
    const wanted = options.ignoreCase === true ? name.toLowerCase() : name;
    const matches = listing.objects.filter((object) => {
      if (typeof object.name !== "string") return false;
      const candidate = options.ignoreCase === true ? object.name.toLowerCase() : object.name;
      if (candidate !== wanted) return false;
      if (classIds.length > 0) {
        const carried = Array.isArray(object.classIds) ? object.classIds : [];
        if (!classIds.every((id) => carried.includes(id))) return false;
      }
      if (options.parent !== undefined && object.parentId !== options.parent) return false;
      return true;
    });
    if (matches.length > 1) {
      const candidates = matches.map((match) => ({
        id: match.id,
        parentId: match.parentId ?? null,
        classIds: Array.isArray(match.classIds) ? match.classIds : [],
        name: match.name ?? null,
      }));
      throw new CliError(
        EXIT.conflict,
        `object create --if-absent: ${matches.length} live objects titled "${name}" in scope — refusing to pick one silently (see details.candidates)`,
        { candidates },
      );
    }
    if (matches.length === 1) {
      const existing = matches[0]!;
      // Zero ops enqueued — the existing object is returned as-is.
      emit(ctx, `${String(existing.id)}\n`, { id: existing.id, created: false, object: existing });
      return;
    }
  }
  const created = await local.createObject(
    { ...body, ...buildCreateBody(options), ...(contentAst !== undefined ? { contentAst } : {}) },
  );
  // icon/color ride a follow-up update — the object.create op payload carries
  // no appearance fields (object.update does).
  if (options.icon !== undefined || options.color !== undefined) {
    const refreshed = await local.updateObject(created.id, {
      ...(options.icon !== undefined ? { icon: options.icon } : {}),
      ...(options.color !== undefined ? { color: options.color } : {}),
    });
    await warnIfPushPending(ctx, local);
    emit(ctx, `${created.id}\n`, { id: created.id, object: refreshed.object, ...(options.ifAbsent === true ? { created: true } : {}) });
    return;
  }
  await warnIfPushPending(ctx, local);
  // Non-json prints the new id only (script-friendly).
  emit(ctx, `${created.id}\n`, { ...created, ...(options.ifAbsent === true ? { created: true } : {}) });
}

/**
 * `notees object create --batch` — bulk import from a JSON array on stdin:
 * one create per entry, each entry an object-create body (`name`,
 * `contentAst`, `parentId`, `isEmbedded`, `classIds`, … — each entry's
 * contentAst rides the same client-side content-grammar check as --content).
 * Entries group by parent and groups run concurrently; entries
 * under one parent stay sequential, because child position follows apply
 * order and bulk blocks under a single parent must keep their array order.
 * Human output prints the created ids one per line, in input order.
 * Failures are collected and reported (exit 1) unless --stop-on-error.
 */
async function objectCreateBatch(ctx: CommandContext, options: {
  jobs?: string;
  stopOnError?: boolean;
}): Promise<void> {
  const raw = await readStdin(ctx.io);
  let entries: unknown[];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("not an array");
    entries = parsed;
  } catch {
    throw new CliError(EXIT.usage, "--batch expects a JSON array of create bodies on stdin");
  }
  if (entries.length === 0) failUsage("--batch expects a non-empty JSON array");
  entries.forEach((entry, index) => {
    if (!isRecord(entry)) failUsage(`--batch entry ${index} is not a JSON object`);
    if (entry.contentAst !== undefined) assertContentAst(entry.contentAst, `--batch entry ${index} contentAst`);
  });

  const jobs = Number.parseInt(options.jobs ?? "8", 10);
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) failUsage("--jobs must be an integer between 1 and 32");

  // Group by parent (roots are order-independent — each gets its own group).
  const groups = new Map<string, { body: Record<string, unknown>; index: number }[]>();
  entries.forEach((entry, index) => {
    const body = entry as Record<string, unknown>;
    const key = typeof body.parentId === "string" ? `parent:${body.parentId}` : `root:${index}`;
    const list = groups.get(key) ?? [];
    list.push({ body, index });
    groups.set(key, list);
  });

  const created: { index: number; id: string }[] = [];
  const failures: { index: number; error: string }[] = [];
  let stopped = false;
  const queue = [...groups.values()];
  let done = 0;
  const local = await ctx.local();

  await Promise.all(
    Array.from({ length: Math.min(jobs, queue.length) }, async () => {
      for (let group = queue.shift(); group !== undefined; group = queue.shift()) {
        for (const { body, index } of group) {
          if (stopped) {
            failures.push({ index, error: "skipped (--stop-on-error)" });
            continue;
          }
          try {
            const res = await local.createObject(body, { push: false });
            created.push({ index, id: res.id });
          } catch (error) {
            failures.push({ index, error: error instanceof Error ? error.message : String(error) });
            if (options.stopOnError === true) stopped = true;
          }
          done += 1;
          if (done % 500 === 0) {
            ctx.io.stderr.write(`notees: batch ${done}/${entries.length}\n`);
          }
        }
      }
    }),
  );
  await local.push();

  const ids = [...created].sort((a, b) => a.index - b.index).map((entry) => entry.id);
  const machine = {
    created: ids.length,
    ids,
    failures: [...failures].sort((a, b) => a.index - b.index),
  };
  emit(ctx, ids.map((id) => `${id}\n`).join(""), machine);
  if (failures.length > 0) {
    const detail = machine.failures
      .slice(0, 5)
      .map((failure) => `#${failure.index}: ${failure.error}`)
      .join("; ");
    throw new CliError(
      EXIT.domain,
      `--batch: ${failures.length}/${entries.length} failed (${detail}${failures.length > 5 ? "; …" : ""})`,
      machine,
    );
  }
}

/**
 * `notees object children <id>` — direct children in child-position order
 * (both render zones: main children and inline body blocks), wrapping the
 * endpoint the editor's bullet renderer reads. The endpoint returns the full
 * child list in one response (it is unpaginated server-side), so the
 * windowing flags slice client-side: `--offset`/`--limit` page the listing,
 * `--count` prints just the cardinality, and `--fields` projects each row to
 * the named keys (`id` is always kept). The machine surface reports `total`
 * (the un-sliced count) alongside the window.
 */
function kindWithLinkHint(row: Record<string, unknown>): string {
  const base = renderKindLabel(row as { isClass?: boolean; isEmbedded?: boolean; parentId?: string | null });
  return row.titleKind === "link" ? `${base} (link)` : base;
}

function renderedBlocks(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return "(none)\n";
  return `${rows
    .map((row) => `${String(row.id)}  (${kindWithLinkHint(row)})\n  ${String(row.rendered ?? "").replace(/\n/g, "\n  ")}`)
    .join("\n\n")}\n`;
}

async function objectChildren(ctx: CommandContext, id: string, options: {
  limit?: string;
  offset?: string;
  count?: boolean;
  fields?: string;
  format?: string;
}): Promise<void> {
  const format = parseContentFormat(options.format);
  const local = await ctx.local();
  await ensureReadFresh(ctx, local);
  const body = await local.getChildrenFresh(id);
  const all = body.children;
  if (options.count === true) {
    emit(ctx, `${all.length}\n`, { id, count: all.length });
    return;
  }
  const offset = nonNegativeIntOption(options.offset, "--offset") ?? 0;
  const limit = nonNegativeIntOption(options.limit, "--limit");
  let children = all.slice(offset);
  if (limit !== undefined) children = children.slice(0, limit);
  if (format !== undefined) children = children.map((child) => withRenderedContent(local, child, format));

  let fields: string[] | undefined;
  if (options.fields !== undefined) {
    const wanted = options.fields.split(",").map((name) => name.trim()).filter((name) => name.length > 0);
    if (wanted.length === 0) failUsage("--fields expects a comma-separated list of keys");
    fields = wanted;
    children = children.map((child) => {
      const projected: Record<string, unknown> = {};
      for (const name of wanted) {
        if (name in child) projected[name] = child[name];
      }
      if (!("id" in projected) && typeof child.id === "string") projected.id = child.id;
      return projected;
    });
  }

  const machine: Record<string, unknown> = {
    children,
    total: all.length,
    ...(offset > 0 ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };

  if (fields !== undefined) {
    const header = fields.includes("id") ? fields : [...fields, "id"];
    const cell = (value: unknown): string =>
      value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
    const rows = children.map((child) => header.map((name) => cell(child[name])));
    const suffix =
      offset > 0 || limit !== undefined
        ? `# showing ${children.length} of ${all.length} children (offset ${offset}${limit !== undefined ? `, limit ${limit}` : ""})\n`
        : "";
    emit(ctx, `${formatTable([header.map((name) => name.toUpperCase()), ...rows])}\n${suffix}`, machine);
    return;
  }

  if (format !== undefined && ctx.opts.json !== true) {
    emit(ctx, renderedBlocks(children), machine);
    return;
  }
  const displayNames = await resolveNamelessDisplayNames(ctx, children);
  const rows = children.map((child) => [
    displayNames.get(String(child.id)) ??
      (typeof child.name === "string" && child.name.length > 0 ? child.name : "(untitled)"),
    kindWithLinkHint(child),
    String(child.id),
  ]);
  const suffix =
    offset > 0 || limit !== undefined
      ? `# showing ${children.length} of ${all.length} children (offset ${offset}${limit !== undefined ? `, limit ${limit}` : ""})\n`
      : "";
  emit(ctx, `${formatTable([["NAME", "KIND", "ID"], ...rows])}\n${suffix}`, machine);
}

/**
 * `notees object restore <id>…` — bring trashed nodes back (whole-tree per
 * the object.restore op; descendants trashed independently stay trashed).
 * Ids apply sequentially; a permanently deleted id fails loud (exit 1).
 */
async function objectRestore(ctx: CommandContext, ids: string[]): Promise<void> {
  if (ids.length === 0) failUsage("object restore requires at least one id");
  // Ids arrive verbatim from the shell — a CRLF-batch file hands us
  // "\r"-laden arguments that fail as "does not exist"; trim each.
  const cleanIds = ids.map((raw) => raw.trim());
  if (cleanIds.some((id) => id.length === 0)) failUsage("object restore received an empty id");
  const restored: Array<Record<string, unknown>> = [];
  const local = await ctx.local();
  for (const id of cleanIds) {
    const body = await local.restoreObject(id);
    restored.push(body.object as Record<string, unknown>);
  }
  await warnIfPushPending(ctx, local);
  emit(
    ctx,
    restored.map((object) => `${String(object.id)}\n`).join(""),
    { restored: restored.map((object) => object.id), objects: restored },
  );
}

/** The merge plan summary — the server's POST /objects/:id/merge contract. */
interface MergeSummary {
  childrenMoved: number;
  classesRemapped: number;
  tagsRemapped: number;
  propertiesCopied: number;
  propertiesSkipped: number;
  contentLinksRewritten: number;
  propertyValuesRewritten: number;
  aliasesRepointed: number;
  collectionsRemapped: number;
  fieldsCopied: number;
}

/** One human line per nonzero plan count ("nothing to remap" when empty). */
function renderMergeSummaryLines(summary: MergeSummary): string[] {
  const lines: string[] = [];
  if (summary.childrenMoved > 0) lines.push(`${summary.childrenMoved} children moved`);
  if (summary.classesRemapped > 0 || summary.tagsRemapped > 0) {
    lines.push(`${summary.classesRemapped} classes + ${summary.tagsRemapped} tags remapped`);
  }
  if (summary.propertiesCopied > 0) {
    lines.push(
      `${summary.propertiesCopied} properties copied` +
        (summary.propertiesSkipped > 0 ? ` (${summary.propertiesSkipped} skipped — target already had a value)` : ""),
    );
  } else if (summary.propertiesSkipped > 0) {
    lines.push(`${summary.propertiesSkipped} properties kept (target already had values)`);
  }
  if (summary.contentLinksRewritten > 0) lines.push(`${summary.contentLinksRewritten} pages' mentions retargeted`);
  if (summary.propertyValuesRewritten > 0) lines.push(`${summary.propertyValuesRewritten} property references retargeted`);
  if (summary.aliasesRepointed > 0) lines.push(`${summary.aliasesRepointed} aliases repointed`);
  if (summary.collectionsRemapped > 0) lines.push(`${summary.collectionsRemapped} collections remapped`);
  if (summary.fieldsCopied > 0) lines.push(`${summary.fieldsCopied} fields copied`);
  return lines.length > 0 ? lines : ["nothing to remap"];
}

async function objectMerge(
  ctx: CommandContext,
  sourceRef: string,
  targetRef: string,
  options: { dryRun?: boolean; yes?: boolean; expect?: string },
): Promise<void> {
  // No client-side guard for source === target: the server's merge planner
  // owns the guards (self-merge, descendant target, class/trashed roles) and
  // answers them as 422 → exit 1 (domain) with its message.
  const local = await ctx.local();
  const named = async (ref: string): Promise<{ id: string; name: string }> => {
    const body = await local.getObject(ref);
    const object = body.object as { id: string; name?: string | null };
    return { id: object.id, name: object.name ?? object.id };
  };
  const source = await named(sourceRef);
  const target = await named(targetRef);
  const plan = { source, target };
  const preview = `merge "${source.name}" into "${target.name}" — children move, references retarget, the source trashes`;
  if (options.dryRun === true) {
    const res = (await local.mergeObjects(source.id, target.id, {
      dryRun: true,
    })) as { dryRun: boolean; summary: MergeSummary; fingerprint: string };
    const human =
      `dry run: ${preview}\n` +
      renderMergeSummaryLines(res.summary).map((line) => `  ${line}`).join("\n") +
      `\n  fingerprint: ${res.fingerprint}\n`;
    emit(ctx, human, {
      ...plan,
      dryRun: true,
      summary: res.summary,
      fingerprint: res.fingerprint,
    });
    return;
  }
  await confirmDestructive(ctx, options, {
    preview: `About to merge: ${preview}.`,
    refusal: `Refusing to merge: ${preview}.\nRe-run with --yes to proceed (or --dry-run to inspect).\n`,
    detail: { plan },
  });
  const res = (await local.mergeObjects(source.id, target.id, {
    dryRun: false,
    ...(options.expect !== undefined ? { expectFingerprint: options.expect } : {}),
  })) as { merged: boolean; targetId: string; summary: MergeSummary };
  await warnIfPushPending(ctx, local);
  const human =
    renderMergeSummaryLines(res.summary).map((line) => `  ${line}`).join("\n") +
    `\nMerged "${source.name}" into "${target.name}"\n`;
  emit(ctx, human, {
    ...plan,
    merged: res.merged,
    targetId: res.targetId,
    summary: res.summary,
  });
}

/**
 * `notees object upsert` — find-or-create by exact title (case-insensitive)
 * within optional scopes (--class, --parent). Zero matches → create with
 * the same flags as `object create`; one → print its id, no write; many →
 * usage error telling the caller to narrow the scopes. Lets import scripts
 * re-run without duplicating nodes.
 */
async function objectUpsert(ctx: CommandContext, options: {
  name?: string;
  class?: string[];
  parent?: string;
  isEmbedded?: boolean;
}): Promise<void> {
  const name = options.name ?? "";
  const wanted = name.trim().toLowerCase();
  if (wanted.length === 0) failUsage("object upsert requires a non-empty --name");
  const classIds = options.class ?? [];
  // Title lookup rides the local object listing (exact-name filter
  // client-side); a single-class scope narrows the query.
  const body = await (await ctx.local()).listObjects({
    q: name,
    ...(classIds.length === 1 ? { class: classIds[0] } : {}),
    limit: 500,
  });
  const matches = body.objects.filter((object) => {
    if (typeof object.name !== "string" || object.name.trim().toLowerCase() !== wanted) return false;
    const classes = Array.isArray(object.classIds) ? object.classIds : [];
    if (classIds.length > 0 && !classIds.every((id) => classes.includes(id))) return false;
    if (options.parent !== undefined && object.parentId !== options.parent) return false;
    return true;
  });
  if (matches.length > 1) {
    const shown = matches
      .map((match) => String(match.id))
      .slice(0, 5)
      .join(", ");
    failUsage(
      `upsert ambiguous: ${matches.length} objects named "${name}" in scope — narrow with --class/--parent ` +
        `(matches: ${shown}${matches.length > 5 ? ", …" : ""})`,
    );
  }
  if (matches.length === 1) {
    const existing = matches[0]!;
    emit(ctx, `${String(existing.id)}\n`, { id: existing.id, created: false, object: existing });
    return;
  }
  const createBody = buildCreateBody({
    name,
    class: classIds,
    ...(options.parent !== undefined ? { parent: options.parent } : {}),
    ...(options.isEmbedded !== undefined ? { isEmbedded: options.isEmbedded } : {}),
  });
  const local = await ctx.local();
  const created = await local.createObject(createBody);
  await warnIfPushPending(ctx, local);
  emit(ctx, `${created.id}\n`, { ...created, created: true });
}

async function objectUpdate(ctx: CommandContext, id: string, options: {
  name?: string;
  content?: string;
  contentFile?: string;
  contentStdin?: boolean;
  isEmbedded?: boolean;
  icon?: string;
  color?: string;
}): Promise<void> {
  const body: Record<string, unknown> = {};
  const contentAst = await resolveContentOption(ctx.io, options);
  // Title-is-content: --name rewrites the node's text content (its title).
  if (options.name !== undefined) {
    body.contentAst = [{ type: "text", text: options.name }];
  }
  if (contentAst !== undefined) body.contentAst = contentAst;
  // Promotion/demotion: flip the embedding flag between the standalone
  // Page role (false) and the embedded Block role (true).
  if (options.isEmbedded !== undefined) body.isEmbedded = options.isEmbedded;
  if (options.icon !== undefined) body.icon = options.icon;
  if (options.color !== undefined) {
    // Color grammar (SCHEMA.md): preset token or #RRGGBB; "none" clears.
    body.color = options.color.toLowerCase() === "none" ? null : options.color;
  }
  if (Object.keys(body).length === 0) {
    failUsage("object update requires at least one of --name, --content, --content-file, --content-stdin, --isEmbedded, --icon, --color");
  }
  const local = await ctx.local();
  const updated = await local.updateObject(id, body);
  await warnIfPushPending(ctx, local);
  emit(ctx, `${JSON.stringify(updated.object, null, 2)}\n`, updated, { jsonWhenPiped: true });
}

/**
 * `notees object update --batch --stdin` — bulk field updates from a JSON
 * array of `{ id | objectId, name?, content?, contentAst?, isEmbedded?, icon?, color? }`.
 * Every entry is structurally pre-validated (exit 2 BEFORE ANY write — record
 * shape, id presence, content grammar, field typing); valid entries then
 * apply SEQUENTIALLY through the session write queue (input order preserved;
 * `--jobs` governs validation/lookup parallelism only, never concurrent
 * writes) and push ONCE at the end. Failure model matches `object create
 * --batch` / `property set --batch`: per-item `failures` collected, exit 1
 * when any fail unless `--stop-on-error` (later items marked skipped).
 * All-or-nothing subtree builds remain `notees import tree`.
 */
async function objectUpdateBatch(ctx: CommandContext, options: {
  jobs?: string;
  stopOnError?: boolean;
}): Promise<void> {
  const raw = await readStdin(ctx.io);
  let entries: unknown[];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("not an array");
    entries = parsed;
  } catch {
    throw new CliError(EXIT.usage, "--batch expects a JSON array of { id | objectId, ...update fields } on stdin");
  }
  if (entries.length === 0) failUsage("--batch expects a non-empty JSON array");

  // Structural pre-validation — any malformed entry exits 2 with zero writes.
  const plans: { index: number; id: string; body: Record<string, unknown> }[] = [];
  entries.forEach((entry, index) => {
    if (!isRecord(entry)) failUsage(`--batch entry ${index} is not a JSON object`);
    const id = typeof entry.id === "string" && entry.id.length > 0
      ? entry.id
      : typeof entry.objectId === "string" && entry.objectId.length > 0
        ? entry.objectId
        : undefined;
    if (id === undefined) failUsage(`--batch entry ${index} requires a non-empty "id" (or "objectId")`);
    const body: Record<string, unknown> = {};
    if (entry.name !== undefined) {
      if (typeof entry.name !== "string") failUsage(`--batch entry ${index}: "name" must be a string`);
      if (entry.content !== undefined || entry.contentAst !== undefined) {
        failUsage(`--batch entry ${index}: "name" and "content"/"contentAst" are mutually exclusive (--name becomes one text token; content carries the whole contentAst)`);
      }
      body.contentAst = [{ type: "text", text: entry.name }];
    }
    if (entry.content !== undefined && entry.contentAst !== undefined) {
      failUsage(`--batch entry ${index}: "content" and "contentAst" are mutually exclusive`);
    }
    if (entry.contentAst !== undefined) {
      assertContentAst(entry.contentAst, `--batch entry ${index} contentAst`);
      body.contentAst = entry.contentAst;
    }
    if (entry.content !== undefined) {
      if (typeof entry.content !== "string") failUsage(`--batch entry ${index}: "content" must be a JSON string of the contentAst token array`);
      body.contentAst = parseContentAstOption(entry.content, `--batch entry ${index} content`);
    }
    if (entry.isEmbedded !== undefined) {
      if (typeof entry.isEmbedded !== "boolean") failUsage(`--batch entry ${index}: "isEmbedded" must be a boolean`);
      body.isEmbedded = entry.isEmbedded;
    }
    if (entry.icon !== undefined) {
      if (typeof entry.icon !== "string") failUsage(`--batch entry ${index}: "icon" must be a string`);
      body.icon = entry.icon;
    }
    if (entry.color !== undefined) {
      if (typeof entry.color !== "string") failUsage(`--batch entry ${index}: "color" must be a string (preset token or #RRGGBB; "none" clears)`);
      body.color = entry.color.toLowerCase() === "none" ? null : entry.color;
    }
    if (Object.keys(body).length === 0) {
      failUsage(`--batch entry ${index} carries no update fields (one of: name, content, contentAst, isEmbedded, icon, color)`);
    }
    plans.push({ index, id, body });
  });

  const jobs = Number.parseInt(options.jobs ?? "8", 10);
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) failUsage("--jobs must be an integer between 1 and 32");

  const local = await ctx.local();
  const updated: { index: number; id: string }[] = [];
  const failures: { index: number; error: string }[] = [];
  let stopped = false;
  for (const plan of plans) {
    if (stopped) {
      failures.push({ index: plan.index, error: "skipped (--stop-on-error)" });
      continue;
    }
    try {
      await local.updateObject(plan.id, plan.body, { push: false });
      updated.push({ index: plan.index, id: plan.id });
    } catch (error) {
      failures.push({ index: plan.index, error: error instanceof Error ? error.message : String(error) });
      if (options.stopOnError === true) stopped = true;
    }
  }
  await local.push();

  const ids = updated.map((entry) => entry.id);
  const machine = {
    updated: ids.length,
    ids,
    failures: [...failures].sort((a, b) => a.index - b.index),
  };
  emit(ctx, ids.map((entryId) => `${entryId}\n`).join(""), machine);
  if (failures.length > 0) {
    const detail = machine.failures
      .slice(0, 5)
      .map((failure) => `#${failure.index}: ${failure.error}`)
      .join("; ");
    throw new CliError(
      EXIT.domain,
      `--batch: ${failures.length}/${entries.length} failed (${detail}${failures.length > 5 ? "; …" : ""})`,
      machine,
    );
  }
}

/**
 * Render-state vocabulary for human output (Revision 11): the booleans read
 * as the retired page/block/class words — a class node is a "class", a
 * non-class node with document chrome (parentless or render-bit set) is a
 * "page", and a parented node with the bit unset is a "block".
 */
function renderKindLabel(node: { isClass?: boolean; isEmbedded?: boolean; parentId?: string | null }): string {
  if (node.isClass === true) return "class";
  if (node.isClass === false) {
    return node.parentId === null || node.isEmbedded === false ? "page" : "block";
  }
  return "object";
}

/**
 * Rich-token display names for the NAME column (title-is-content): the API
 * `name` flattens text tokens only, so a node whose content is just a rich
 * token — a lone mention, a class chip, math — arrives name-less and used to
 * read as "(untitled)". A mention stores no link text by design (the label
 * resolves at render time), so the flatten needs the target's CURRENT title.
 * The resolution is never stored: a rename re-resolves on the next read, and
 * an unresolvable target contributes nothing — exactly like the web mention
 * chip ("when possible").
 */

/** Every mention target in a contentAst (quotes/headings recurse), deduped. */
function mentionTargetIds(ast: unknown): string[] {
  const out: string[] = [];
  const walk = (tokens: unknown): void => {
    if (!Array.isArray(tokens)) return;
    for (const token of tokens) {
      if (typeof token !== "object" || token === null) continue;
      const candidate = token as { type?: unknown; targetNodeId?: unknown; children?: unknown };
      if (candidate.type === "mention" && typeof candidate.targetNodeId === "string") out.push(candidate.targetNodeId);
      if (Array.isArray(candidate.children)) walk(candidate.children);
    }
  };
  walk(ast);
  return [...new Set(out)];
}

/**
 * Resolve a batch of node ids to their current API names (one GET per id —
 * the `object get --ids` precedent; failures stay absent so a trashed or
 * unreadable target degrades to "no prose", never a failed listing).
 */
async function fetchObjectNames(ctx: CommandContext, ids: readonly string[]): Promise<Map<string, string>> {
  const local = await ctx.local();
  const names = new Map<string, string>();
  const queue = [...ids];
  await Promise.all(
    Array.from({ length: Math.min(8, queue.length) }, async () => {
      for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        try {
          const body = await local.getObject(id);
          if (typeof (body.object as { name?: string | null }).name === "string") {
            const name = (body.object as { name?: string | null }).name!;
            if (name.length > 0) names.set(id, name);
          }
        } catch {
          // unresolvable target → the mention contributes nothing
        }
      }
    }),
  );
  return names;
}

/**
 * Display name for every NAME-less row of a table listing, derived from the
 * row's rich tokens with mentions resolved live. Rows that carry no
 * contentAst (the list endpoint's summary projection) are content-read in
 * ONE batched query first — at trash scale (tens of thousands of rows) the
 * one-get-per-row shape was a minutes-long listing. Returns only the
 * name-less rows: named rows render their API name unchanged.
 */
async function resolveNamelessDisplayNames(
  ctx: CommandContext,
  rows: Array<Record<string, unknown>>,
): Promise<Map<string, string>> {
  const local = await ctx.local();
  const nameless = rows.filter((row) => typeof row.name !== "string" || row.name.length === 0);
  const targets = new Set<string>();
  const needsAst = new Map<string, Record<string, unknown>>();
  for (const row of nameless) {
    if (row.contentAst === undefined) needsAst.set(String(row.id), row);
    else for (const target of mentionTargetIds(row.contentAst)) targets.add(target);
  }
  // One query for every name-less row's content — a row the listing raced
  // out of existence stays name-less (the old per-row getObject's catch).
  const asts = local.contentsFor([...needsAst.keys()]);
  for (const [id, row] of needsAst) {
    const ast = asts.get(id);
    if (ast === undefined) continue;
    row.contentAst = ast;
    for (const target of mentionTargetIds(ast)) targets.add(target);
  }
  const mentionNames = await fetchObjectNames(ctx, [...targets]);
  const resolved = new Map<string, string>();
  for (const row of nameless) {
    const derived = fullTitleOf(
      {
        id: String(row.id),
        isClass: row.isClass === true,
        isEmbedded: row.isEmbedded === true,
        contentAst: Array.isArray(row.contentAst) ? (row.contentAst as ContentAst) : null,
        classIds: Array.isArray(row.classIds) ? (row.classIds as string[]) : [],
      },
      undefined,
      (targetNodeId) => mentionNames.get(targetNodeId) ?? null,
    );
    resolved.set(String(row.id), derived.length > 0 ? derived : "(untitled)");
  }
  return resolved;
}

async function objectDelete(ctx: CommandContext, rawId: string, options: { permanent?: boolean; yes?: boolean }): Promise<void> {
  const id = rawId.trim();
  if (id.length === 0) failUsage("object delete received an empty id");
  const permanent = options.permanent === true;
  if (options.yes !== true) {
    // Blast-radius preview — the confirm seam prompts y/N only on an
    // interactive TTY; --json / non-tty keep the byte-identical refusal.
    let preview: { name?: string | null; isClass?: boolean; isEmbedded?: boolean } = {};
    try {
      const fetched = await (await ctx.local()).getObject(id);
      preview = fetched.object as { name?: string | null; isClass?: boolean; isEmbedded?: boolean };
    } catch (error) {
      if (error instanceof CliError && error.exitCode === EXIT.domain) throw error;
      throw error;
    }
    const scope = permanent ? "permanently delete (unrecoverable)" : "move to trash";
    const label = preview.name !== null && preview.name !== undefined && preview.name.length > 0 ? `"${preview.name}"` : id;
    await confirmDestructive(ctx, options, {
      preview: `About to ${scope} ${label} (${renderKindLabel(preview)}).`,
      refusal:
        `Refusing to ${scope} ${label} (${renderKindLabel(preview)}) without confirmation.\n` +
        `Re-run with --yes to proceed. Deleted object id: ${id}\n`,
      detail: { preview },
    });
  }
  const local = await ctx.local();
  const result = await local.deleteObject(id, { permanent });
  await warnIfPushPending(ctx, local);
  emit(ctx, `deleted ${result.id}${result.permanent ? " (permanent)" : ""}\n`, result);
}

/**
 * Flatten a stored content column for the duplicates audit's human line:
 * chrome rows store the flattened text (a JSON string), embedded rows the
 * token array — either way the preview is the joined text.
 */
function contentPreview(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const text =
      typeof parsed === "string"
        ? parsed
        : Array.isArray(parsed)
          ? parsed
              .map((token) =>
                token !== null && typeof token === "object" && "text" in token
                  ? String((token as { text?: unknown }).text ?? "")
                  : "",
              )
              .join("")
          : "";
    return text.length > 60 ? `${text.slice(0, 60)}…` : text;
  } catch {
    return raw.slice(0, 60);
  }
}

/**
 * `notees object duplicates` — the exact-twin audit (read-only): clusters of
 * live nodes sharing a parent, an identical class/tag set, and identical
 * stored content — the shape a bulk import with a broken find-or-create
 * mints. Collapse a cluster with `notees object merge <source> <target>`.
 */
async function objectDuplicates(ctx: CommandContext, options: { minCluster?: string }): Promise<void> {
  const minCluster = options.minCluster !== undefined ? Number.parseInt(options.minCluster, 10) : 2;
  if (!Number.isFinite(minCluster) || minCluster < 2) failUsage("--min-cluster must be an integer >= 2");
  const local = await ctx.local();
  const { clusters } = local.duplicateClusters({ minCluster });
  const lines: string[] = [];
  for (const cluster of clusters) {
    lines.push(
      `${cluster.count} × "${contentPreview(cluster.content)}" (parent ${cluster.parentId ?? "root"}` +
        `${cluster.classIds.length > 0 ? `, classes ${cluster.classIds.join(", ")}` : ""}):`,
    );
    for (const node of cluster.nodes) {
      lines.push(`  ${node.id}${node.createdAt !== null ? `  created ${node.createdAt}` : ""}`);
    }
  }
  emit(
    ctx,
    clusters.length === 0 ? "no exact-duplicate clusters\n" : `${lines.join("\n")}\n`,
    { total: clusters.length, clusters },
  );
}

/**
 * `notees trash empty` — the web Trash hub's "Empty trash" gesture: emit the
 * `trash.empty` op, which permanently deletes EVERY soft-trashed subtree at
 * apply time (the subtree rides each root, like `object.delete {permanent:
 * true}`). Preview-first like the per-object permanent delete.
 */
async function trashEmpty(ctx: CommandContext, options: { yes?: boolean }): Promise<void> {
  const local = await ctx.local();
  const trashed = local.trashedRootCount();
  if (trashed === 0) {
    emit(ctx, "trash is already empty\n", { emptied: 0 });
    return;
  }
  if (options.yes !== true) {
    await confirmDestructive(ctx, options, {
      preview: `About to permanently delete ${trashed} trashed object${trashed === 1 ? "" : "s"} (unrecoverable).`,
      refusal:
        `Refusing to empty the trash (${trashed} trashed objects) without confirmation.\n` +
        "Re-run with --yes to proceed.\n",
      detail: { trashed },
    });
  }
  const result = await local.emptyTrash();
  await warnIfPushPending(ctx, local);
  emit(
    ctx,
    `trash emptied — ${result.emptied} object${result.emptied === 1 ? "" : "s"} permanently deleted\n`,
    result,
  );
}

async function objectList(ctx: CommandContext, options: {
  isClass?: boolean;
  isEmbedded?: boolean;
  /** The explicit twin of --isEmbedded — surfaces the row-visibility trap. */
  embedded?: boolean;
  /** The explicit twin of --trashed — the inactive (trashed) rows. */
  inactive?: boolean;
  class?: string[];
  parent?: string;
  trashed?: boolean;
  q?: string;
  property?: string;
  limit?: string;
  cursor?: string;
  all?: boolean;
  format?: string;
}): Promise<void> {
  const format = parseContentFormat(options.format);
  const classes = options.class ?? [];
  // Row-visibility map (the --all trap): the bare listing is ACTIVE rows of
  // every render kind — classes, standalone pages, AND embedded blocks —
  // unless narrowed; trashed rows are never in it. --embedded/--inactive are
  // the explicit spellings of --isEmbedded/--trashed, combinable with --all.
  const isEmbedded = options.isEmbedded ?? (options.embedded === true ? true : undefined);
  const trashed = options.trashed === true || options.inactive === true ? true : undefined;
  // --all follows the pagination cursor to exhaustion (server page size,
  // defaulting to its 500 max so big workspaces take few round trips).
  const limit =
    options.limit !== undefined
      ? Number.parseInt(options.limit, 10)
      : options.all === true
        ? 500
        : undefined;
  const pageParams = {
    ...(options.isClass !== undefined ? { isClass: options.isClass } : {}),
    ...(isEmbedded !== undefined ? { isEmbedded } : {}),
    ...(classes.length === 1 ? { class: classes[0]! } : {}),
    ...(options.parent !== undefined ? { parent: options.parent } : {}),
    ...(trashed !== undefined ? { trashed: true as const } : {}),
    ...(options.q !== undefined ? { q: options.q } : {}),
    ...(options.property !== undefined ? { property: options.property } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
  const objects: Array<Record<string, unknown>> = [];
  let cursor = options.cursor;
  let nextCursor: string | null | undefined;
  const local = await ctx.local();
  await ensureReadFresh(ctx, local);
  do {
    const body = await local.listObjects({ ...pageParams, ...(cursor !== undefined ? { cursor } : {}) });
    objects.push(...(body.objects as unknown as Array<Record<string, unknown>>));
    nextCursor = body.nextCursor ?? null;
    cursor = body.nextCursor ?? undefined;
  } while (options.all === true && cursor !== undefined);
  const renderedObjects = format !== undefined ? objects.map((object) => withRenderedContent(local, object, format)) : objects;
  const machine = {
    ...(ctx.freshTarget !== undefined ? { verifiedAtSeq: ctx.freshTarget.verifiedAtSeq } : {}),
    ...(ctx.freshTarget !== undefined ? { verifiedAtSeq: ctx.freshTarget.verifiedAtSeq } : {}), objects: renderedObjects, nextCursor: options.all === true ? null : (nextCursor ?? null) };
  if (format !== undefined && ctx.opts.json !== true) {
    emit(ctx, renderedBlocks(renderedObjects), machine);
    return;
  }
  const displayNames = await resolveNamelessDisplayNames(ctx, renderedObjects);
  const rows = renderedObjects.map((object) => [
    displayNames.get(String(object.id)) ??
      (typeof object.name === "string" && object.name.length > 0 ? object.name : "(untitled)"),
    kindWithLinkHint(object),
    String(object.id),
  ]);
  emit(ctx, `${formatTable([["NAME", "KIND", "ID"], ...rows])}\n`, machine);
}

async function search(ctx: CommandContext, queryText: string, options: { isClass?: boolean; isEmbedded?: boolean }): Promise<void> {
  // Plain text runs a local FTS query over the derived store; query-language
  // syntax (class:, prop:…, AND/OR/NOT, quotes — see looksLikeQueryLanguage)
  // compiles to a QueryAST and executes locally too. DSL parse errors
  // fail loud (exit 2) with the parser's message — never silently degraded
  // to a text search.
  const local = await ctx.local();
  await ensureReadFresh(ctx, local);
  // Projection-readiness advisory (the reindex-observability slice): while
  // the server's derived projection rebuilds, freshly synced stores answer
  // incompletely — say so on stderr, never block the search.
  try {
    const workspaceId = await ctx.client.workspaceId();
    if (workspaceId !== undefined) {
      const readiness = await ctx.client.getProjectionReadiness(workspaceId);
      if (readiness !== null && !readiness.ready) {
        ctx.io.stderr.write(
          "notees: warning — the server's search index is rebuilding; results may be incomplete " +
            "(the web app's Sync details → Rebuild server index is the remedy)\n",
        );
      }
    }
  } catch {
    // Advisory only — readiness must never break a search.
  }
  if (!looksLikeQueryLanguage(queryText)) {
    const body = await local.searchObjects({
      q: queryText,
      ...(options.isClass !== undefined ? { isClass: options.isClass } : {}),
      ...(options.isEmbedded !== undefined ? { isEmbedded: options.isEmbedded } : {}),
    });
    const machine = { ...body, ...(ctx.freshTarget !== undefined ? { verifiedAtSeq: ctx.freshTarget.verifiedAtSeq } : {}) };
    emit(ctx, `${JSON.stringify(machine, null, 2)}\n`, machine);
    return;
  }
  const ast = await compileQueryLanguage(ctx, queryText, local);
  const body = (await local.runQueryAst(ast)) as { ids: string[]; rows: SearchRow[] };
  const rows = body.rows ?? [];
  const machine = { ...body, ...(ctx.freshTarget !== undefined ? { verifiedAtSeq: ctx.freshTarget.verifiedAtSeq } : {}) };
  const human = rows.length === 0
    ? "no results\n"
    : `${rows.map((row) => `${row.name ?? row.id}  (${renderKindLabel(row)})`).join("\n")}\n`;
  emit(ctx, human, machine);
}

interface SearchRow {
  id: string;
  isClass: boolean;
  isEmbedded: boolean;
  parentId: string | null;
  name: string | null;
}

/**
 * DSL → AST for `notees search`: resolve class/schema names via the classes
 * and property-schemas listings, and `linked:` node names via the local
 * name resolver (prefetched — the parser's resolver interface is synchronous).
 * The query compiler is TypeScript, so the compile happens here; execution
 * runs against the local derived store. Resolvers also pass uuids through
 * verbatim (name-or-uuid refs, like the object's own --class filter), so
 * scripts can query by id without knowing display names.
 */
async function compileQueryLanguage(ctx: CommandContext, text: string, local?: LocalWorkspace): Promise<QueryAst> {
  const session = local ?? (await ctx.local());
  const [{ classes }, { propertySchemas }] = await Promise.all([
    session.listClasses() as unknown as Promise<{ classes: { id: string; name: string }[] }>,
    Promise.resolve(session.listPropertySchemas() as { propertySchemas: { id: string; name: string }[] }),
  ]);
  const classIds = new Map(classes.map((klass) => [klass.name.toLowerCase(), klass.id]));
  const schemaIds = new Map(propertySchemas.map((schema) => [schema.name.toLowerCase(), schema.id]));

  // linked:<name> resolution through the local name resolver.
  // Uuid refs resolve by passthrough — no name lookup needed (or possible).
  const nodeIds = new Map<string, string>();
  for (const name of extractLinkedNames(text)) {
    const wanted = name.toLowerCase();
    if (nodeIds.has(wanted) || CLASS_UUID_PATTERN.test(name)) continue;
    try {
      nodeIds.set(wanted, session.resolveName(name).id);
    } catch {
      // unresolved linked: name stays unresolvable — the parser reports it
    }
  }

  try {
    return parseQueryLanguage(text, {
      resolvers: {
        resolveClass: (name) => classIds.get(name.toLowerCase()) ?? (CLASS_UUID_PATTERN.test(name) ? name : undefined),
        resolvePropertySchema: (name) =>
          schemaIds.get(name.toLowerCase()) ?? (PROPERTY_UUID_PATTERN.test(name) ? name : undefined),
        resolveNode: (name) => nodeIds.get(name.toLowerCase()) ?? (CLASS_UUID_PATTERN.test(name) ? name : undefined),
      },
      knownFields: propertySchemas.map((schema) => schema.name),
    });
  } catch (error) {
    throw new CliError(EXIT.usage, `invalid query: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const LINKED_NAME_PATTERN = /\blinked\s*(?::|!=)\s*("([^"]*)"|'([^']*)'|[^\s)]+)/gi;

/** Names referenced by `linked:` / `linked!=` clauses (for the prefetch pass). */
function extractLinkedNames(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(LINKED_NAME_PATTERN)) {
    const name = match[2] ?? match[3] ?? match[1];
    if (name !== undefined && name !== "") names.push(name);
  }
  return names;
}

interface ApiClassRow {
  id: string;
  name: string;
  memberCount: number;
  parentClassIds: string[];
}

/** One node of the `--tree` machine surface (nested, additive-only field). */
interface ClassTreeNode {
  id: string;
  name: string;
  memberCount: number;
  children: ClassTreeNode[];
}

const displayClassName = (name: string): string => (name.length > 0 ? name : "(untitled)");

/**
 * The `--tree` view of the class listing: the extends DAG rendered as an
 * indented tree (two spaces per level). Roots are parentless classes; a class
 * extending several parents renders under each, tagged with the others; a
 * cycle on the current path renders `(cycle)` and stops.
 */
function buildClassTree(classes: ApiClassRow[]): { roots: ClassTreeNode[]; lines: string[] } {
  const byId = new Map(classes.map((klass) => [klass.id, klass]));
  const childrenOf = new Map<string, ClassTreeNode[]>();
  const nodeOf = new Map<string, ClassTreeNode>();
  for (const klass of classes) {
    const node: ClassTreeNode = { id: klass.id, name: klass.name, memberCount: klass.memberCount, children: [] };
    nodeOf.set(klass.id, node);
    for (const parentId of klass.parentClassIds ?? []) {
      const siblings = childrenOf.get(parentId) ?? [];
      siblings.push(node);
      childrenOf.set(parentId, siblings);
    }
  }
  const byName = (a: ClassTreeNode, b: ClassTreeNode): number =>
    displayClassName(a.name).localeCompare(displayClassName(b.name));
  const roots = classes
    .filter((klass) => (klass.parentClassIds ?? []).length === 0)
    .map((klass) => nodeOf.get(klass.id)!)
    .sort(byName);
  for (const siblings of childrenOf.values()) siblings.sort(byName);
  // The machine tree nests through the nodes' own children arrays — point
  // them at the sorted adjacency lists (a multi-parent node is shared across
  // its parents' lists; JSON serialization duplicates it, which is intended).
  for (const [id, siblings] of childrenOf) nodeOf.get(id)!.children = siblings;

  const lines: string[] = [];
  const renderNode = (node: ClassTreeNode, depth: number, onPath: Set<string>): void => {
    const indent = "  ".repeat(depth);
    if (onPath.has(node.id)) {
      lines.push(`${indent}${displayClassName(node.name)} (cycle)`);
      return;
    }
    // Other parents beyond the one this rendering hangs under (cycles on the
    // path excluded — the edge back to the ancestor is the cycle itself).
    const otherParents = (byId.get(node.id)?.parentClassIds ?? [])
      .filter((parentId) => !onPath.has(parentId))
      .map((parentId) => displayClassName(byId.get(parentId)?.name ?? parentId))
      .sort((a, b) => a.localeCompare(b));
    const tag = depth > 0 && otherParents.length > 0 ? ` [also under: ${otherParents.join(", ")}]` : "";
    lines.push(`${indent}${displayClassName(node.name)} (${node.memberCount})${tag}`);
    const nextPath = new Set(onPath);
    nextPath.add(node.id);
    for (const child of node.children) renderNode(child, depth + 1, nextPath);
  };
  for (const root of roots) renderNode(root, 0, new Set());
  return { roots, lines };
}

async function classList(ctx: CommandContext, options: { tree?: boolean }): Promise<void> {
  const body = (await (await ctx.local()).listClasses()) as { classes: ApiClassRow[] };
  if (options.tree === true) {
    const { roots, lines } = buildClassTree(body.classes);
    emit(ctx, `${lines.join("\n")}\n`, { ...body, tree: roots });
    return;
  }
  const rows = body.classes.map((klass) => [
    displayClassName(klass.name),
    String(klass.memberCount),
    klass.id,
  ]);
  emit(ctx, `${formatTable([["NAME", "MEMBERS", "ID"], ...rows])}\n`, body);
}

/**
 * Membership listing behind remap/empty/delete-members. Without a parent
 * scope it is the class detail's member list; `--parent` re-queries through
 * the objects endpoint (class × parent filter, cursor-followed) because the
 * class detail payload carries no parent ids. Both read the same derived
 * projection (present OR-Set rows, active nodes).
 */
async function classMembers(ctx: CommandContext, classId: string, parentId?: string): Promise<Array<{ id: string }>> {
  const local = await ctx.local();
  if (parentId === undefined) {
    const detail = (await local.getClass(classId)) as { members: Array<{ id: string }> };
    return detail.members;
  }
  const members: Array<{ id: string }> = [];
  let cursor: string | undefined;
  do {
    const page = await local.listObjects({ class: classId, parent: parentId, limit: 500, ...(cursor !== undefined ? { cursor } : {}) });
    members.push(...(page.objects as Array<{ id: string }>));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return members;
}

/**
 * `notees class remap <from> <to>` — the bulk membership migration verb: move
 * every member of FROM to TO (assign + unassign, idempotent ops), remap
 * extends edges pointing at FROM onto TO, leave the emptied FROM class in
 * place (deletion is a separate, deliberate step). Preview-first like the
 * destructive commands: without --yes an interactive TTY asks y/N over the
 * printed blast radius, a non-interactive run exits 2; --dry-run prints it
 * and exits 0. `--parent` scopes the move to members whose
 * direct parent is the given node (direct-children scope — subtree-wide
 * scoping rides the query language); `--jobs` parallelizes the per-member
 * moves (membership is an OR-Set, so moves are order-free).
 */
async function classRemap(
  ctx: CommandContext,
  fromRef: string,
  toRef: string,
  options: { dryRun?: boolean; yes?: boolean; parent?: string; jobs?: string },
): Promise<void> {
  const from = await resolveClassRef(ctx, fromRef);
  const to = await resolveClassRef(ctx, toRef);
  if (from.id === to.id) failUsage("class remap: from and to are the same class");
  const jobs = Number.parseInt(options.jobs ?? "8", 10);
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) failUsage("--jobs must be an integer between 1 and 32");
  const members = await classMembers(ctx, from.id, options.parent);
  const { classes } = (await (await ctx.local()).listClasses()) as {
    classes: Array<{ id: string; parentClassIds: string[] }>;
  };
  // An extender equal to the target is skipped: remap cannot make TO extend itself.
  const extenders = classes.filter((c) => (c.parentClassIds ?? []).includes(from.id) && c.id !== to.id);
  const plan = {
    from: { id: from.id, name: from.name },
    to: { id: to.id, name: to.name },
    ...(options.parent !== undefined ? { parent: options.parent } : {}),
    members: members.length,
    extenders: extenders.length,
  };
  const scope = options.parent !== undefined ? ` (under parent ${options.parent})` : "";
  const preview = `${plan.members} members of "${from.name}"${scope} → "${to.name}", ${plan.extenders} extends edges remapped (the emptied class stays)`;
  if (options.dryRun === true) {
    emit(ctx, `dry run: ${preview}\n`, { ...plan, dryRun: true });
    return;
  }
  await confirmDestructive(ctx, options, {
    preview: `About to remap: ${preview}.`,
    refusal: `Refusing to remap: ${preview}.\nRe-run with --yes to proceed (or --dry-run to inspect).\n`,
    detail: { plan },
  });
  let moved = 0;
  const failures: Array<{ id: string; error: string }> = [];
  const queue = members.map((member) => member.id);
  const local = await ctx.local();
  await Promise.all(
    Array.from({ length: Math.min(jobs, queue.length) }, async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        try {
          await local.assignClass(id, to.id);
          await local.unassignClass(id, from.id);
          moved += 1;
        } catch (error) {
          failures.push({ id, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }),
  );
  // Extends remap rides the op log — the envelope path every client uses.
  let extendsRemapped = 0;
  if (extenders.length > 0) {
    for (const extender of extenders) {
      await submitEnvelope(ctx, "class.setExtends", {
        classId: extender.id,
        parentClassIds: [...new Set(extender.parentClassIds.map((p) => (p === from.id ? to.id : p)))],
      }, [extender.id], { push: false });
    }
    extendsRemapped = extenders.length;
    await local.push();
  }
  await warnIfPushPending(ctx, local);
  emit(
    ctx,
    `remapped ${moved}/${plan.members} members (${failures.length} failures), ${extendsRemapped}/${plan.extenders} extends\n`,
    { ...plan, moved, failures, extendsRemapped },
  );
}

/**
 * `notees class set-extends <class> <parent…>` — the first-class wrapper for
 * the class.setExtends op (otherwise reachable only through the shell's
 * makeOp). REPLACE semantics: the payload IS the class's full parent set —
 * parents not listed are detached (an empty list detaches all). Preview-first
 * like the bulk verbs: without --yes an interactive TTY asks y/N over the
 * printed resulting parent set, a non-interactive run exits 2; applier guards
 * (cycles, the system-class extends lock) fail loud server-side → exit 1.
 */
async function classSetExtends(
  ctx: CommandContext,
  classRef: string,
  parentRefs: string[],
  options: { yes?: boolean },
): Promise<void> {
  const klass = await resolveClassRef(ctx, classRef);
  const parents: Array<{ id: string; name: string }> = [];
  for (const ref of parentRefs) {
    const parent = await resolveClassRef(ctx, ref);
    if (parent.id === klass.id) failUsage("class set-extends: a class cannot extend itself");
    if (!parents.some((existing) => existing.id === parent.id)) parents.push(parent);
  }
  const parentClassIds = parents.map((parent) => parent.id);
  const plan = {
    class: { id: klass.id, name: klass.name },
    parents: parents.map((parent) => ({ id: parent.id, name: parent.name })),
  };
  const preview =
    `set the extends parents of "${klass.name}" to ${parents.length > 0 ? parents.map((p) => `"${p.name}"`).join(", ") : "(none)"}` +
    " — replaces the FULL parent set (unlisted parents detach)";
  await confirmDestructive(ctx, options, {
    preview: `About to ${preview}.`,
    refusal: `Refusing to ${preview}.\nRe-run with --yes to proceed.\n`,
    detail: { plan },
  });
  // The envelope rides the local-first write seam, the same op-log path as
  // every other client.
  await submitEnvelope(ctx, "class.setExtends", { classId: klass.id, parentClassIds }, [klass.id]);
  emit(
    ctx,
    `extends of "${klass.name}" set to ${parents.length > 0 ? parentClassIds.join(", ") : "(none)"}\n`,
    { ...plan, parentClassIds },
  );
}

/**
 * `notees class render-as <class> <page|block>` — the first-class wrapper for
 * the class-level `parentlessRole` render contract (the web class page's
 * "Render as" control under Standalone instances): where the class's
 * PARENTLESS members live. "page" (the wire default) = document chrome —
 * Pages hub, page pickers, the graph; "block" = full Block-role citizenship —
 * queries, collections, and the search "blocks" scope, out of the Pages hub
 * and the graph. The demote is extends-aware and one-way server-side (a
 * class under a flagged base inherits it; an inherited flag cannot be
 * cleared per level). No REST surface projects the field — the class.update
 * envelope rides the relay batch endpoint, the same write path as every
 * other client; idempotent (LWW scalar, the color contract: presence writes,
 * present-null clears — this command writes explicit values only).
 */
async function classRenderAs(ctx: CommandContext, classRef: string, roleRaw: string): Promise<void> {
  if (roleRaw !== "page" && roleRaw !== "block") {
    failUsage(`class render-as: unknown role "${roleRaw}" — known roles: page, block`);
  }
  const klass = await resolveClassRef(ctx, classRef);
  const parentlessRole: "page" | "block" = roleRaw;
  await submitEnvelope(ctx, "class.update", { classId: klass.id, parentlessRole }, [klass.id]);
  emit(
    ctx,
    `parentless members of "${klass.name}" render as ${parentlessRole === "block" ? "blocks" : "pages"} ` +
      `(${parentlessRole === "block" ? "Block-role citizenship" : "the default"})\n`,
    { class: { id: klass.id, name: klass.name }, parentlessRole },
  );
}

/**
 * `notees object move <id> --parent <id>` — move a node under a new parent,
 * optionally anchored next to a sibling (--after/--before). Placement is
 * log-only state: the write rides the object.move op through the relay batch
 * endpoint (the one write path), like every other client. The MoveGuard
 * invariants apply server-side (no standalone child under a non-page parent,
 * no demoting a page with standalone children).
 */
async function objectMove(ctx: CommandContext, id: string, options: {
  parent?: string;
  after?: string;
  before?: string;
}): Promise<void> {
  if (options.parent === undefined) failUsage("object move requires --parent <id>");
  if (options.after !== undefined && options.before !== undefined) {
    failUsage("--after and --before are mutually exclusive");
  }
  const local = await ctx.local();
  await local.submit(
    "object.move",
    {
      objectId: id,
      parentId: options.parent,
      ...(options.after !== undefined ? { afterId: options.after } : {}),
      ...(options.before !== undefined ? { beforeId: options.before } : {}),
    },
    [id, options.parent],
  );
  await warnIfPushPending(ctx, local);
  const body = await local.getObject(id);
  const object = body.object as { id: string; parentId: string | null; name?: string | null };
  emit(ctx, `${object.id}\n`, { moved: object.id, parent: object.parentId, object });
}

/**
 * `notees ops [opType]` — the op catalog (from @notees/protocol's OP_CATALOG):
 * the discovery layer for the shell's submitOp. No argument lists every op
 * type with a one-line description; an argument prints the full entry.
 */
async function opsList(ctx: CommandContext, opType?: string): Promise<void> {
  if (opType !== undefined) {
    const entry = describeOp(opType);
    if (entry === null) {
      failUsage(`unknown op type "${opType}" — catalogued: ${OP_CATALOG.map((e) => e.opType).join(", ")}`);
    }
    emit(
      ctx,
      `${entry.opType}\n  ${entry.description}\n  affected: ${entry.affected}\n  example: ${JSON.stringify(entry.example)}\n`,
      entry,
    );
    return;
  }
  const table = formatTable(
    [["OP", "DESCRIPTION"], ...OP_CATALOG.map((entry) => [entry.opType, entry.description])],
    110,
  );
  emit(ctx, `${table}\n`, { ops: OP_CATALOG });
}

const CLASS_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Class argument: a uuid is used verbatim; anything else resolves against
 * the workspace's class list by (case-insensitive) title — the assign and
 * unassign commands take "source", not just the system class's fixed id.
 */
async function resolveClassRef(ctx: CommandContext, ref: string): Promise<{ id: string; name: string }> {
  if (CLASS_UUID_PATTERN.test(ref)) return { id: ref, name: ref };
  const body = (await (await ctx.local()).listClasses()) as {
    classes: { id: string; name: string }[];
  };
  const wanted = ref.trim().toLowerCase();
  const matches = body.classes.filter((klass) => klass.name.toLowerCase() === wanted);
  if (matches.length === 0) {
    failUsage(`no class named "${ref}" (pass a class id, or one of the listed titles)`);
  }
  if (matches.length > 1) {
    failUsage(`class name "${ref}" is ambiguous (${matches.length} classes share it) — pass a class id`);
  }
  return matches[0]!;
}

async function classMembership(
  ctx: CommandContext,
  objectId: string,
  classRef: string,
  action: "assign" | "unassign",
): Promise<void> {
  const klass = await resolveClassRef(ctx, classRef);
  const local = await ctx.local();
  // Both ops are idempotent: assign re-adds (OR-Set add-wins), unassign
  // tombstones (a no-op when the membership is already absent).
  const body =
    action === "assign"
      ? await local.assignClass(objectId, klass.id)
      : await local.unassignClass(objectId, klass.id);
  await warnIfPushPending(ctx, local);
  const object = body.object as { classIds: string[] };
  const machine = { objectId, classId: klass.id, className: klass.name, classIds: object.classIds };
  emit(ctx, `${action}ed ${objectId} — classes now: ${machine.classIds.join(", ") || "(none)"}\n`, machine);
}

/**
 * Tag argument: a uuid is used verbatim; anything else resolves against
 * the object listing by (case-insensitive) page title — a tag IS a page
 * (any page can be assigned as a tag), so the lookup filters to page-role
 * rows: a class node or an embedded block never resolves, mirroring
 * resolveClassRef's exact-title / zero-or-many usage-error contract. The
 * bare listing is active rows only, so trashed pages never match either.
 */
async function resolveTagRef(ctx: CommandContext, ref: string): Promise<{ id: string; name: string }> {
  if (CLASS_UUID_PATTERN.test(ref)) return { id: ref, name: ref };
  const body = await (await ctx.local()).listObjects({ q: ref, limit: 500 });
  const wanted = ref.trim().toLowerCase();
  const matches = body.objects.filter(
    (object) =>
      typeof object.name === "string" &&
      object.name.trim().toLowerCase() === wanted &&
      object.isClass !== true &&
      (object.parentId === null || object.parentId === undefined || object.isEmbedded === false),
  );
  if (matches.length === 0) {
    failUsage(`no page named "${ref}" (pass a page id, or one of the listed titles)`);
  }
  if (matches.length > 1) {
    failUsage(`page name "${ref}" is ambiguous (${matches.length} pages share it) — pass a page id`);
  }
  const found = matches[0]!;
  return { id: String(found.id), name: found.name as string };
}

async function tagMembership(
  ctx: CommandContext,
  objectId: string,
  tagRef: string,
  action: "assign" | "unassign",
): Promise<void> {
  const tag = await resolveTagRef(ctx, tagRef);
  const local = await ctx.local();
  // Both ops are idempotent: assign re-adds (OR-Set add-wins), unassign
  // tombstones (a no-op when the tag is already absent).
  const body =
    action === "assign"
      ? await local.assignTag(objectId, tag.id)
      : await local.unassignTag(objectId, tag.id);
  await warnIfPushPending(ctx, local);
  const tagIds = Array.isArray((body.object as { tagIds?: string[] }).tagIds)
    ? (body.object as { tagIds?: string[] }).tagIds!
    : [];
  const machine = { objectId, tagId: tag.id, tagName: tag.name, tagIds };
  emit(ctx, `${action}ed ${objectId} — tags now: ${tagIds.join(", ") || "(none)"}\n`, machine);
}

// --- workflows + features (research-tier2 CLI parity) ------------------------
//
// `notees workflow` executes the SAME pure plan the web materializer runs
// (D2: one definition, two executors — `planWorkflowToggle` from
// @notees/domain), existence-checking each step against the REST read
// surface and skipping what already holds (the deploySystemClass idiom,
// mirrored from apps/web/src/features/workflows/materialize.ts).
// Nothing reconciles drift: a re-run re-plans the same creates, which no-op
// on existing rows, so user renames and option edits survive (D1).

/** The anchor-probe states (the D1 ruling): absent / present+active / present+archived. */
type WorkflowState = "available" | "installed" | "disabled";

interface ProbeNode {
  id: string;
  isActive: boolean;
}

/**
 * ONE object read; `undefined` when the node is ABSENT (a 404 — the server's
 * GET /objects/:id returns archived rows with isActive false, so the probe
 * distinguishes all three D1 states). Any other wire error propagates.
 */
async function probeObject(ctx: CommandContext, id: string): Promise<ProbeNode | undefined> {
  try {
    const body = await (await ctx.local()).getObject(id);
    return body.object as unknown as ProbeNode;
  } catch (error) {
    const status = error instanceof CliError ? (error.details as { status?: number } | undefined)?.status : undefined;
    if (status === 404) return undefined;
    throw error;
  }
}

/** `notees workflow list` — ONE anchor probe per workflow (never per-entity walks). */
async function workflowList(ctx: CommandContext): Promise<void> {
  const rows: Array<{ id: WorkflowId; label: string; state: WorkflowState; anchorId: string }> = [];
  for (const wfId of Object.keys(WORKFLOWS) as WorkflowId[]) {
    const anchorId = workflowAnchorId(wfId);
    const anchor = await probeObject(ctx, anchorId);
    const state: WorkflowState = anchor === undefined ? "available" : anchor.isActive ? "installed" : "disabled";
    rows.push({ id: wfId, label: WORKFLOWS[wfId].label, state, anchorId });
  }
  const table = formatTable([["LABEL", "WORKFLOW", "STATE", "ANCHOR"], ...rows.map((row) => [row.label, row.id, row.state, row.anchorId])]);
  emit(ctx, `${table}\n`, { workflows: rows });
}

/**
 * Per-toggle read caches: the REST reads behind the convergence checks.
 * Nodes are probed once per id (a create and a later update touch the same
 * ids); the schema listing is one GET for the whole plan; effective-property
 * rows are read once per target object.
 */
interface WorkflowReadCaches {
  nodes: Map<string, ProbeNode | undefined>;
  schemas?: Promise<Array<{ id: string }>>;
  effective: Map<string, Promise<Array<{ schemaId: string; elementId: string | null; value: unknown; source: string }>>>;
}

function workflowCaches(): WorkflowReadCaches {
  return { nodes: new Map(), effective: new Map() };
}

async function workflowProbeCached(ctx: CommandContext, caches: WorkflowReadCaches, id: string): Promise<ProbeNode | undefined> {
  let hit = caches.nodes.get(id);
  if (hit === undefined && !caches.nodes.has(id)) {
    hit = await probeObject(ctx, id);
    caches.nodes.set(id, hit);
  }
  return hit;
}

async function workflowSchemaList(ctx: CommandContext, caches: WorkflowReadCaches): Promise<Array<{ id: string }>> {
  if (caches.schemas === undefined) {
    const local = await ctx.local();
    caches.schemas = Promise.resolve(
      (local.listPropertySchemas() as { propertySchemas: Array<{ id: string }> }).propertySchemas,
    );
  }
  return caches.schemas;
}

function workflowEffectiveRows(
  ctx: CommandContext,
  caches: WorkflowReadCaches,
  objectId: string,
): Promise<Array<{ schemaId: string; elementId: string | null; value: unknown; source: string }>> {
  let hit = caches.effective.get(objectId);
  if (hit === undefined) {
    hit = (async () => {
      const body = await (await ctx.local()).effectiveProperties(objectId);
      return body.properties as Array<{
        schemaId: string;
        elementId: string | null;
        value: unknown;
        source: string;
      }>;
    })();
    caches.effective.set(objectId, hit);
  }
  return hit;
}

/**
 * The CLI half of the web materializer's `stepConverged`: does this plan
 * step need NO write? The shapes mirror materialize.ts exactly, translated
 * onto REST reads. One deliberate difference: `class.property.set` has no
 * REST binding read (the server exposes bindings on no route), and the op
 * is a COALESCE partial-update upsert — a re-issue cannot clobber user
 * edits (omitted active/pinned keys keep their stored values), so binding
 * steps are always written instead of convergence-checked. Everything else
 * matches: enable creates converge on an existing ACTIVE row only (an
 * archived row still needs the un-archive), property values converge on the
 * element id / the authored row, disable archives converge when the node is
 * absent or already archived. Returns the step to WRITE (the enable's
 * un-archive swap for an archived existing row), or null when converged.
 */
async function workflowStepWrite(
  ctx: CommandContext,
  target: "enabled" | "disabled",
  step: WorkflowOpStep,
  caches: WorkflowReadCaches,
): Promise<WorkflowOpStep | null> {
  const p = step.payload;
  switch (step.opType) {
    case "object.create":
    case "class.create": {
      const id = String(p.objectId ?? p.classId);
      const node = await workflowProbeCached(ctx, caches, id);
      if (node === undefined) return step;
      if (node.isActive) return null;
      // Archived existing row: plain create would no-op WITHOUT un-archiving
      // (the applier's duplicate-create early return) — the materializer's
      // un-archive arm, as an op.
      return target === "enabled" ? { opType: "object.update", payload: { objectId: id, active: true } } : null;
    }
    case "propertySchema.create": {
      const schemas = await workflowSchemaList(ctx, caches);
      return schemas.some((schema) => schema.id === p.propertySchemaId) ? null : step;
    }
    case "class.property.set":
      // No REST binding read exists; the COALESCE upsert is always safe.
      return step;
    case "property.set": {
      const objectId = String(p.objectId);
      const rows = (await workflowEffectiveRows(ctx, caches, objectId)).filter(
        (row) => row.schemaId === p.propertySchemaId,
      );
      if (typeof p.elementId === "string") {
        // OR-Set add: the deterministic element id is the convergence key.
        return rows.some((row) => row.elementId === p.elementId) ? null : step;
      }
      return rows.some(
        (row) => row.source === "authored" && JSON.stringify(row.value) === JSON.stringify(p.value),
      )
        ? null
        : step;
    }
    case "object.update": {
      // The disable shape: archive when active; absent/already-archived is a no-op.
      const node = await workflowProbeCached(ctx, caches, String(p.objectId));
      return node === undefined || !node.isActive ? null : step;
    }
    default:
      return step;
  }
}

/**
 * `notees workflow enable|disable <id>` — execute `planWorkflowToggle` as
 * ONE relay batch: each pending step wrapped in `newEnvelope` (the
 * `class set-extends` precedent) and posted to /api/relay/v2/batch.
 * Converged steps write nothing, so a re-run converges to an empty batch
 * ({applied: 0, skipped: plan.length}, the materializer's contract).
 */
async function workflowToggle(ctx: CommandContext, wfIdRaw: string, target: "enabled" | "disabled"): Promise<void> {
  if (!Object.prototype.hasOwnProperty.call(WORKFLOWS, wfIdRaw)) {
    failUsage(`unknown workflow "${wfIdRaw}" — known workflows: ${(Object.keys(WORKFLOWS) as WorkflowId[]).join(", ")}`);
  }
  const wfId = wfIdRaw as WorkflowId;
  const plan = planWorkflowToggle(wfId, target);
  const caches = workflowCaches();
  const pending: WorkflowOpStep[] = [];
  let skipped = 0;
  for (const step of plan) {
    const write = await workflowStepWrite(ctx, target, step, caches);
    if (write === null) skipped += 1;
    else pending.push(write);
  }
  const local = await ctx.local();
  let applied = 0;
  for (const step of pending) {
    const objectId = step.payload.objectId ?? step.payload.classId;
    await local.submit(
      step.opType,
      step.payload as Record<string, unknown>,
      typeof objectId === "string" ? [objectId] : [],
      { push: false },
    );
    applied += 1;
  }
  if (applied > 0) await local.push();
  await warnIfPushPending(ctx, local);
  const state: WorkflowState = target === "enabled" ? "installed" : "disabled";
  emit(ctx, `${wfId}: ${state} (${applied} ops applied, ${skipped} already converged)\n`, {
    workflow: wfId,
    target,
    state,
    applied,
    skipped,
  });
}

/** The journal feature is NOT a class family — its label/powers live here, like the web settings tab. */
const JOURNAL_FEATURE: { label: string; powers: string } = {
  label: "Journal",
  powers: "The journal view and Today-page management — the date classes stay",
};

interface FeatureRow {
  feature: string;
  label: string;
  enabled: boolean;
  settings: Record<string, unknown> | null;
}

function featureSpec(feature: string): { label: string; powers: string } {
  if (feature === "journal") return JOURNAL_FEATURE;
  return WORKSPACE_FEATURE_MAP[feature as FamilyFeature];
}

/**
 * `notees feature list` — read the workspace_feature rows from the LOCAL
 * store (the server's projection skips sealed envelopes — feature state is
 * local-first like every content read) and default every untoggled feature
 * to ON: an absent row means enabled (F2 — the empty table is the
 * pre-toggle state), so the listing always shows the full vocabulary, not
 * just the toggled rows.
 */
async function featureList(ctx: CommandContext): Promise<void> {
  const body = (await ctx.local()).listFeatures() as {
    features: Array<{ feature: string; enabled: boolean; settings: Record<string, unknown> | null }>;
  };
  const toggled = new Map(body.features.map((row) => [row.feature, row]));
  const rows: FeatureRow[] = ([...Object.keys(WORKSPACE_FEATURE_MAP), "journal"] as WorkspaceFeature[]).map((feature) => {
    const row = toggled.get(feature);
    return { feature, label: featureSpec(feature).label, enabled: row?.enabled ?? true, settings: row?.settings ?? null };
  });
  const table = formatTable([["FEATURE", "LABEL", "ENABLED"], ...rows.map((row) => [row.feature, row.label, String(row.enabled)])]);
  emit(ctx, `${table}\n`, { features: rows });
}

/**
 * `notees feature enable|disable <feature>` — one `workspace.feature.set`
 * envelope. The row is ONE whole-row LWW unit, so a plain toggle write
 * against a row that CARRIES SETTINGS would wipe them (the
 * settings-wiping hazard) — this seam reads the current row first and
 * carries `settings` forward when present, mirroring the web client's
 * setFeatureEnabled read-modify-merge exactly.
 */
async function featureToggle(ctx: CommandContext, featureRaw: string, enabled: boolean): Promise<void> {
  if (!(WORKSPACE_FEATURES as readonly string[]).includes(featureRaw)) {
    failUsage(`unknown feature "${featureRaw}" — known features: ${WORKSPACE_FEATURES.join(", ")}`);
  }
  const feature = featureRaw as WorkspaceFeature;
  // Local-first (see featureList).
  const body = (await ctx.local()).listFeatures() as {
    features: Array<{ feature: string; enabled: boolean; settings: Record<string, unknown> | null }>;
  };
  const settings = body.features.find((row) => row.feature === feature)?.settings ?? null;
  await submitEnvelope(
    ctx,
    "workspace.feature.set",
    settings !== null ? { feature, enabled, settings } : { feature, enabled },
    [],
  );
  emit(ctx, `${feature}: ${String(enabled)}\n`, { feature, label: featureSpec(feature).label, enabled, settings });
}

/**
 * Shared bulk-membership verb behind `class empty` (unassign every member —
 * idempotent and non-destructive, no confirmation) and
 * `class delete-members` (trash every member node — preview-first like
 * remap: without --yes an interactive TTY asks y/N over the printed blast
 * radius, a non-interactive run exits 2; --dry-run prints and exits 0).
 */
async function classBulkMembers(
  ctx: CommandContext,
  classRef: string,
  action: "unassign" | "trash",
  options: { dryRun?: boolean; yes?: boolean; parent?: string },
): Promise<void> {
  const klass = await resolveClassRef(ctx, classRef);
  const members = await classMembers(ctx, klass.id, options.parent);
  const plan = {
    class: { id: klass.id, name: klass.name },
    ...(options.parent !== undefined ? { parent: options.parent } : {}),
    members: members.length,
    action,
  };
  const scope = options.parent !== undefined ? ` under parent ${options.parent}` : "";
  const preview =
    action === "unassign"
      ? `unassign ${plan.members} members from "${klass.name}"${scope} (the nodes stay, only the membership goes)`
      : `trash ${plan.members} member nodes of "${klass.name}"${scope} (recoverable from the trash)`;
  if (options.dryRun === true) {
    emit(ctx, `dry run: ${preview}\n`, { ...plan, dryRun: true });
    return;
  }
  if (action === "trash") {
    await confirmDestructive(ctx, options, {
      preview: `About to ${preview}.`,
      refusal: `Refusing to ${preview}.\nRe-run with --yes to proceed (or --dry-run to inspect).\n`,
      detail: { plan },
    });
  }
  let done = 0;
  const failures: Array<{ id: string; error: string }> = [];
  const local = await ctx.local();
  for (const member of members) {
    try {
      if (action === "unassign") {
        await local.unassignClass(member.id, klass.id);
      } else {
        await local.deleteObject(member.id, {});
      }
      done += 1;
    } catch (error) {
      failures.push({ id: member.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  await local.push();
  await warnIfPushPending(ctx, local);
  const verb = action === "unassign" ? "unassigned" : "trashed";
  emit(ctx, `${verb} ${done}/${plan.members} members of "${klass.name}" (${failures.length} failures)\n`, {
    ...plan,
    done,
    failures,
  });
}

async function backlinks(ctx: CommandContext, id: string): Promise<void> {
  const body = await (await ctx.local()).backlinks(id);
  emit(ctx, `${JSON.stringify(body, null, 2)}\n`, body);
}

/** Upload bytes (optionally attaching to a node) — returns the CAS asset id, no output. */
async function uploadAsset(ctx: CommandContext, filePath: string, objectId?: string, mime?: string): Promise<string> {
  return uploadAssetFile(ctx.client, await ctx.local(), filePath, objectId, ...(mime !== undefined ? [{ declaredMime: mime }] as const : []));
}

/**
 * `notees asset add <path…>` — bulk upload: one or more files and/or
 * directories (a directory adds every regular file in it, recursively).
 * Batch semantics mirror `object create --batch`: --jobs 1–32 (default 8),
 * per-item failures collected into a `failures` array (with file + error;
 * exit 1 when any item failed), --stop-on-error aborts the remaining files.
 * `--object <nodeId>` attaches every uploaded asset to that node (the
 * multipart objectId idiom, one upload per file). Human output: one line
 * per uploaded asset (id + filename), then the counts.
 */
async function assetAdd(ctx: CommandContext, inputs: string[], options: {
  object?: string;
  jobs?: string;
  stopOnError?: boolean;
  mime?: string;
}): Promise<void> {
  if (inputs.length === 0) failUsage("asset add requires at least one file or directory");
  const jobs = Number.parseInt(options.jobs ?? "8", 10);
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) failUsage("--jobs must be an integer between 1 and 32");
  if (options.mime !== undefined && (!/^[-+.\w]+\/[-+.\w]+$/.test(options.mime) || options.mime.length > 200)) {
    failUsage(`--mime expects a type/subtype mime string (got ${JSON.stringify(options.mime)})`);
  }

  const { files, failures } = expandAssetInputs(inputs);
  if (files.length === 0 && failures.length === 0) {
    failUsage("asset add found no regular files in the given paths");
  }
  const objectId = options.object;
  // The multipart attach is dangling-id-tolerant server-side (the asset.attach
  // applier upserts node_asset rows without validating the node), so verify
  // the target up front instead of uploading bytes that attach to nothing.
  if (objectId !== undefined) await assertObjectExists(await ctx.local(), objectId);
  const uploaded: { index: number; file: string; assetId: string }[] = [];
  let stopped = false;
  const queue = files.map((file, index) => ({ file, index }));

  await Promise.all(
    Array.from({ length: Math.min(jobs, Math.max(queue.length, 1)) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        const { file, index } = item;
        if (stopped) {
          failures.push({ file, error: "skipped (--stop-on-error)" });
          continue;
        }
        try {
          const assetId = await uploadAsset(ctx, file, objectId, options.mime);
          uploaded.push({ index, file, assetId });
        } catch (error) {
          failures.push({ file, error: error instanceof Error ? error.message : String(error) });
          if (options.stopOnError === true) stopped = true;
        }
      }
    }),
  );

  const assets = [...uploaded].sort((a, b) => a.index - b.index).map(({ file, assetId }) => ({ assetId, file }));
  const machine = {
    added: assets.length,
    assets,
    failures,
    // Additive-only --json: the pre-bulk single-file shape carried a
    // top-level assetId; keep it when exactly one asset was added.
    ...(assets.length === 1 ? { assetId: assets[0]!.assetId } : {}),
    ...(objectId !== undefined ? { objectId } : {}),
  };
  const human =
    assets.map((entry) => `${entry.assetId}  ${basename(entry.file)}\n`).join("") +
    `added ${assets.length}/${files.length} files (${failures.length} failures)\n`;
  emit(ctx, human, machine);
  if (failures.length > 0) {
    const detail = failures
      .slice(0, 5)
      .map((failure) => `${failure.file}: ${failure.error}`)
      .join("; ");
    throw new CliError(EXIT.domain, `asset add: ${failures.length} failed (${detail}${failures.length > 5 ? "; …" : ""})`, machine);
  }
}

/**
 * `notees asset attach <assetId> --object <nodeId>` — link an EXISTING asset
 * to a node: the asset.attach op rides the relay batch endpoint (the one
 * write path), the same envelope the server submits when a multipart upload
 * carries an objectId and the web client's attachAsset enqueues. Asset
 * metadata (hash/mime/size/name) comes from GET /api/assets/:id/info, so a
 * dangling asset id fails loud before anything is written. Idempotent: the
 * derived node_asset row is keyed (node_id, asset_id) — re-attaching upserts
 * the same row, a state no-op.
 */
async function assetAttach(ctx: CommandContext, assetId: string, options: { object?: string }): Promise<void> {
  if (options.object === undefined) failUsage("asset attach requires --object <nodeId>");
  // Both ids verified before anything is written: the asset (dangling ids
  // fail here) and the node (the asset.attach applier upserts node_asset
  // rows without validating it — an attach to a dangling node id would
  // otherwise silently succeed and leave an orphan row).
  await assertObjectExists(await ctx.local(), options.object!);
  const info = await ctx.client.getJson<{
    assetId: string;
    hash: string;
    mimeType: string;
    size: number;
    originalName: string;
  }>(`/api/assets/${encodeURIComponent(assetId)}/info`);
  await submitEnvelope(
    ctx,
    "asset.attach",
    {
      objectId: options.object,
      assetId: info.assetId,
      hash: info.hash,
      mimeType: info.mimeType,
      size: info.size,
      originalName: info.originalName,
    },
    [options.object, info.assetId],
  );
  emit(ctx, `attached ${info.assetId} to ${options.object}\n`, {
    assetId: info.assetId,
    objectId: options.object,
    attached: true,
  });
}

/**
 * `notees asset detach <assetId> --object <nodeId>` — remove the `node_asset`
 * link authored by `asset.attach` / `asset add --object`. Unlike attach it
 * needs no `/api/assets/:id/info` round-trip: detach carries only the two ids,
 * so a link can still be cleaned up after the CAS blob was garbage-collected.
 * The CAS blob and asset metadata survive until GC; the node is untouched.
 * Idempotent: deleting an absent `(node_id, asset_id)` pair is a state no-op.
 */
async function assetDetach(ctx: CommandContext, assetId: string, options: { object?: string }): Promise<void> {
  if (options.object === undefined) failUsage("asset detach requires --object <nodeId>");
  await assertObjectExists(await ctx.local(), options.object);
  await submitEnvelope(ctx, "asset.detach", { objectId: options.object, assetId }, [options.object]);
  emit(ctx, `detached ${assetId} from ${options.object}\n`, {
    assetId,
    objectId: options.object,
    detached: true,
  });
}

/**
 * `notees asset list [--object <id>] [--limit n]` — the workspace asset
 * index (GET /api/assets, newest first; server-capped at 1000 per page).
 * `--object` filters client-side to the assets attached to that node (the
 * local node_asset projection carries the sealed log's attached object ids).
 */
async function assetList(ctx: CommandContext, options: { object?: string; limit?: string }): Promise<void> {
  if (options.limit !== undefined) {
    const parsed = Number.parseInt(options.limit, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) {
      failUsage("--limit must be an integer between 1 and 1000");
    }
  }
  const query = options.limit !== undefined ? `?limit=${encodeURIComponent(options.limit)}` : "";
  const body = await ctx.client.getJson<{
    assets: Array<{ assetId: string; mimeType: string; size: number; originalName: string; objects: string[] }>;
    limit: number;
    total: number;
  }>(`/api/assets${query}`);
  const local = await ctx.local();
  const attached = local.store.database.prepare("SELECT node_id FROM node_asset WHERE asset_id = ?");
  const assets = body.assets.map((asset) => ({
    ...asset,
    objects: (attached.all(asset.assetId) as Array<{ node_id: string }>).map((row) => row.node_id),
  }));
  const listing =
    options.object !== undefined
      ? { assets: assets.filter((asset) => asset.objects.includes(options.object!)), limit: body.limit, total: assets.filter((asset) => asset.objects.includes(options.object!)).length }
      : { ...body, assets };
  const human =
    listing.assets
      .map((asset) => `${asset.assetId}  ${asset.originalName} (${asset.mimeType}, ${asset.size} bytes)\n`)
      .join("") + `${listing.total} assets (page limit ${listing.limit})\n`;
  emit(ctx, human, listing);
}

async function assetGet(ctx: CommandContext, id: string, options: { output?: string }): Promise<void> {
  const response = await ctx.client.getBytes(`/api/assets/${encodeURIComponent(id)}`);
  const sealed = Buffer.from(await response.arrayBuffer());
  const iv = response.headers.get("x-notees-asset-iv");
  const epochHeader = response.headers.get("x-notees-asset-key-epoch");
  const keyEpoch = epochHeader === null ? 0 : Number.parseInt(epochHeader, 10);
  if (!Number.isSafeInteger(keyEpoch) || keyEpoch < 0) failUsage("the server returned an invalid asset key epoch");
  const bytes =
    iv === null
      ? sealed
      : Buffer.from(await (await ctx.local()).openAsset(sealed, b64uDecode(iv), keyEpoch));
  if (options.output !== undefined) {
    writeFileSync(options.output, bytes);
    emit(ctx, `wrote ${bytes.length} bytes to ${options.output}\n`, { output: options.output, bytes: bytes.length, ...(iv !== null ? { keyEpoch } : {}) });
    return;
  }
  ctx.io.stdout.write(bytes.toString("binary"));
}

async function syncStatus(ctx: CommandContext): Promise<void> {
  // openLocalWorkspace runs its bootstrap sync cycle first; we then compare
  // the live engine cursor against the relay's latestSeq (a sequence number,
  // never the workspace envelope row count).
  const workspaceId = (await ctx.client.workspaceId()) ?? DEFAULT_WORKSPACE_ID;
  const session = await openLocalWorkspace({
    server: ctx.client.server,
    apiKey: ctx.client.apiKey,
    workspaceId,
    storeDir: join(dirname(ctx.statePath), "stores"),
    statePath: ctx.statePath,
    stateKey: ctx.stateKey,
    // `sync status` is a non-mutating report — it never owns the write-ack barrier.
    writeBarrier: false,
  });
  try {
    const stats = await session.serverStats();
    const { cursorSeq } = session.localCursor();
    const unpushed = session.unpushedCount();
    const remoteQuarantined = session.remoteQuarantinedCount();
    const machine = {
      server: ctx.client.server,
      workspaceId,
      envelopeCount: stats.envelopeCount,
      latestSeq: stats.latestSeq,
      restoreEpoch: stats.restoreEpoch,
      localCursorSeq: cursorSeq,
      behind: Math.max(0, stats.latestSeq - cursorSeq),
      unpushed,
      remoteQuarantined,
      remoteDeferred: session.remoteDeferredCount(),
      projectionHealth: session.projectionHealth(),
      // Honesty surface: a pruned log means fresh devices rebuild TAIL-ONLY.
      pruned: stats.pruned,
      oldestSeq: stats.oldestSeq,
    };
    emit(
      ctx,
      `server ${machine.server}: ${machine.envelopeCount} envelopes, head seq ${machine.latestSeq} (restoreEpoch ${machine.restoreEpoch})\n` +
        `local cursor: seq ${machine.localCursorSeq} — ${machine.behind} behind, ${unpushed} unpushed` +
        (stats.pruned > 0 ? `, log pruned (${stats.pruned} below seq ${stats.oldestSeq ?? "?"})` : "") +
        (remoteQuarantined > 0 ? `, ${remoteQuarantined} remote quarantined` : "") +
        (machine.projectionHealth !== "fresh" ? `, projection ${machine.projectionHealth}` : "") +
        `\n`,
      machine,
    );
  } finally {
    await session.close();
  }
}

/** `notees sync` — one manual sync cycle: push the durable unpushed backlog,
 * pull catch-up (snapshot shortcut when newer), report the watermarks. */
async function syncOnce(ctx: CommandContext): Promise<void> {
  const workspaceId = (await ctx.client.workspaceId()) ?? DEFAULT_WORKSPACE_ID;
  const json = ctx.opts.json === true;
  const session = await openLocalWorkspace({
    server: ctx.client.server,
    apiKey: ctx.client.apiKey,
    workspaceId,
    storeDir: join(dirname(ctx.statePath), "stores"),
    statePath: ctx.statePath,
    stateKey: ctx.stateKey,
    ...(json
      ? {}
      : { onSyncPhase: (_phase, message) => ctx.io.stderr.write(`${message}\n`) }),
  });
  try {
    await session.sync();
    if (session.pushWarning !== null) {
      ctx.io.stderr.write(`warning: ${session.pushWarning} — local writes remain queued in the durable outbox\n`);
    }
    const stats = await session.serverStats();
    const { cursorSeq } = session.localCursor();
    const remoteQuarantined = session.remoteQuarantinedCount();
    const machine = {
      server: ctx.client.server,
      workspaceId,
      envelopeCount: stats.envelopeCount,
      latestSeq: stats.latestSeq,
      restoreEpoch: stats.restoreEpoch,
      localCursorSeq: cursorSeq,
      behind: Math.max(0, stats.latestSeq - cursorSeq),
      unpushed: session.unpushedCount(),
      remoteQuarantined,
      remoteDeferred: session.remoteDeferredCount(),
      projectionHealth: session.projectionHealth(),
      pushWarning: session.pushWarning,
    };
    emit(
      ctx,
      `synced ${machine.server} (workspace ${workspaceId}): cursor seq ${machine.localCursorSeq}/` +
        `${machine.latestSeq}, ${machine.behind} behind, ${machine.unpushed} unpushed` +
        (remoteQuarantined > 0 ? `, ${remoteQuarantined} remote quarantined` : "") +
        (machine.projectionHealth !== "fresh" ? `, projection ${machine.projectionHealth}` : "") +
        `\n`,
      machine,
    );
  } finally {
    await session.close();
  }
}

async function runServe(ctx: CommandContext, options: {
  port?: string;
  origin?: string[];
  tokenFile?: string;
  syncInterval?: string;
  stylesDir?: string;
}): Promise<void> {
  const config = resolveServeConfig(options);
  const workspaceId = (await ctx.client.workspaceId()) ?? DEFAULT_WORKSPACE_ID;
  const session = await openBridgeSession({
    server: ctx.client.server,
    apiKey: ctx.client.apiKey,
    workspaceId,
    storeDir: join(dirname(ctx.statePath), "stores"),
    statePath: ctx.statePath,
    stateKey: ctx.stateKey,
    syncIntervalMs: config.syncIntervalMs,
    onWarning: (message) => ctx.io.stderr.write(`warning: ${message}\n`),
  });
  // The bridge goes live first; only a listening bridge gets a token file —
  // a failed start must never leave a stale pairing token behind.
  let bridge: Bridge;
  try {
    const renderer = createCiteRenderer(config.stylesDir);
    bridge = await startBridge(config, {
      dispatch: (request) =>
        dispatchDocument(
          { session, renderer, ...(config.stylesDir !== undefined ? { stylesDir: config.stylesDir } : {}) },
          request,
        ),
    });
  } catch (error) {
    await session.close();
    throw error;
  }
  if (config.tokenFile !== undefined) {
    try {
      writeFileSync(config.tokenFile, `${bridge.token}\n`, { mode: 0o600 });
    } catch (error) {
      await bridge.close();
      await session.close();
      throw error;
    }
  }
  const shutdown = async (): Promise<void> => {
    await bridge.close();
    await session.close();
  };
  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
  const machine = { ok: true, port: bridge.port, token: bridge.token, workspaceId };
  if (ctx.opts.json === true) {
    ctx.io.stdout.write(`${JSON.stringify(machine)}\n`);
  } else {
    ctx.io.stderr.write(
      `notees serve: bridge listening on http://${config.host}:${bridge.port} (workspace ${workspaceId})\n` +
        `pairing token: ${bridge.token}\n` +
        `press Ctrl-C to stop\n`,
    );
  }
  await new Promise<never>(() => {}); // runs until SIGINT/SIGTERM
}

/**
 * `notees word serve` — the Word add-in's local gateway: serve the add-in
 * dist on 127.0.0.1, render the sideload manifest for
 * http://localhost:<port>, and relay the pane's same-origin `/api/*` calls
 * to the configured sync server with the credential injected server-side
 * (the pane holds no server URL and no key). The upstream is the same
 * server/credential resolution every other command uses — NOTEES_WORD_UPSTREAM
 * overrides the base URL (tests, exotic setups); the credential always
 * comes from the CLI config. The configured workspace id is injected as
 * `x-workspace-id` when the pane does not send one.
 */
async function runWordServe(command: Command, options: { port?: string; restart?: boolean }): Promise<void> {
  const root = rootOf(command);
  const opts = root.opts<GlobalOptions>();
  const io = (root.getOptionValue("__io") as CliIo | undefined) ?? defaultIo;
  const ctx = ctxOf(command);
  const config = resolveWordServeConfig(options);
  // Statics: NOTEES_WORD_DIST > a walk-up clients/word/dist (or the
  // committed word-snapshot/dist) > the copy embedded in this bundle at
  // build time (always there for cli.mjs).
  const statics = resolveWordStatics();
  const upstream = process.env.NOTEES_WORD_UPSTREAM ?? ctx.client.server;
  // Best-effort, exactly what the CLI's own requests resolve: a workspace
  // configured by flag/env/config set becomes the default x-workspace-id;
  // an unresolvable one only means the header stays client-driven.
  let workspaceId: string | undefined;
  try {
    workspaceId = await ctx.client.workspaceId();
  } catch {
    io.stderr.write("warning: workspace resolution failed — proxying without a default x-workspace-id\n");
  }
  const session: WordServeSession = await startWordServe({
    ...(statics.kind === "dir" ? { distDir: statics.distDir } : {}),
    embedded: { assets: EMBEDDED_WORD_ASSETS, manifestTemplate: EMBEDDED_WORD_MANIFEST_TEMPLATE },
    cacheDir: wordCacheDir(),
    port: config.port,
    restart: config.restart,
    proxy: {
      upstream,
      apiKey: ctx.client.apiKey,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
    },
  });
  const shutdown = async (): Promise<void> => {
    await session.close();
  };
  process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
  const machine = { ok: true, port: session.port, url: session.url, manifestPath: session.manifestPath };
  if (opts.json === true) {
    io.stdout.write(`${JSON.stringify(machine)}\n`);
  } else {
    io.stderr.write(
      `notees word serve: add-in gateway on ${session.url}/ (127.0.0.1 only)\n` +
        `manifest written: ${session.manifestPath}\n` +
        `statics: ${statics.kind === "dir" ? `${statics.distDir} (on disk)` : "embedded in this bundle"}\n` +
        `/api/* proxied to ${upstream} (auth injected from this CLI's config)\n` +
        "next steps:\n" +
        "  1. Sideload: point Word's shared-folder catalog at the manifest's folder\n" +
        "     (Windows: HKCU\\Software\\Microsoft\\Office\\16.0\\WEF\\TrustedCatalogs string value;\n" +
        "     Word for Mac: copy the manifest into the wef folder), restart Word, then\n" +
        "     Insert -> My Add-ins -> SHARED FOLDER -> Notees.\n" +
        "  2. The pane needs no server URL or API key — this gateway is its only backend.\n" +
        "     For citation pairing, run: notees serve --origin " + session.url + "\n" +
        "press Ctrl-C to stop\n",
    );
  }
  await new Promise<never>(() => {}); // runs until SIGINT/SIGTERM
}

/** CLI release version — aligned with the server release train. */
export const CLI_VERSION = "4.7.12";

/** "3.0.0-m1" → [3, 0] (major, minor) for the drift comparison. */
function versionMajorMinor(version: string): [number, number] {
  const match = /^(\d+)\.(\d+)/.exec(version.trim());
  return match === null ? [0, 0] : [Number(match[1]), Number(match[2])];
}

/** True when the server version is AHEAD of the CLI (major or minor) — the
 * CLI composes server responses by field name, so a newer server can rename
 * shapes and silently degrade display output (observed: `schemaId` rename
 * after 3.0.0). Advisory only — commands keep working. */
function isVersionAhead(server: string, cli: string): boolean {
  const [sMajor, sMinor] = versionMajorMinor(server);
  const [cMajor, cMinor] = versionMajorMinor(cli);
  return sMajor > cMajor || (sMajor === cMajor && sMinor > cMinor);
}

/**
 * `notees doctor` — auth + reachability + version probe. Unlike other
 * commands it must run (and report FAILs) with nothing configured, so it
 * cannot take the throwing `ctxOf` path. It resolves through the same
 * helpers instead: `resolveServer` (the exact precedence `ctxOf` uses, stored
 * defaults included) and `resolveKey` with the same `${profile}:${server}`
 * state key the command-context builder derives — so a fully stored setup
 * reads all-ok and the probe exercises the stored credential.
 */
async function doctor(command: Command): Promise<void> {
  const root = rootOf(command);
  const opts = root.opts<GlobalOptions>();
  const io = (root.getOptionValue("__io") as CliIo | undefined) ?? defaultIo;
  const json = opts.json === true;
  const emitDoctor = (human: string, machine: unknown) => {
    if (json) io.stdout.write(`${JSON.stringify(machine, null, 2)}\n`);
    else io.stdout.write(human);
  };

  const report: { check: string; ok: boolean; detail: string }[] = [];
  let worst: number = EXIT.ok;

  const push = (check: string, ok: boolean, detail: string, code: number) => {
    report.push({ check, ok, detail });
    if (!ok && code > worst) worst = code;
  };

  const statePath = defaultStatePath();
  const profile = opts.profile ?? "default";
  const { server, workspace } = resolveServer(opts, defaultConfigPath());
  const serverOk = server !== undefined && server.length > 0;
  // Same state-key shape as ctxOf — the stored server default is part of the
  // key, so the credential lookup lands on the right per-server slot.
  const stateKey = `${profile}:${server ?? ""}`;
  const { apiKey, stored } = serverOk ? resolveKey(opts, statePath, stateKey, true) : { apiKey: "", stored: undefined };
  const client =
    serverOk && server !== undefined
      ? new ApiClient({
          server,
          apiKey,
          // exactOptionalPropertyTypes: omit rather than assign undefined.
          ...(workspace !== undefined ? { workspace } : {}),
          statePath,
          stateKey,
        })
      : undefined;

  push(
    "server configured",
    serverOk,
    serverOk && server !== undefined
      ? server
      : "missing (--server, NOTEES_SERVER, or `notees config set server <url>`)",
    EXIT.usage,
  );
  push(
    "credential configured",
    apiKey.length > 0,
    apiKey.length > 0
      ? stored !== undefined
        ? "present (stored)"
        : "present"
      : "missing (--key, NOTEES_API_KEY, or `notees auth login` / `notees auth store --key`)",
    EXIT.usage,
  );

  if (client !== undefined) {
    try {
      const version = await client.getJson<{ name: string; version: string; protocolVersion: number }>("/api/server-info");
      push("server reachable", true, `${version.name} ${version.version} (protocol v${version.protocolVersion})`, EXIT.ok);
      push(
        "cli/server version drift",
        !isVersionAhead(version.version, CLI_VERSION),
        isVersionAhead(version.version, CLI_VERSION)
          ? `WARN server ${version.version} is ahead of cli ${CLI_VERSION} — rebuild the CLI (response shapes may be stale)`
          : `cli ${CLI_VERSION} in step with server ${version.version}`,
        EXIT.ok, // advisory — never fails the probe
      );
    } catch (error) {
      if (error instanceof CliError) {
        push("server reachable", false, error.message, error.exitCode);
      } else {
        push("server reachable", false, String(error), EXIT.network);
      }
    }
    if (apiKey.length > 0) {
      // The probe sends the resolved credential (flag, env, or stored)
      // verbatim — the server resolves operator key, user API key, and
      // session tokens alike.
      try {
        const workspaceId = (await client.workspaceId()) ?? DEFAULT_WORKSPACE_ID;
        const stats = await client.getJson<{
          projectionReady?: boolean;
          projectionPending?: number;
          projectionDiverged?: boolean;
        }>(`/api/relay/v2/stats?workspaceId=${workspaceId}`);
        push("authentication", true, "credential accepted", EXIT.ok);
        // Projection readiness (the reindex-observability slice): while the
        // server's derived projection rebuilds, content queries answer
        // INCOMPLETE results — surface it next to the auth probe (same /stats
        // response, zero extra round-trips). Advisory: a rebuilding server is
        // not a CLI misconfiguration, so it never fails doctor.
        if (typeof stats.projectionReady === "boolean") {
          push(
            "projection ready",
            stats.projectionReady,
            stats.projectionReady
              ? "the server's search index is current"
              : `WARN the server's search index is rebuilding — results may be incomplete` +
                  (typeof stats.projectionPending === "number" && stats.projectionPending > 0
                    ? ` (${stats.projectionPending} operations pending)`
                    : "") +
                  (stats.projectionDiverged === true
                    ? "; the projection reports diverged — Rebuild server index in the web app's Sync details is the remedy"
                    : ""),
            EXIT.ok,
          );
        }
      } catch (error) {
        if (error instanceof CliError) {
          push("authentication", false, error.message, error.exitCode);
        } else {
          push("authentication", false, String(error), EXIT.network);
        }
      }
      // Key-custody advisory: an encrypted workspace answers content reads
      // only for a user credential holding the workspace key — an operator
      // key gets "workspace keys are user custody" at first use. Advisory
      // (never fails doctor): the remedy rides the detail line.
      try {
        const workspaceId = (await client.workspaceId()) ?? DEFAULT_WORKSPACE_ID;
        const listing = await client.getJson<{
          workspaces: Array<{ id: string; encrypted?: boolean; role?: string }>;
        }>("/api/workspaces");
        const entry = (listing.workspaces ?? []).find((candidate) => candidate.id === workspaceId);
        if (entry?.encrypted === true) {
          const cached =
            cachedMasterKey(statePath, stateKey) !== undefined ||
            cachedMasterKey(statePath, server ?? "") !== undefined;
          // A machine-custody credential unlocks without a password or a
          // cache (the master unwraps from the key itself) — not "locked".
          const machineCustody = cached ? false : await probeMachineCustody(client.server, client.apiKey, fetch);
          const unlocked = cached || machineCustody;
          push(
            "keyed workspace",
            true,
            cached
              ? "encrypted — the workspace key is cached on this machine (unlocked)"
              : machineCustody
                ? "encrypted — this credential carries machine custody: no password needed (unlocked)"
                : entry.role === "operator"
                  ? "encrypted — this credential is the operator key: content reads need `notees auth login`, then `notees auth unlock`"
                  : "encrypted — run `notees auth unlock` (uses NOTEES_EMAIL/NOTEES_PASSWORD once, caches the key)",
            EXIT.ok,
          );
        }
      } catch {
        // Advisory: a failed probe here never fails doctor.
      }
    }
  }

  // Native store module: better-sqlite3 is compiled per Node ABI — a global
  // install rebuilt under another node crashes keyed commands with a raw
  // NODE_MODULE_VERSION stack. Surface it here, with the remedy, before the
  // first content command hits it. (Imported directly, not through the store
  // package: the release bundle leaves better-sqlite3 as its one whitelisted
  // bare specifier — the probe IS the native module.)
  try {
    await import("better-sqlite3");
    push("native store module", true, `better-sqlite3 loads under node ${process.version}`, EXIT.ok);
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0]! : String(error);
    push(
      "native store module",
      false,
      `better-sqlite3 failed to load (${message}) — rebuild it under node ${process.version}: reinstall the CLI, or run npm rebuild better-sqlite3 in its install dir`,
      EXIT.domain,
    );
  }

  const lines = report.map((entry) => `${entry.ok ? "ok" : "FAIL"}  ${entry.check}: ${entry.detail}`);
  emitDoctor(`${lines.join("\n")}\n`, { ok: worst === EXIT.ok, checks: report });
  if (worst !== EXIT.ok) {
    throw new CliError(worst as 0 | 1 | 2 | 3 | 4 | 5, `doctor found failing checks (exit ${worst})`, { report });
  }
}

// --- export --------------------------------------------------------------------

/** Closure depth: depth N follows N+1 backlink hops (depth 0 = the seed's
 * direct referrers only); default 3. */
function parseDepth(options: { depth?: string; fixpoint?: boolean }): number {
  if (options.fixpoint === true) return Number.POSITIVE_INFINITY;
  const parsed = Number.parseInt(options.depth ?? "3", 10);
  if (!Number.isInteger(parsed) || parsed < 0) failUsage("--depth must be a non-negative integer");
  return parsed;
}

function requireExportSelectors(command: string, options: { ids?: string[]; linkedTo?: string | undefined; classRef?: string | undefined }): string[] {
  const ids = options.ids ?? [];
  const modes = [ids.length > 0, options.linkedTo !== undefined, options.classRef !== undefined].filter(Boolean).length;
  if (modes === 0) failUsage(`${command} requires --ids <uuid...>, --linked-to <uuid>, or --class <id|title>`);
  if (modes > 1) failUsage("--ids, --linked-to, and --class are mutually exclusive");
  return ids;
}

async function exportMarkdown(ctx: CommandContext, options: {
  ids?: string[];
  linkedTo?: string;
  classRef?: string;
  depth?: string;
  fixpoint?: boolean;
  outputDir?: string;
  stdout?: boolean;
}): Promise<void> {
  const ids = requireExportSelectors("export markdown", options);
  // --class seeds the bundle with the class's current members (class: uuid
  // or title) — the natural "export this class" selector.
  let seeds = ids;
  if (options.classRef !== undefined) {
    const klass = await resolveClassRef(ctx, options.classRef);
    const detail = (await (await ctx.local()).getClass(klass.id)) as { members: Array<{ id: string }> };
    seeds = detail.members.map((member) => member.id);
  }
  if (options.outputDir !== undefined && options.stdout === true) {
    failUsage("--output-dir and --stdout are mutually exclusive");
  }
  if (options.outputDir === undefined && options.stdout !== true) {
    failUsage("export markdown requires --output-dir <dir> or --stdout");
  }
  const depth = parseDepth(options);
  // Seeds + closure + children + reference names live in markdown-export.ts,
  // shared with the shell's export(ids) helper.
  const local = await ctx.local();
  const schemaIndex = await fetchSchemaIndex(local);
  const bundle = await buildMarkdownBundle(local, schemaIndex, { ids: seeds, linkedTo: options.linkedTo, depth });
  const machine = { files: bundle.files.length, nodes: bundle.manifest.nodes };
  if (options.stdout === true) {
    const text = concatBundleMarkdown(bundle);
    emit(ctx, text, { ...machine, bundle: text });
    return;
  }
  const dir = options.outputDir;
  if (dir === undefined) throw new CliError(EXIT.usage, "export markdown requires --output-dir <dir> or --stdout");
  mkdirSync(dir, { recursive: true });
  for (const file of bundle.files) writeFileSync(join(dir, file.path), file.content);
  writeFileSync(join(dir, "notees-manifest.json"), `${JSON.stringify(bundle.manifest, null, 2)}\n`);
  emit(ctx, `wrote ${bundle.files.length} files to ${dir}\n`, machine);
}

async function exportJson(ctx: CommandContext, options: {
  ids?: string[];
  linkedTo?: string;
  classRef?: string;
  depth?: string;
  fixpoint?: boolean;
  output?: string;
}): Promise<void> {
  const ids = requireExportSelectors("export json", options);
  // --class seeds the archive with the class's current members, mirroring
  // the markdown selector.
  let seeds = ids;
  if (options.classRef !== undefined) {
    const klass = await resolveClassRef(ctx, options.classRef);
    const detail = (await (await ctx.local()).getClass(klass.id)) as { members: Array<{ id: string }> };
    seeds = detail.members.map((member) => member.id);
  }
  const depth = parseDepth(options);
  const local = await ctx.local();
  const schemaIndex = await fetchSchemaIndex(local);
  const archive = await buildJsonArchiveDocument(local, schemaIndex, {
    ids: seeds,
    linkedTo: options.linkedTo,
    depth,
  });
  const text = renderJsonArchive(archive);
  const machine = { format: archive.format, version: archive.version, nodes: archive.nodes.length };
  if (options.output !== undefined) {
    writeFileSync(options.output, text, "utf8");
    emit(ctx, `wrote ${archive.nodes.length} nodes to ${options.output}\n`, machine);
    return;
  }
  emit(ctx, text, machine);
}

// --- bibliography round-trip (BibTeX import/export) -------------------------------

interface FullApiProperty {
  schemaId: string;
  schemaName: string;
  value: unknown;
  idx?: number;
}

interface FullApiObject {
  id: string;
  name: string | null;
  classIds: string[];
  properties?: FullApiProperty[];
}

function fullPropertiesOf(object: unknown): FullApiProperty[] {
  const properties = (object as FullApiObject | undefined)?.properties;
  return Array.isArray(properties) ? properties : [];
}

async function getFullObject(ctx: CommandContext, id: string): Promise<FullApiObject> {
  const body = await (await ctx.local()).getObject(id);
  return body.object as unknown as FullApiObject;
}

async function setProperty(
  ctx: CommandContext,
  objectId: string,
  propertySchemaId: string,
  value: unknown,
  idx = 0,
): Promise<void> {
  const local = await ctx.local();
  await local.setProperty(objectId, { propertySchemaId, value, idx });
  await warnIfPushPending(ctx, local);
}

const PROPERTY_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Property schema argument: a uuid is used verbatim; anything else resolves
 * against the workspace's schema list by (case-insensitive) name. */
async function resolvePropertySchemaRef(
  ctx: CommandContext,
  ref: string,
): Promise<{ id: string; name: string }> {
  if (PROPERTY_UUID_PATTERN.test(ref)) return { id: ref, name: ref };
  // Local-first (the server projection is content-empty for a sealed log).
  const body = (await ctx.local()).listPropertySchemas() as { propertySchemas: { id: string; name: string }[] };
  const wanted = ref.trim().toLowerCase();
  const matches = body.propertySchemas.filter((schema) => schema.name.toLowerCase() === wanted);
  if (matches.length === 0) failUsage(`no property schema named "${ref}" (pass a schema id, or one of the listed names)`);
  if (matches.length > 1) failUsage(`property schema name "${ref}" is ambiguous — pass a schema id`);
  return matches[0]!;
}

/** Fetch one schema's full detail (type + options + multi) — the write
 *  path's select honesty and the audit sweep both read the stored option
 *  set (the listing route carries only id + name). */
async function fetchSchemaDetail(ctx: CommandContext, schemaId: string): Promise<ApiPropertySchema> {
  // Local-first (the server's projection is content-empty for a sealed log).
  const local = await ctx.local();
  return (local.getPropertySchema(schemaId) as unknown as { propertySchema: ApiPropertySchema }).propertySchema;
}

interface SelectResolution {
  /** The wire value: option ids only (single or array per the schema's multi). */
  value: unknown;
  /** The label(s) that resolved to ids — reported on the machine surface. */
  resolvedFrom?: string | string[];
  /** True when --force stored a value no option matches (warned on stderr). */
  verbatim?: boolean;
}

/**
 * Select-value honesty — the write-path fix for stranded "label as value"
 * rows (a writer that passed option labels where the wire wants ids stored
 * the raw label; the value read back as a dead pill). Per element: an option
 * id passes verbatim; a label matching exactly one stored option resolves to
 * that id (case-insensitive); anything else fails LOUD, naming the stored
 * options — unless `force` stores it verbatim (the escape hatch for
 * genuinely drifted workspaces; the caller warns).
 */
function resolveSelectValue(schema: Pick<ApiPropertySchema, "name" | "type" | "options">, raw: unknown, force: boolean): SelectResolution {
  const options = schema.options ?? [];
  const resolveElement = (element: unknown): { id: string; resolvedFrom?: string; verbatim?: boolean } => {
    if (typeof element !== "string" || element.length === 0) {
      failUsage(`${schema.name}: select values are option ids or option labels (got ${JSON.stringify(element)})`);
    }
    const byId = options.find((option) => option.id === element);
    if (byId !== undefined) return { id: element };
    const byLabel = options.filter((option) => option.label.toLowerCase() === element.toLowerCase());
    if (byLabel.length === 1) return { id: byLabel[0]!.id, resolvedFrom: element };
    if (byLabel.length > 1) {
      failUsage(
        `${schema.name}: label "${element}" is ambiguous — pass the option id (matches: ${byLabel.map((option) => option.label).join(", ")})`,
      );
    }
    if (force) return { id: element, verbatim: true };
    failUsage(
      `${schema.name}: "${element}" matches no stored option — pass an option id or one of the labels ` +
        `(${options.map((option) => `${option.label} (${option.id})`).join(", ") || "the schema carries no options"}), ` +
        "or --force to store it verbatim",
    );
  };
  if (schema.type === "multi_select") {
    if (!Array.isArray(raw)) failUsage(`${schema.name}: multi_select values are a JSON array of option ids or labels`);
    const ids: string[] = [];
    const labels: string[] = [];
    let verbatim = false;
    for (const element of raw) {
      const resolved = resolveElement(element);
      ids.push(resolved.id);
      if (resolved.resolvedFrom !== undefined) labels.push(resolved.resolvedFrom);
      if (resolved.verbatim === true) verbatim = true;
    }
    return { value: ids, ...(labels.length > 0 ? { resolvedFrom: labels } : {}), ...(verbatim ? { verbatim: true } : {}) };
  }
  const resolved = resolveElement(raw);
  return {
    value: resolved.id,
    ...(resolved.resolvedFrom !== undefined ? { resolvedFrom: resolved.resolvedFrom } : {}),
    ...(resolved.verbatim === true ? { verbatim: true } : {}),
  };
}

/** `notees object property set` — value parses as JSON when it can (numbers,
 * booleans, {nodeId} refs for node-typed schemas), else stays a plain string.
 * Select-typed schemas run the value through `resolveSelectValue` first:
 * ids pass verbatim, labels resolve to their option id, anything else fails
 * loud (naming the stored options) unless --force stores it verbatim. */
function preparePropertySetValue(
  detail: PropertySchemaDetail,
  raw: unknown,
  force: boolean,
): { value: unknown; machineExtra?: Record<string, unknown>; warning?: string } {
  if (detail.type === "select" || detail.type === "multi_select") {
    const resolution = resolveSelectValue(detail as ApiPropertySchema, raw, force);
    return {
      value: resolution.value,
      ...(resolution.resolvedFrom !== undefined ? { machineExtra: { resolvedFrom: resolution.resolvedFrom } } : {}),
      ...(resolution.verbatim === true
        ? {
            machineExtra: { storedVerbatim: true },
            warning: `"${JSON.stringify(raw)}" matches no stored option of ${detail.name} — stored verbatim (--force)`,
          }
        : {}),
    };
  }
  return { value: raw };
}

/**
 * `notees object property set` — verifiable positional slot write. Online
 * default requires (a) slot read-back equals normalized value and (b) relay
 * ack for the envelope id; `--offline` explicitly selects local queue mode.
 */
async function objectPropertySet(
  ctx: CommandContext,
  id: string,
  schemaRef: string,
  value: string | undefined,
  options: { idx?: string; force?: boolean; valueFile?: string; valueStdin?: boolean; rawValue?: boolean; dryRun?: boolean },
): Promise<void> {
  const fileValue = options.valueFile !== undefined || options.valueStdin === true;
  if (fileValue && value !== undefined) failUsage("positional <value> and --value-file/--value-stdin are mutually exclusive");
  if (!fileValue && value === undefined) failUsage("object property set requires <value> (or --value-file <path> / --value-stdin)");
  const raw = fileValue ? await readTextPayload(ctx.io, options.valueFile, options.valueStdin, "--value") : value!;
  const schema = await resolvePropertySchemaRef(ctx, schemaRef);
  const detail = await fetchSchemaDetail(ctx, schema.id);
  const idx = parseSlotIndex(options.idx);
  let parsed: unknown = raw;
  if (options.rawValue !== true) {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      // Plain string value — the common case for text-ish schemas.
    }
  }

  const local = await ctx.local();
  // --dry-run: the SAME pure value shape/scope/select validation the real
  // write runs (zero writes: no enqueue, no push, no table mutation); an
  // invalid value throws the exact real CliError shape so callers get
  // identical messages without write-then-fail pollution.
  if (options.dryRun === true) {
    const outcome = dryRunPropertySet(local, {
      objectId: id,
      schemaId: schema.id,
      schemaName: schema.name,
      detail,
      rawValue: parsed,
      idx,
      force: options.force === true,
      prepareValue: preparePropertySetValue,
    });
    emit(
      ctx,
      `${JSON.stringify(outcome, null, 2)}\n`,
      { ...outcome, dryRun: true },
      { jsonWhenPiped: true },
    );
    return;
  }
  if (ctx.opts.offline === true) local.optOutWriteBarrier();
  const outcome = await executeSinglePropertySet(local, {
    objectId: id,
    schemaId: schema.id,
    schemaName: schema.name,
    detail,
    rawValue: parsed,
    idx,
    force: options.force === true,
    offline: ctx.opts.offline === true,
    prepareValue: preparePropertySetValue,
  });

  if (outcome.warning !== undefined) {
    ctx.io.stderr.write(`warning: ${outcome.warning}\n`);
  }

  if (!outcome.ok) {
    const details: Record<string, unknown> = {
      objectId: id,
      schemaId: schema.id,
      schemaName: schema.name,
      idx,
      slotValue: outcome.slotValue,
      applied: outcome.applied,
      acknowledged: outcome.acknowledged,
      verified: outcome.verified,
      outbox: outcome.outbox,
      ...(outcome.envelopeId !== null ? { envelopeId: outcome.envelopeId } : {}),
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      ...(outcome.reason === "lww_ignored"
        ? {
            propertySchemaId: schema.id,
            expectedValue: outcome.value,
            actualValue: outcome.slotValue,
            currentSlotHlc: outcome.currentSlotHlc ?? null,
            envelopeHlc: outcome.envelopeHlc ?? null,
          }
        : {}),
      ...(outcome.reason === "target_missing" ? { status: 404 } : {}),
    };
    throw new CliError(outcome.exitCode ?? EXIT.domain, outcome.error ?? "property set failed", details);
  }

  const body = await local.getObject(id);
  emit(
    ctx,
    `${JSON.stringify(body.object, null, 2)}\n`,
    {
      objectId: id,
      schemaId: schema.id,
      schemaName: schema.name,
      idx,
      object: body.object,
      slotValue: outcome.slotValue,
      applied: outcome.applied,
      acknowledged: outcome.acknowledged,
      verified: outcome.verified,
      ...(outcome.machineExtra ?? {}),
    },
    { jsonWhenPiped: true },
  );
}

/**
 * `notees object property set --batch --stdin` — verifiable batch property
 * writes from a JSON array of `{objectId, schema, value, idx?}`. Enqueues valid
 * items in input causal order and pushes ONCE through the engine's serialized
 * latch (never concurrent `push()`); `--jobs` governs validation/lookup only.
 * Default mode writes valid entries and exits 1 on per-item failures;
 * `--atomic` refuses any invalid entry before any write (exit 2) and applies
 * all valid items in one store transaction; `--verify-remote` pulls once after
 * acks and re-verifies each slot from the converged store.
 */
async function objectPropertySetBatch(ctx: CommandContext, options: {
  jobs?: string;
  stopOnError?: boolean;
  force?: boolean;
  atomic?: boolean;
  offline?: boolean;
  verifyRemote?: boolean;
}): Promise<void> {
  const raw = await readStdin(ctx.io);
  let entries: unknown[];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error("not an array");
    entries = parsed;
  } catch {
    throw new CliError(EXIT.usage, "--batch expects a JSON array of {objectId, schema, value, idx?} on stdin");
  }
  if (entries.length === 0) failUsage("--batch expects a non-empty JSON array");

  if (options.jobs !== undefined && !/^[1-9]\d*$/.test(options.jobs)) {
    failUsage("--jobs must be an integer between 1 and 32");
  }
  const jobs = Number(options.jobs ?? "8");
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) failUsage("--jobs must be an integer between 1 and 32");
  if (options.atomic === true && options.stopOnError === true) {
    failUsage("--atomic and --stop-on-error are mutually exclusive");
  }
  if (ctx.opts.offline === true && options.verifyRemote === true) {
    failUsage("--offline and --verify-remote are mutually exclusive");
  }

  // Structural + strict-idx pre-validation (throws exit 2 before ANY write).
  const structured = prevalidateBatchStructure(entries);
  const local = await ctx.local();
  if (ctx.opts.offline === true) local.optOutWriteBarrier();
  const execution = await executeBatchPropertySet(local, structured, entries.length, {
    force: options.force === true,
    stopOnError: options.stopOnError === true,
    atomic: options.atomic === true,
    offline: ctx.opts.offline === true,
    verifyRemote: options.verifyRemote === true,
    prepareValue: preparePropertySetValue,
    getDetail: (schemaId) =>
      local.getPropertySchema(schemaId).propertySchema as unknown as ApiPropertySchema,
  });

  for (const warning of execution.warnings) {
    ctx.io.stderr.write(`warning: ${warning}\n`);
  }

  const humanIds = execution.machine.objectIds.map((id) => `${id}\n`).join("");
  if (execution.errorMessage === null) {
    emit(ctx, humanIds, execution.machine);
    return;
  }
  if (execution.emitMachine) {
    emit(ctx, humanIds, execution.machine);
    throw new CliError(execution.exitCode, execution.errorMessage);
  }
  throw new CliError(execution.exitCode, execution.errorMessage, execution.machine);
}

/** `notees object property delete` — unsets one slot (idx) of a schema's value. */
async function objectPropertyDelete(
  ctx: CommandContext,
  id: string,
  schemaRef: string,
  options: { idx?: string },
): Promise<void> {
  const schema = await resolvePropertySchemaRef(ctx, schemaRef);
  const idx = parseSlotIndex(options.idx);
  await deleteProperty(ctx, id, schema.id, idx);
  const body = await (await ctx.local()).getObject(id);
  emit(ctx, `${JSON.stringify(body.object, null, 2)}\n`, { objectId: id, schemaId: schema.id, schemaName: schema.name, idx, object: body.object }, { jsonWhenPiped: true });
}

// --- covers --------------------------------------------------------------------

/**
 * The cover is a wire node field: `object.update`'s optional nullable
 * `coverAssetId` (SCHEMA.md "Node structure") — present writes, present-null
 * clears, exactly like `color`. The retired image-typed `cover` property
 * schema was superseded by the field and is never re-authored here. The
 * cover target is an ordinary asset-classed node; the `asset` class root is
 * seeded by the server on workspace bootstrap (SEEDED_SYSTEM_CLASSES), so no
 * family ensure is needed.
 */
const ASSET_CLASS_ID = SYSTEM_CLASS_UUIDS.asset;

interface FullObject {
  id: string;
  /** Wire node fields (null = unset) — exposed on every object projection. */
  coverAssetId?: string | null;
  bannerAssetId?: string | null;
  aliasedNodeId?: string | null;
  properties?: Array<{ schemaId: string; idx?: number; value: unknown }>;
  classIds?: string[];
  [key: string]: unknown;
}

async function getObject(ctx: CommandContext, id: string): Promise<FullObject> {
  const body = await (await ctx.local()).getObject(id);
  return body.object as FullObject;
}

/** The cover's asset node id on a node (null = no cover). */
function coverAssetOf(object: FullObject): string | null {
  return object.coverAssetId ?? null;
}

async function coverSetField(ctx: CommandContext, nodeId: string, coverAssetId: string | null): Promise<void> {
  const local = await ctx.local();
  await local.updateObject(nodeId, { coverAssetId });
  await warnIfPushPending(ctx, local);
}

/**
 * `notees cover set <nodeId> <file>` / `--asset <assetNodeId>` — the one-gesture
 * cover: (file: asset node + upload/attach | --asset: reuse a node) →
 * `coverAssetId` on the node. Replaces an existing cover by default (the old
 * asset node survives as an asset); --skip-existing makes scripts re-runnable
 * (prints the existing asset id, no writes).
 */
async function coverSet(
  ctx: CommandContext,
  nodeId: string,
  file: string | undefined,
  options: { asset?: string; skipExisting?: boolean },
): Promise<void> {
  const fromFile = file !== undefined;
  const fromAsset = options.asset !== undefined;
  if (fromFile === fromAsset) failUsage("cover set takes exactly one of <file> or --asset <assetNodeId>");
  const object = await getObject(ctx, nodeId);

  const existing = coverAssetOf(object);
  if (existing !== null && options.skipExisting === true) {
    emit(ctx, `${existing}\n`, { pageId: nodeId, assetId: existing, created: false, replaced: false });
    return;
  }
  let replaced: string | null = null;
  if (existing !== null) {
    replaced = existing;
    await coverSetField(ctx, nodeId, null);
  }

  let assetId: string;
  const local = await ctx.local();
  if (fromAsset) {
    assetId = options.asset!;
    const assetNode = await getObject(ctx, assetId);
    const classes = assetNode.classIds ?? [];
    if (!classes.includes(ASSET_CLASS_ID)) {
      await local.assignClass(assetId, ASSET_CLASS_ID);
    }
  } else {
    const created = await local.createObject({
      name: basename(file!),
      isEmbedded: false,
      classIds: [ASSET_CLASS_ID],
    });
    assetId = created.id;
    await uploadAsset(ctx, file!, assetId);
  }
  await coverSetField(ctx, nodeId, assetId);
  emit(ctx, `${assetId}\n`, { pageId: nodeId, assetId, created: true, replaced });
}

/** `notees cover get <nodeId>` — resolve the cover to its asset node id. */
async function coverGet(ctx: CommandContext, nodeId: string): Promise<void> {
  const object = await getObject(ctx, nodeId);
  const assetId = coverAssetOf(object);
  if (assetId === null) failUsage("node has no cover");
  let asset: FullObject | null = null;
  try {
    asset = await getObject(ctx, assetId);
  } catch {
    asset = null; // dangling reference — report the id, flag the asset.
  }
  emit(
    ctx,
    `${assetId}\n`,
    { pageId: nodeId, assetId, asset: asset === null ? null : { id: asset.id, name: asset.name ?? null } },
  );
}

/** `notees cover clear <nodeId>` — unset the cover; the asset node survives
 * (it stays an ordinary asset). */
async function coverClear(ctx: CommandContext, nodeId: string): Promise<void> {
  const object = await getObject(ctx, nodeId);
  const cleared = coverAssetOf(object);
  if (cleared === null) failUsage("node has no cover");
  await coverSetField(ctx, nodeId, null);
  emit(ctx, `${cleared}\n`, { pageId: nodeId, cleared: true, assetId: cleared });
}

async function deleteProperty(
  ctx: CommandContext,
  objectId: string,
  propertySchemaId: string,
  idx = 0,
): Promise<void> {
  const local = await ctx.local();
  await local.unsetProperty(objectId, propertySchemaId, idx);
  await warnIfPushPending(ctx, local);
}

// --- property schema verbs -----------------------------------------------------

const PROPERTY_TYPES = [
  "text",
  "number",
  "boolean",
  "datetime",
  "email",
  "select",
  "multi_select",
  "object",
  "image",
] as const;

interface ApiPropertySchema {
  id: string;
  name: string;
  type: string;
  multi: boolean;
  icon: string | null;
  /** The sole locality authority (the retired `scope` enum is gone): null =
   * global (any node may carry it); a non-empty class-id list = local to those
   * classes and their extends-ancestors. */
  scopeClassIds: string[] | null;
  options: Array<{ id: string; label: string }> | null;
  targetClassFilter: string[] | null;
  datePrecision: string | null;
  dateQualified: boolean | null;
}

async function propertyList(ctx: CommandContext): Promise<void> {
  // Local-first (the server projection is content-empty for a sealed log).
  const body = (await ctx.local()).listPropertySchemas() as { propertySchemas: ApiPropertySchema[] };
  // Resolve locality class ids to names for the human table (one listing
  // call; ids with no live class row fall back to the raw id).
  const scopedIds = [...new Set(body.propertySchemas.flatMap((schema) => schema.scopeClassIds ?? []))];
  const classNames = new Map<string, string>();
  if (scopedIds.length > 0) {
    const listing = (await (await ctx.local()).listClasses()) as {
      classes: Array<{ id: string; name: string }>;
    };
    for (const klass of listing.classes) classNames.set(klass.id, klass.name);
  }
  const rows = body.propertySchemas.map((schema) => [
    schema.name,
    schema.type,
    schema.multi ? "multi" : "",
    schema.scopeClassIds === null
      ? "global"
      : schema.scopeClassIds.map((id) => classNames.get(id) ?? id).join(", "),
    schema.id,
  ]);
  // Additive-only: the machine envelope gains a per-schema `valueShape`
  // discovery hint (accepted value shape per the store validator); the
  // human table is unchanged.
  const withHints = {
    propertySchemas: body.propertySchemas.map((schema) => ({
      ...schema,
      valueShape: valueShapeHintFor(schema),
    })),
  };
  emit(ctx, `${formatTable([["NAME", "TYPE", "MULTI", "SCOPE", "ID"], ...rows])}\n`, withHints);
}

async function propertyGet(ctx: CommandContext, schemaRef: string): Promise<void> {
  const schema = await resolvePropertySchemaRef(ctx, schemaRef);
  // Local-first (the server projection is content-empty for a sealed log).
  const local = await ctx.local();
  const body = local.getPropertySchema(schema.id) as unknown as { propertySchema: ApiPropertySchema };
  const eligibleClasses = await resolveEligibleClasses(ctx, body.propertySchema);
  const valueShape = valueShapeHintFor(body.propertySchema);
  emit(
    ctx,
    `${JSON.stringify({ ...body.propertySchema, eligibleClasses, valueShape }, null, 2)}\n`,
    { ...body, eligibleClasses, valueShape },
  );
}

/**
 * Client-side eligibility resolution for `property get`: scope is the sole
 * locality authority — `scopeClassIds: null` means global (every node), a
 * non-empty list means the scoped classes plus every class whose transitive
 * extends-closure reaches one. `via` is the shortest parent-chain from the
 * class up to a scoped class as readable names, or `["(scoped directly)"]`
 * when the class itself is in scope.
 */
async function resolveEligibleClasses(
  ctx: CommandContext,
  schema: ApiPropertySchema,
): Promise<Array<{ id: string; name: string; via: string[] }> | null> {
  if (schema.scopeClassIds === null) return null;
  const scoped = new Set(schema.scopeClassIds);
  const { classes } = (await (await ctx.local()).listClasses()) as { classes: ApiClassRow[] };
  const byId = new Map(classes.map((klass) => [klass.id, klass]));
  const eligible: Array<{ id: string; name: string; via: string[] }> = [];
  for (const klass of classes) {
    if (scoped.has(klass.id)) {
      eligible.push({ id: klass.id, name: klass.name, via: ["(scoped directly)"] });
      continue;
    }
    // BFS upward (extends may fan out) — the first scoped ancestor hit is the
    // shortest chain; the visited set guards against extends cycles.
    const visited = new Set<string>([klass.id]);
    let frontier: Array<{ id: string; chain: string[] }> = (klass.parentClassIds ?? []).map((parentId) => ({
      id: parentId,
      chain: [parentId],
    }));
    let via: string[] | null = null;
    while (frontier.length > 0) {
      const next: Array<{ id: string; chain: string[] }> = [];
      for (const step of frontier) {
        if (visited.has(step.id)) continue;
        visited.add(step.id);
        if (scoped.has(step.id)) {
          via = step.chain;
          break;
        }
        for (const parentId of byId.get(step.id)?.parentClassIds ?? []) {
          next.push({ id: parentId, chain: [...step.chain, parentId] });
        }
      }
      if (via !== null) break;
      frontier = next;
    }
    if (via !== null) {
      eligible.push({
        id: klass.id,
        name: klass.name,
        via: [klass.id, ...via].map((id) => displayClassName(byId.get(id)?.name ?? id)),
      });
    }
  }
  return eligible.sort((a, b) => displayClassName(a.name).localeCompare(displayClassName(b.name)));
}

/** `notees property create` — the server stamps the envelope; the schema id is
 * caller-chosen (UUIDv7 here, so a retry with the same args never collides
 * with a live schema). Option ids derive deterministically from the schema id
 * + label (idempotent re-runs land on the same option ids). */
async function propertyCreate(
  ctx: CommandContext,
  name: string,
  options: {
    type?: string;
    multi?: boolean;
    option?: string[];
    targetClass?: string[];
    pad?: string;
    decimals?: string;
    rounding?: string;
    default?: string;
  },
): Promise<void> {
  const type = options.type ?? "text";
  if (!(PROPERTY_TYPES as readonly string[]).includes(type)) {
    failUsage(`unknown property type "${type}" — one of: ${PROPERTY_TYPES.join(", ")}`);
  }
  const formats = options.pad !== undefined || options.decimals !== undefined || options.rounding !== undefined;
  if (formats && type !== "number") {
    failUsage("number formatting flags (--pad/--decimals/--rounding) require --type number");
  }
  const parseIntFlag = (label: string, raw: string | undefined, min: number, max: number): number | undefined => {
    if (raw === undefined) return undefined;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) failUsage(`${label} must be an integer ${min}–${max}`);
    return parsed;
  };
  const numberPad = parseIntFlag("--pad", options.pad, 1, 20);
  const numberDecimals = parseIntFlag("--decimals", options.decimals, 0, 10);
  const numberRounding = options.rounding as "round" | "floor" | "ceil" | "truncate" | undefined;
  if (options.rounding !== undefined && !["round", "floor", "ceil", "truncate"].includes(options.rounding)) {
    failUsage("--rounding must be one of: round, floor, ceil, truncate");
  }
  let defaultValue: unknown;
  if (options.default !== undefined) {
    try {
      defaultValue = JSON.parse(options.default) as unknown;
    } catch {
      failUsage("--default must be valid JSON (e.g. --default '\"n/a\"' or --default '42')");
    }
  }
  const propertySchemaId = uuidv7();
  const targetClassFilter: string[] = [];
  for (const ref of options.targetClass ?? []) {
    targetClassFilter.push((await resolveClassRef(ctx, ref)).id);
  }
  // Local-first write (E2EE-only: the server projection is content-empty
  // for a sealed log — every content write rides the envelope seam, sealed
  // at the boundary).
  const payload: Record<string, unknown> = {
    propertySchemaId,
    name,
    type,
    multi: options.multi === true,
    ...(options.option !== undefined && options.option.length > 0
      ? {
          options: options.option.map((label) => ({
            id: deriveUuid(`notees:property-option:${propertySchemaId}:${label}`),
            label,
          })),
        }
      : {}),
    ...(targetClassFilter.length > 0 ? { targetClassFilter } : {}),
    ...(numberPad !== undefined ? { numberPad } : {}),
    ...(numberDecimals !== undefined ? { numberDecimals } : {}),
    ...(numberRounding !== undefined ? { numberRounding } : {}),
    ...(options.default !== undefined ? { defaultValue } : {}),
  };
  const local = await ctx.local();
  await local.submitEnvelope(await local.makeEnvelope("propertySchema.create", payload, []), { push: false });
  await local.push();
  const body = { propertySchema: (local.getPropertySchema(propertySchemaId) as unknown as { propertySchema: ApiPropertySchema }).propertySchema };
  emit(ctx, `${body.propertySchema.id}\n`, body);
}

async function propertyRename(ctx: CommandContext, schemaRef: string, name: string): Promise<void> {
  const trimmed = name.trim();
  if (trimmed === "") failUsage("property rename: new name must not be empty");
  const schema = await resolvePropertySchemaRef(ctx, schemaRef);
  // Local-first write — the rename rides the envelope seam (see propertyCreate).
  const local = await ctx.local();
  await local.submitEnvelope(
    await local.makeEnvelope("propertySchema.update", { propertySchemaId: schema.id, name: trimmed }, []),
    { push: false },
  );
  await local.push();
  const body = { propertySchema: (local.getPropertySchema(schema.id) as unknown as { propertySchema: ApiPropertySchema }).propertySchema };
  emit(ctx, `${JSON.stringify(body.propertySchema, null, 2)}\n`, body, { jsonWhenPiped: true });
}

// --- property audit -------------------------------------------------------------

const NODE_REF_PATTERN_OK = (value: unknown): value is { nodeId: string } =>
  isRecord(value) && typeof (value as { nodeId?: unknown }).nodeId === "string";

/**
 * The audit's per-type value contract — returns the problem description or
 * null when the value is honest for the schema. Select membership is checked
 * against the STORED options (the drift this sweep exists for: values whose
 * option id no longer resolves render as dead pills in every client).
 */
function valueProblemOf(schema: ApiPropertySchema, value: unknown): string | null {
  const options = schema.options ?? [];
  switch (schema.type) {
    case "select":
      if (typeof value !== "string") return `not a string (${JSON.stringify(value)})`;
      return options.some((option) => option.id === value) ? null : `unknown option id "${value}"`;
    case "multi_select": {
      if (!Array.isArray(value)) return "not an array";
      const known = new Set(options.map((option) => option.id));
      const bad = value.filter((element) => typeof element !== "string" || !known.has(element));
      return bad.length > 0 ? `unknown elements ${JSON.stringify(bad)}` : null;
    }
    case "number":
      if (typeof value === "number" && Number.isFinite(value)) return null;
      if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
        return "numeric string (legacy encoding — rewrite as a number)";
      }
      return `not a number (${JSON.stringify(value)})`;
    case "boolean":
      return typeof value === "boolean" ? null : `not a boolean (${JSON.stringify(value)})`;
    case "text":
      if (typeof value === "string" || NODE_REF_PATTERN_OK(value)) return null;
      return `not a string or carrier ref (${JSON.stringify(value)})`;
    case "email":
      return typeof value === "string" ? null : `not a string (${JSON.stringify(value)})`;
    case "datetime": {
      if (NODE_REF_PATTERN_OK(value)) return null;
      if (isRecord(value) && ("start" in value || "end" in value)) {
        const sides = [value.start, value.end] as unknown[];
        for (const side of sides) {
          if (side === null || side === undefined || NODE_REF_PATTERN_OK(side)) continue;
          return `range side is not a {nodeId} slot (${JSON.stringify(side)})`;
        }
        return null;
      }
      return `not a datetime ref (${JSON.stringify(value)})`;
    }
    case "object":
    case "asset":
      return NODE_REF_PATTERN_OK(value) ? null : `not a {nodeId} ref (${JSON.stringify(value)})`;
    default:
      return null; // types without a shape contract in this sweep
  }
}

/**
 * `notees property audit <schema>` — schema-aware drift sweep over every
 * authored value row of the schema (the local store's projection — no
 * per-node round trips). Each drifted row names the object, the value, and
 * the problem. Dry-run by default and exit 0 either way — the report IS the
 * result (drift is data, not command failure). `--apply` repairs
 * select/multi_select drift to one chosen option (`--to` label|id, resolved
 * like the property-set path) with --jobs concurrency, then re-reads for the
 * honest remaining count; per-row failures collect into `failures` (exit 1
 * when any fail), mirroring the batch contract.
 */
async function propertyAudit(
  ctx: CommandContext,
  schemaRef: string,
  options: { apply?: boolean; to?: string; jobs?: string },
): Promise<void> {
  const schema = await resolvePropertySchemaRef(ctx, schemaRef);
  const detail = await fetchSchemaDetail(ctx, schema.id);
  const jobs = Number.parseInt(options.jobs ?? "8", 10);
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) failUsage("--jobs must be an integer between 1 and 32");

  const rows = (await ctx.local()).propertyValues(schema.id).values as Array<{
    objectId: string;
    objectName: string | null;
    elementId: string;
    idx: number;
    value: unknown;
  }>;
  const drift = rows.flatMap((row) => {
    const problem = valueProblemOf(detail, row.value);
    return problem === null
      ? []
      : [{ objectId: row.objectId, objectName: row.objectName, idx: row.idx, value: row.value, problem }];
  });

  let repaired: number | undefined;
  let remaining: number | undefined;
  const failures: Array<{ objectId: string; error: string }> = [];
  if (options.apply === true) {
    if (detail.type !== "select" && detail.type !== "multi_select") {
      failUsage(
        `property audit --apply repairs select/multi_select drift only — "${detail.name}" is ${detail.type} (report-only)`,
      );
    }
    if (options.to === undefined || options.to.length === 0) {
      failUsage("property audit --apply requires --to <option label|id>");
    }
    const target = resolveSelectValue(detail, detail.type === "multi_select" ? [options.to] : options.to, false);
    const queue = [...drift];
    let done = 0;
    await Promise.all(
      Array.from({ length: Math.min(jobs, queue.length) }, async () => {
        for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
          try {
            await setProperty(ctx, item.objectId, schema.id, target.value, item.idx);
            done += 1;
          } catch (error) {
            failures.push({ objectId: item.objectId, error: error instanceof Error ? error.message : String(error) });
          }
        }
      }),
    );
    repaired = done;
    // Honest verification: re-read the whole sweep and count what is still drifted.
    const after = (await ctx.local()).propertyValues(schema.id).values as Array<{ value: unknown }>;
    remaining = after.filter((row) => valueProblemOf(detail, row.value) !== null).length;
  }

  const machine: Record<string, unknown> = {
    schemaId: schema.id,
    schemaName: detail.name,
    type: detail.type,
    checked: rows.length,
    problems: drift.length,
    drift,
    ...(repaired !== undefined ? { repaired, remaining, failures } : {}),
  };
  const tableRows = drift.map((row) => [
    row.objectName ?? row.objectId,
    String(row.idx),
    JSON.stringify(row.value).slice(0, 60),
    row.problem,
  ]);
  const summary =
    `checked ${rows.length} ${detail.name} value${rows.length === 1 ? "" : "s"} — ${drift.length} drifted\n` +
    (repaired !== undefined
      ? `repaired ${repaired} → ${options.to} (${failures.length} failed; ${remaining} still drifted after re-read)\n`
      : "dry-run — re-run with --apply --to <option label|id> to repair (select/multi_select only)\n");
  emit(
    ctx,
    (tableRows.length > 0 ? `${formatTable([["OBJECT", "IDX", "VALUE", "PROBLEM"], ...tableRows])}\n` : "") + summary,
    machine,
  );
  if (failures.length > 0) {
    throw new CliError(
      EXIT.domain,
      `audit repair: ${failures.length}/${drift.length} failed (${failures.slice(0, 5).map((f) => `${f.objectId}: ${f.error}`).join("; ")})`,
      machine,
    );
  }
}

/** `notees property delete` — soft-delete (authored values survive; the same
 * UUID can be recreated later, the delete+recreate path the register blesses
 * pending PG3). Preview-first like the other destructive verbs. */
async function propertyDelete(
  ctx: CommandContext,
  schemaRef: string,
  options: { yes?: boolean },
): Promise<void> {
  const schema = await resolvePropertySchemaRef(ctx, schemaRef);
  await confirmDestructive(ctx, options, {
    preview: `About to delete property schema "${schema.name}": authored values survive, but every binding and the schema row go inactive.`,
    refusal: `Refusing to delete property schema "${schema.name}": authored values survive, but every binding and the schema row go inactive.\nRe-run with --yes to proceed.\n`,
    detail: { schemaId: schema.id },
  });
  // Local-first write — the soft-delete rides the envelope seam.
  const local = await ctx.local();
  await local.submitEnvelope(
    await local.makeEnvelope("propertySchema.delete", { propertySchemaId: schema.id }, []),
    { push: false },
  );
  await local.push();
  emit(ctx, `deleted ${schema.id}\n`, { id: schema.id, deleted: true });
}

/** `notees property bind` — the class.property.set upsert. The binding is
 * presence-only since the property-definition batch: `sequence`, `required`,
 * and `defaultValue` retired from the binding (the strict schema rejects
 * them), and the one global default moved to the property schema
 * (`property create --default`) — class properties render as a pure
 * alphabetical list by property name. The endpoint requires at least one
 * binding field, so a bind writes `active: true`. */
async function propertyBind(
  ctx: CommandContext,
  classRef: string,
  schemaRef: string,
): Promise<void> {
  const klass = await resolveClassRef(ctx, classRef);
  const schema = await resolvePropertySchemaRef(ctx, schemaRef);
  // Local-first write — the binding upsert rides the envelope seam.
  const local = await ctx.local();
  await local.submitEnvelope(
    await local.makeEnvelope("class.property.set", { classId: klass.id, propertySchemaId: schema.id, active: true }, []),
    { push: false },
  );
  await local.push();
  const res = { binding: local.classPropertyBinding(klass.id, schema.id) ?? { propertySchemaId: schema.id, active: true } };
  emit(ctx, `${JSON.stringify(res.binding, null, 2)}\n`, { classId: klass.id, ...res }, { jsonWhenPiped: true });
}

async function propertyUnbind(ctx: CommandContext, classRef: string, schemaRef: string): Promise<void> {
  const klass = await resolveClassRef(ctx, classRef);
  const schema = await resolvePropertySchemaRef(ctx, schemaRef);
  // Local-first write — the soft-unbind rides the envelope seam.
  const local = await ctx.local();
  await local.submitEnvelope(
    await local.makeEnvelope("class.property.set", { classId: klass.id, propertySchemaId: schema.id, active: false }, []),
    { push: false },
  );
  await local.push();
  const res = { unbound: (local.classPropertyBinding(klass.id, schema.id)?.active ?? false) === false };
  emit(ctx, `unbound ${schema.name} from ${klass.name}\n`, { classId: klass.id, schemaId: schema.id, ...res });
}

/**
 * Get-or-create a property schema by its fixed system UUID (all replicas
 * converge on the same ids). Seeded workspaces already carry the
 * bibliographic schemas, so the create path only fires for unseeded ones.
 *
 * Drift note (no migration): workspaces seeded during the brief
 * text-authors window carry`authors` as text-multi from that
 * seed spec. The fixed UUID matches, so this get-or-create is a no-op
 * there and the stored row keeps its old type (throwaway data).
 */
async function ensurePropertySchema(ctx: CommandContext, name: SystemPropertyName): Promise<void> {
  const propertySchemaId = SYSTEM_PROPERTY_UUIDS[name];
  const local = await ctx.local();
  try {
    local.getPropertySchema(propertySchemaId);
    return;
  } catch (error) {
    if (!(error instanceof CliError) || error.exitCode !== EXIT.domain) throw error;
  }
  const spec = SYSTEM_PROPERTY_SPECS[name];
  if (spec === undefined) throw new CliError(EXIT.domain, `no system spec for property schema "${name}"`);
  // Local-first write — the ensure rides the envelope seam.
  await local.submitEnvelope(
    await local.makeEnvelope(
      "propertySchema.create",
      {
        propertySchemaId,
        name,
        type: spec.type,
        multi: spec.multi ?? false,
        ...(spec.options !== undefined ? { options: spec.options } : {}),
        ...(spec.targetClassFilter !== undefined
          ? { targetClassFilter: spec.targetClassFilter.map((className: SystemClassName) => SYSTEM_CLASS_UUIDS[className]) }
          : {}),
      },
      [],
    ),
    { push: false },
  );
  await local.push();
}

// --- source imports (bibtex / csl-json / zotero-rdf) -----------------------------

interface SourceImportOptions {
  dryRun?: boolean;
  /** Match-only mode (the --no-create flag): apply updates/adoptions, skip entries that would create a source. */
  create?: boolean;
  /** Identifier adoption tiers (zotero-rdf): when the citekey misses, match by doi, then isbn, before the title adoption. */
  adoptByIdentifier?: boolean;
  /** Notees-wins fill (zotero-rdf): write only the properties the matched node does not already hold a value for. */
  fillOnlyEmpty?: boolean;
  /** Per-item extra schema fills beyond the shared CSL spec (zotero-rdf). */
  extraFills?: (item: CslItem) => SourceFieldFill[];
  /** The venue fills (bibtex / csl-json): container-title/volume/issue/page/ISSN
   *  from the shared CSL item, binding-gated. Written with the format's
   *  entry-authoritative semantics (setIfChanged on create and update). */
  venueFills?: (item: CslItem) => SourceFieldFill[];
  /** zotero-rdf parser counters/reports folded into the machine report. */
  parserExtras?: {
    keylessSkipped: Array<{ id: string; title: string }>;
    tagsSkipped: number;
    attachmentsSkipped: number;
    publisherNameMissing: number;
  };
}

/** One planned/applied schema fill (the report's per-entry `fills` rows). */
interface SourceFieldFill {
  name: SystemPropertyName;
  value: unknown;
}

interface SourceImportCounts {
  created: number;
  updated: number;
  /** Title-matched nodes adopted into the bibliography (renamed + citekey set). */
  adopted: number;
  /** Entries not imported (match-only mode + unkeyed top-level RDF items). */
  skipped: number;
  /** Extra nodes sharing an adopted title (adopted the first, counted the rest). */
  ambiguous: number;
  persons: number;
  personsCreated: number;
  /** zotero-rdf: dc:subject tags seen but never mapped (class tags differ). */
  tagsSkipped?: number;
  /** zotero-rdf: z:Attachment items + link:link attachment entries skipped. */
  attachmentsSkipped?: number;
}

interface ImportEntryPlan {
  citekey: string | null;
  action: "create" | "update" | "adopt" | "skip";
  nodeId?: string;
  title: string;
  /** Legacy plan rows — imports no longer touch persons; always []. Kept for --json additive stability. */
  persons: Array<{ literal: string; action: "existing" | "create"; nodeId?: string }>;
  /** Class the adoption would assign (eligibility repair) — absent when not needed. */
  classAssign?: string;
  /** Per-field schema fills planned for this entry (zotero-rdf's Notees-wins
   *  set; the venue set — container/volume/issue/pages/ISSN — for
   *  bibtex/csl-json) — [] when nothing would fill. */
  fills?: SourceFieldFill[];
}

/**
 * The source base family: the vendored SYSTEM_PROPERTY_SPECS entries riding
 * `bindTo: "source"` WITHOUT `bind: false` — bound on the source base itself
 * (citekey, authors, doi, isbn, publicationDate, publisher, url, attachments,
 * pmid, pmcid, linkedAuthors, editors), so every source-class member carries
 * them through the extends chain. Everything else in the pool is per-class
 * and gated by the binding roster below.
 */
const SOURCE_BASE_PROPERTIES: ReadonlySet<SystemPropertyName> = new Set(
  (Object.entries(SYSTEM_PROPERTY_SPECS) as Array<[
    SystemPropertyName,
    { bindTo?: string; bind?: boolean },
  ]>)
    .filter(([, spec]) => spec.bindTo === "source" && spec.bind !== false)
    .map(([name]) => name),
);

/**
 * Every pool property an item of one source class may take: the vendored
 * SYSTEM_SOURCE_CLASS_BINDINGS roster for the class (the full Zotero
 * alignment table) plus the base family. A parsed field bound nowhere on the
 * item's class never becomes a fill — the aligned set is exactly this.
 */
function sourceClassProperties(className: string): ReadonlySet<SystemPropertyName> {
  const allowed = new Set<SystemPropertyName>(SOURCE_BASE_PROPERTIES);
  const bindings = (SYSTEM_SOURCE_CLASS_BINDINGS as Partial<Record<string, readonly (SystemPropertyName | { property: SystemPropertyName; pinned?: boolean })[]>>)[className];
  if (bindings !== undefined) {
    for (const ref of bindings) allowed.add(sourceBindingPropertyOf(ref));
  }
  return allowed;
}

/**
 * bibtex / csl-json: the venue fills the shared CSL item carries —
 * container-title/volume/issue/page/ISSN (bibToCsl parses them; without this
 * they silently vanished). Gated by the item's class binding roster like the
 * zotero-rdf extras: a field the class does not bind never becomes a fill.
 * The container title lands on the class's container property — a book
 * section's parent is the Book title, a proceedings paper's the Proceedings
 * title, a web page's the Website title (the zotero-rdf parser's tag-driven
 * containerTitleProperty convention, CSL type as the tag); everything else
 * takes the Publication title.
 */
const VENUE_CONTAINER_PROPERTY: Partial<Record<string, SystemPropertyName>> = {
  book_section: "bookTitle",
  conference: "proceedingsTitle",
  conference_paper: "proceedingsTitle",
  presentation: "proceedingsTitle",
  web_page: "websiteTitle",
  blog_post: "blogTitle",
  forum_post: "forumTitle",
};

function venueFillsOf(item: CslItem): SourceFieldFill[] {
  const className = cslTypeToClassName(item.type);
  const candidates: SourceFillCandidate[] = [];
  if (item["container-title"] !== undefined && item["container-title"].length > 0) {
    candidates.push({
      name: VENUE_CONTAINER_PROPERTY[className] ?? "publicationTitle",
      value: item["container-title"],
    });
  }
  if (item.volume !== undefined) candidates.push({ name: "volume", value: item.volume });
  if (item.issue !== undefined) candidates.push({ name: "issue", value: item.issue });
  if (item.page !== undefined) candidates.push({ name: "pages", value: item.page });
  if (item.ISSN !== undefined) candidates.push({ name: "issn", value: item.ISSN });
  // The shared gating core (the reconcile planner's): a field the class does
  // not bind never becomes a fill.
  return gateSourceFillCandidates(candidates, {
    held: new Set(),
    roster: sourceClassProperties(className),
  }).fills.map(({ name, value }) => ({ name, value }));
}

/**
 * zotero-rdf only: the schema fills beyond the shared CSL spec (the parser's
 * ZoteroItem extras), gated by the item's class binding roster — a field the
 * class does not bind (numPages on a journal article, z:code on a document)
 * is parsed but never filled. The container title follows the container
 * resource's tag when the parser resolved one (bib:Journal → publicationTitle,
 * bib:Book → bookTitle, bib:ConferenceProceedings → proceedingsTitle,
 * bib:Series → series, bib:Website → websiteTitle, bib:Blog → blogTitle);
 * otherwise the class convention — a book_section's parent title is the Book
 * title, everything else's is the Publication title.
 */
function zoteroExtraFills(item: CslItem): SourceFieldFill[] {
  const z = item as ZoteroItem;
  const className = cslTypeToClassName(item.type);
  const candidates: SourceFillCandidate[] = [];
  const push = (name: SystemPropertyName, value: string | undefined): void => {
    if (value !== undefined) candidates.push({ name, value });
  };
  push("abstract", z.abstract);
  push("volume", z.volume);
  push("issue", z.issue);
  push("pages", z.page);
  push("issn", z.ISSN);
  push("language", z.language);
  push("shortTitle", z.shortTitle);
  push("extra", z.extra);
  if (z.identifiers !== undefined && z.identifiers.length > 0) {
    push("identifier", z.identifiers.join("; "));
  }
  push("rights", z.rights);
  push("edition", z.edition);
  push("pmcid", z.pmcid);
  push("pmid", z.pmid);
  push("numPages", z.numPages);
  push("libraryCatalog", z.libraryCatalog);
  push("court", z.court);
  push("code", z.code);
  push("codeNumber", z.codeNumber);
  push("workType", z.workType);
  push("session", z.session);
  push("accessDate", z.accessDate);
  push("callNumber", z.callNumber);
  // dcterms:isPartOf merges (the item's own values already won in the
  // parser): the container's scalar fields, its ISSN, and its title.
  if (z.poolFields !== undefined) {
    for (const [name, value] of Object.entries(z.poolFields)) {
      push(name as SystemPropertyName, value);
    }
  }
  push("issn", z.containerIssn);
  if (z["container-title"] !== undefined && z["container-title"].length > 0) {
    push(
      z.containerTitleProperty ?? (className === "book_section" ? "bookTitle" : "publicationTitle"),
      z["container-title"],
    );
  }
  // The shared gating core (the reconcile planner's): the class binding
  // roster decides which parsed fields may become fills.
  return gateSourceFillCandidates(candidates, {
    held: new Set(),
    roster: sourceClassProperties(className),
  }).fills.map(({ name, value }) => ({ name, value }));
}

/**
 * zotero-rdf only: every schema write the entry plans beyond its identity —
 * the shared CSL spec fields plus the parser's ZoteroItem extras. Notees-wins:
 * only the fields the matched node does not already hold (`heldSchemaIds`;
 * freshly created nodes hold nothing, so creation fills everything).
 * Bibliographic imports NEVER write linkedAuthors —
 * creators ride the text `authors`/`editors` rows only.
 */
function plannedFills(
  spec: ReturnType<typeof cslToNodeSpecs>,
  item: CslItem,
  heldSchemaIds: Set<string>,
  fillOnlyEmpty: boolean,
): SourceFieldFill[] {
  // The shared gating core (the reconcile planner's): Notees-wins filters
  // against the held set when fillOnlyEmpty rides; the candidate ORDER is
  // the historical one (spec fields, creators, then the Zotero extras) so
  // the report and the write sequence read exactly as before.
  const held = fillOnlyEmpty ? heldSchemaIds : new Set<string>();
  const head: SourceFillCandidate[] = [];
  if (spec.doi !== undefined) head.push({ name: "doi", value: spec.doi });
  if (spec.isbn !== undefined) head.push({ name: "isbn", value: spec.isbn });
  if (spec.url !== undefined) head.push({ name: "url", value: spec.url });
  if (spec.publisher !== undefined) head.push({ name: "publisher", value: spec.publisher });
  if (spec.publicationDate !== undefined) {
    head.push({ name: "publicationDate", value: spec.publicationDate });
  }
  const creators: SourceFillCandidate<string[]>[] = [];
  const authorLiterals = spec.authors.filter((literal) => literal.length > 0);
  if (authorLiterals.length > 0) creators.push({ name: "authors", value: authorLiterals });
  if (spec.editors !== undefined && spec.editors.some((literal) => literal.length > 0)) {
    creators.push({ name: "editors", value: spec.editors.filter((literal) => literal.length > 0) });
  }
  const tail: SourceFillCandidate[] = zoteroExtraFills(item).map(({ name, value }) => ({
    name,
    value: value as string,
  }));
  return [
    ...gateSourceFillCandidates(head, { held }).fills,
    ...gateSourceFillCandidates(creators, { held }).fills,
    ...gateSourceFillCandidates(tail, { held }).fills,
  ].map(({ name, value }) => ({ name, value }));
}

function readImportFile(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8");
  } catch (error) {
    throw new CliError(EXIT.usage, `cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Articles/prepositions dropped before title matching (EN + ES) — they overmatch. */
const TITLE_STOPWORDS = new Set(["a", "an", "the", "of", "in", "on", "for", "and", "or", "to", "de", "del", "la", "el", "las", "los", "y", "en", "con", "por", "para", "un", "una", "al"]);

/**
 * `notees import koreader <dir>` — the KOReader connector (docsettings
 * sidecars: reading state + highlights). The executable half of the
 * koreader plugin's importer declaration (the runtime is parked; the
 * manifest bridges to it). Per sidecar: find-or-create the book source
 * (title match against the library, the bibliography idiom), sync the
 * reading state onto the workspace's `Estado`/`Primera lectura`/`Última
 * lectura`/`Abandonado el` properties when present (skipped with a count
 * when absent — the tracker is personal vocabulary, never assumed), and
 * land the highlights as quote blocks under the book with the
 * `KOReader ·` marker convention (idempotent: quote text is the upsert
 * identity). `--dry-run` plans and writes nothing.
 */
async function importKoreader(ctx: CommandContext, dir: string, options: { dryRun?: boolean }): Promise<void> {
  const { readdirSync, statSync } = await import("node:fs");
  const { join: joinPath } = await import("node:path");
  const luaFiles: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const full = joinPath(current, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (entry.endsWith(".lua")) luaFiles.push(full);
    }
  };
  try {
    walk(dir);
  } catch (error) {
    throw new CliError(EXIT.usage, `cannot read ${dir}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (luaFiles.length === 0) {
    throw new CliError(EXIT.domain, `no .lua docsettings sidecars found under ${dir}`);
  }

  const books = [];
  const skipped: Array<{ file: string; error: string }> = [];
  for (const file of luaFiles) {
    try {
      books.push(parseKoreaderSidecar(file, readImportFile(file)));
    } catch (error) {
      skipped.push({ file, error: error instanceof Error ? error.message : String(error) });
    }
  }

  const dryRun = options.dryRun === true;
  const local = await ctx.local();
  // Reading-state vocabulary: present only in workspaces that carry the
  // tracker (the owner's); resolved once, by name.
  const estado = await resolvePropertySchemaRef(ctx, "Estado").catch(() => null);
  const estadoOptions = new Map<string, string>();
  if (estado !== null) {
    // Local-first (the server projection is content-empty for a sealed log).
    const full = local.getPropertySchema(estado.id) as unknown as {
      propertySchema: { options?: Array<{ id: string; label: string }> };
    };
    for (const option of full.propertySchema.options ?? []) estadoOptions.set(option.label, option.id);
  }
  const dateSchemas: Record<string, string | null> = {};
  for (const name of ["Primera lectura", "Última lectura", "Abandonado el"]) {
    dateSchemas[name] = await resolvePropertySchemaRef(ctx, name).then((s) => s.id).catch(() => null);
  }

  const counts = {
    books: books.length,
    matched: 0,
    created: 0,
    readStateSynced: 0,
    readStateSkipped: 0,
    highlightsAdded: 0,
    highlightsExisting: 0,
    skipped: skipped.length,
  };
  const skippedFiles = skipped;
  const report: Array<{ title: string; action: string }> = [];

  // Hyphens/apostrophes JOIN words ("peri-implantitis" is ONE term — splitting
  // it makes components overmatch across different works); other punctuation
  // separates.
  const norm = (s: string): string =>
    s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[-']/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  const findBook = async (title: string): Promise<string | null> => {
    const words = norm(title).split(" ").slice(0, 6).join(" ");
    if (words === "") return null;
    const body = await local.listObjects({ q: words });
    let best: { id: string; score: number } | null = null;
    const target = norm(title);
    for (const object of body.objects as Array<{ id: string; name?: string | null }>) {
      const candidate = norm(object.name ?? "");
      if (candidate === "") continue;
      // Word-containment over CONTENT words (stopwords dropped — "of"/"de"
      // overmatch across unrelated titles): every target word present in the
      // candidate wins (author suffixes still match); similar-length unrelated
      // strings (highlight marker blocks) share few content words and fail.
      const targetWords = new Set(target.split(" ").filter((w) => !TITLE_STOPWORDS.has(w)));
      const candidateWords = new Set(candidate.split(" "));
      let hits = 0;
      for (const word of targetWords) if (candidateWords.has(word)) hits += 1;
      const score = targetWords.size === 0 ? 0 : hits / targetWords.size;
      if (score >= 0.75 && (best === null || score > best.score)) best = { id: object.id, score };
    }
    return best?.id ?? null;
  };

  for (const book of books) {
    let bookId = await findBook(book.title);
    let action: string;
    if (bookId === null) {
      action = "create";
      if (!dryRun) {
        const name = book.author !== null ? `${book.title}, de ${book.author}` : book.title;
        const created = await local.createObject({ isEmbedded: false, name, classIds: [SYSTEM_CLASS_UUIDS.book] });
        bookId = created.id;
      }
      counts.created += 1;
    } else {
      action = "match";
      counts.matched += 1;
    }
    if (bookId === null) continue; // dry-run would-create

    // Reading state (only when the tracker vocabulary exists).
    if (estado === null || estadoOptions.size === 0) {
      counts.readStateSkipped += book.lastRead !== null || book.status !== "unknown" ? 1 : 0;
    } else {
      const targetLabel =
        book.status === "finished" || book.status === "complete"
          ? "Consumido"
          : book.status === "abandoned"
            ? "Abandonado"
            : book.status === "reading" && book.percentFinished > 0
              ? "Leyendo"
              : null;
      if (targetLabel !== null && estadoOptions.has(targetLabel)) {
        counts.readStateSynced += 1;
        if (!dryRun) {
          await local.setProperty(bookId, { propertySchemaId: estado.id, value: estadoOptions.get(targetLabel)! });
          if (book.lastRead !== null) {
            const iso = new Date(book.lastRead * 1000).toISOString().slice(0, 10);
            const ref = await ensureDateChainRef(ctx, iso, "day");
            const ultima = dateSchemas["Última lectura"];
            if (ultima != null) await local.setProperty(bookId, { propertySchemaId: ultima, value: ref });
            const primera = dateSchemas["Primera lectura"];
            if (primera != null) {
              const held = fullPropertiesOf(await getFullObject(ctx, bookId)).some(
                (p) => p.schemaId === primera,
              );
              if (!held) await local.setProperty(bookId, { propertySchemaId: primera, value: ref });
            }
            const abandon = dateSchemas["Abandonado el"];
            if (abandon != null) {
              if (targetLabel === "Abandonado") {
                await local.setProperty(bookId, { propertySchemaId: abandon, value: ref });
              } else {
                const held = fullPropertiesOf(await getFullObject(ctx, bookId)).some((p) => p.schemaId === abandon);
                if (held) await local.unsetProperty(bookId, abandon, 0);
              }
            }
          }
        }
      }
    }

    // Highlights: quote blocks under the book; quote text is the identity.
    if (book.annotations.length > 0) {
      const children = (await local.listObjects({ parent: bookId })).objects as Array<{ id: string; name?: string | null }>;
      const existingQuotes = new Set(children.map((c) => norm(c.name ?? "")));
      for (const annotation of book.annotations) {
        if (existingQuotes.has(norm(annotation.text))) {
          counts.highlightsExisting += 1;
          continue;
        }
        counts.highlightsAdded += 1;
        if (dryRun) continue;
        const quote = await local.createObject({
          isEmbedded: true,
          parentId: bookId,
          contentAst: [{ type: "text", text: annotation.text }],
        });
        const markerParts = ["KOReader"];
        if (annotation.page !== null) markerParts.push(`p. ${annotation.page}`);
        if (annotation.chapter !== null) markerParts.push(annotation.chapter);
        if (annotation.datetime !== null) markerParts.push(annotation.datetime);
        await local.createObject({
          isEmbedded: true,
          parentId: quote.id,
          contentAst: [{ type: "text", text: markerParts.join(" · ") }],
        });
        if (annotation.note !== null) {
          await local.createObject({
            isEmbedded: true,
            parentId: quote.id,
            contentAst: [{ type: "text", text: `KOReader note · ${annotation.note}` }],
          });
        }
      }
    }
    report.push({ title: book.title, action });
  }

  const human =
    `koreader sync (${dir}) — ${counts.books} books (${counts.matched} matched, ${counts.created} created), ` +
    `read state ${counts.readStateSynced} synced / ${counts.readStateSkipped} skipped, ` +
    `highlights ${counts.highlightsAdded} added / ${counts.highlightsExisting} existing` +
    (counts.skipped > 0 ? `, ${counts.skipped} sidecars skipped (unparsable)` : "") +
    (dryRun ? " — dry run, nothing written" : "") +
    `\n`;
  emit(ctx, human, { ...counts, dryRun, skippedFiles, report });
}


/** The property schemas an import may touch (citekey always; the rest only when used). */
function usedSchemaNames(items: CslItem[]): Set<SystemPropertyName> {
  const used = new Set<SystemPropertyName>(["citekey"]);
  for (const item of items) {
    if (item.DOI !== undefined) used.add("doi");
    if (item.ISBN !== undefined) used.add("isbn");
    if (item.URL !== undefined) used.add("url");
    if (item.publisher !== undefined) used.add("publisher");
    if (item.issued !== undefined) used.add("publicationDate");
    if ((item.author ?? []).length > 0) used.add("authors");
    if ((item.editor ?? []).length > 0) used.add("editors");
  }
  return used;
}

/** The server's /api/resolve unified record (the shape buildRecord emits —
 *  not a CslItem: `fields` is already filtered to the RESOLVED class's own
 *  bindings, creators are formatted "Family, Given" strings). */
interface ResolverRecord {
  classKey: string;
  title: string;
  authors: string[];
  editors: string[];
  fields: Record<string, string>;
  doi?: string;
  isbn?: string;
  pmid?: string;
  pmcid?: string;
  url?: string;
  year?: number;
  publisher?: string;
}

/**
 * `notees source fetch-metadata <id>` — resolve the source's DOI (else its
 * PMID) through the server's metadata resolver and fill the properties the
 * node does not already hold. Notees-wins: owner-fixed values are never
 * clobbered; title and class are never rewritten (the node is the
 * authority on its own identity). The record's `fields` (already the
 * resolved class's OWN bindings server-side) gate through the NODE's class
 * binding roster — a node carrying a different source type only fills what
 * its own class binds, the imports' contract. Authors/Editors fill only
 * when the node holds none (the citation track present wins); the
 * publication date rides the year date-chain node, the import's
 * ensure-then-link idiom. `--dry-run` reports the plan and writes nothing.
 */
/**
 * `notees source mark-read|resume|abandon <id>` — the reading-tracker
 * gestures (the web detail pane's CLI twin): Estado LWW + the dates per
 * their semantics (primera fill-once, última overwrite, abandonado-el
 * mirror), resolved by schema NAME (the tracker is opt-in vocabulary —
 * absent schemas fail loud naming the fix). `abandon --reason <text>` lands
 * the why as a note block under the source (content, not a property).
 */
async function sourceReadingGesture(
  ctx: CommandContext,
  id: string,
  gesture: "mark-read" | "resume" | "abandon",
  options: { reason?: string },
): Promise<void> {
  const estado = await resolvePropertySchemaRef(ctx, "Estado").catch(() => null);
  if (estado === null) {
    throw new CliError(EXIT.domain, "the reading tracker is not set up in this workspace — enable it in Sources settings (or create the 'Estado' property)");
  }
  // Local-first (the server projection is content-empty for a sealed log).
  const estadoSchema = (await ctx.local()).getPropertySchema(estado.id) as unknown as {
    propertySchema: { options?: Array<{ id: string; label: string }> };
  };
  const optionOf = (label: string): string | undefined =>
    estadoSchema.propertySchema.options?.find((o) => o.label === label)?.id;
  const targetLabel = gesture === "mark-read" ? "Consumido" : gesture === "resume" ? "Leyendo" : "Abandonado";
  const optionId = optionOf(targetLabel);
  if (optionId === undefined) {
    throw new CliError(EXIT.domain, `the Estado select has no ${JSON.stringify(targetLabel)} option`);
  }
  const local = await ctx.local();
  const object = await getFullObject(ctx, id);
  if (sourceClassOf(object.classIds) === undefined) {
    throw new CliError(EXIT.domain, `node ${id} carries no source class — the reading tracker is for library sources`);
  }
  const held = new Set(
    fullPropertiesOf(object)
      .filter((p) => typeof p.value === "string" && p.value.length > 0 || (typeof p.value === "object" && p.value !== null))
      .map((p) => p.schemaId),
  );
  await setProperty(ctx, id, estado.id, optionId);
  const today = todayIsoLocal();
  const clearAbandon = async (): Promise<void> => {
    const abandonId = await resolvePropertySchemaRef(ctx, "Abandonado el").then((s) => s.id).catch(() => null);
    if (abandonId !== null && held.has(abandonId)) await local.unsetProperty(id, abandonId, 0);
  };
  if (gesture === "resume") {
    await clearAbandon();
  } else {
    const ref = await ensureDateChainRef(ctx, today, "day");
    if (gesture === "abandon") {
      const abandonId = await resolvePropertySchemaRef(ctx, "Abandonado el").then((s2) => s2.id).catch(() => null);
      if (abandonId !== null) await setProperty(ctx, id, abandonId, ref);
      const reason = options.reason?.trim() ?? "";
      if (reason !== "") {
        await local.createObject({
          isEmbedded: true,
          parentId: id,
          contentAst: [{ type: "text", text: `Abandonado: ${reason}` }],
        });
      }
    } else {
      const ultimaId = await resolvePropertySchemaRef(ctx, "Última lectura").then((s2) => s2.id).catch(() => null);
      if (ultimaId !== null) await setProperty(ctx, id, ultimaId, ref);
      const primeraId = await resolvePropertySchemaRef(ctx, "Primera lectura").then((s2) => s2.id).catch(() => null);
      if (primeraId !== null && !held.has(primeraId)) await setProperty(ctx, id, primeraId, ref);
      await clearAbandon();
    }
  }
  await warnIfPushPending(ctx, local);
  emit(ctx, `${targetLabel} → ${deriveDisplayName(object) ?? id}\n`, { nodeId: id, state: targetLabel });
}

async function fetchSourceMetadata(
  ctx: CommandContext,
  id: string,
  options: { dryRun?: boolean },
): Promise<void> {
  const object = await getFullObject(ctx, id);
  const className = sourceClassOf(object.classIds);
  if (className === undefined) {
    throw new CliError(EXIT.domain, `node ${id} carries no source class — fetch-metadata is for library sources`);
  }
  const properties = fullPropertiesOf(object);
  const heldSchemaIds = new Set(properties.map((p) => p.schemaId));
  const textValue = (schemaId: string): string | undefined => {
    const value = properties.find((p) => p.schemaId === schemaId)?.value;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const doi = textValue(SYSTEM_PROPERTY_UUIDS.doi);
  const pmid = textValue(SYSTEM_PROPERTY_UUIDS.pmid);
  if (doi === undefined && pmid === undefined) {
    throw new CliError(EXIT.domain, "the source carries no DOI or PMID to resolve — set one, then re-run");
  }
  const query = doi !== undefined ? `doi=${encodeURIComponent(doi)}` : `pmid=${encodeURIComponent(pmid!)}`;
  const record = await ctx.client.getJson<ResolverRecord>(`/api/resolve?${query}`);

  // The unified reconcile planner (the web detail pane's fetch-metadata
  // rides the SAME plan): the record's fields (already the resolved class's
  // own bindings server-side) gate through the NODE's class binding roster
  // plus the Notees-wins held set; creators fill only when unheld,
  // value-distinct normalized; the date rides the held gate alone.
  const plan = planSourceFill(record, {
    held: heldSchemaIds,
    roster: sourceClassProperties(className),
  });
  const filled: SourceFieldFill[] = plan.fills.map(({ name, value }) => ({ name, value }));
  const fillDate = plan.dateYear !== null;
  const authorLiterals = plan.authors ?? [];
  const fillAuthors = plan.authors !== null;
  const editorLiterals = plan.editors ?? [];
  const fillEditors = plan.editors !== null;
  const plannedNames = [
    ...filled.map((fill) => fill.name),
    ...(fillDate ? ["publicationDate"] : []),
    ...(fillAuthors ? ["authors"] : []),
    ...(fillEditors ? ["editors"] : []),
  ];

  const dryRun = options.dryRun === true;
  if (!dryRun) {
    for (const fill of filled) {
      await setProperty(ctx, id, SYSTEM_PROPERTY_UUIDS[fill.name], fill.value);
    }
    if (fillDate) {
      const yearId = dateNodeId(`${record.year}-01-01`, "year");
      await ensureYearNode(ctx, yearId, String(record.year));
      await setProperty(ctx, id, SYSTEM_PROPERTY_UUIDS.publicationDate, { nodeId: yearId });
    }
    for (const [index, literal] of authorLiterals.entries()) {
      await setProperty(ctx, id, SYSTEM_PROPERTY_UUIDS.authors, literal, index);
    }
    for (const [index, literal] of editorLiterals.entries()) {
      await setProperty(ctx, id, SYSTEM_PROPERTY_UUIDS.editors, literal, index);
    }
  }

  const identifier = doi ?? pmid ?? "";
  const human =
    `resolved ${identifier} → "${record.title}" (${record.classKey})\n` +
    (plannedNames.length > 0
      ? `${dryRun ? "planned" : "filled"} ${plannedNames.length} (${plannedNames.join(", ")})\n`
      : "nothing to fill — every resolved field is already held\n");
  emit(ctx, human, {
    nodeId: id,
    identifier,
    resolved: { classKey: record.classKey, title: record.title, year: record.year ?? null },
    filled: plannedNames,
    dryRun,
  });
}

/**
 * `notees source create --doi <doi>` — create a library source from a DOI.
 * The metadata resolves through the server's resolver (the SAME
 * `GET /api/resolve` route the web add-source dialog and `source
 * fetch-metadata` ride — one egress contract, the 24 h cache, the sources
 * settings pref gate), the citekey generates with the domain generator
 * (workspace pattern, default "[auth:lower][year][title:lower:3]", the
 * collision suffix against every live citekey), and the node + properties
 * write through the ordinary op-log seam. IDEMPOTENT: a DOI already on a
 * source reports that node (`action: "existing"`) instead of duplicating —
 * `--update-existing` fills only the properties the node does not already
 * hold (Notees-wins, the fetch-metadata contract), `--create-anyway` writes
 * a new node regardless, and an interactive TTY asks y/N (N = skip, the
 * idempotent default; `--yes` answers y). `--dry-run` prints the plan —
 * resolved record, create-vs-existing decision, citekey, fills — and
 * writes nothing.
 *
 * Batch: `--doi-list <file>` (one DOI per line, blank lines and `#`
 * comments skipped) or `--batch` (a JSON array of `{ doi, parent? }` on
 * stdin), with `--jobs <n>` (default 8) and `--stop-on-error` — the
 * `object create --batch` contract: entries under ONE parent run
 * sequential (child position follows apply order), every other entry
 * concurrent, results in INPUT order, failures collected (exit 1). A DOI
 * repeated inside one batch serializes on the first entry's outcome, so a
 * batch can never duplicate itself.
 *
 * Exit codes: the resolver's 404 not_found is domain (1); a provider
 * failure (502 resolver_unavailable) is network (5); 403 resolver_disabled
 * maps through the usual auth slot.
 */

/** One batch/single entry's outcome (the machine surface row). */
interface SourceCreateResult {
  doi: string;
  action: "created" | "existing" | "updated";
  nodeId: string;
  citekey: string | null;
  title: string;
  /** The property pool names written (or planned, under --dry-run). */
  filled: string[];
  dryRun: boolean;
}

/** Normalize one --doi/--doi-list/--batch value: the shared classify grammar
 *  (bare DOI or doi.org URL, trailing punctuation trimmed), lowercased —
 *  DOIs are case-insensitive and the resolver/store contract is lowercase. */
function normalizeDoiArg(raw: string): string {
  const classified = classifySourceInput(raw);
  if (classified === null || classified.kind !== "doi") {
    failUsage(`not a DOI: ${JSON.stringify(raw)} — pass a bare DOI (10.…/…) or a doi.org URL`);
  }
  return classified.value.toLowerCase();
}

/** The workspace's citekey pattern (the sources feature-row settings; absent
 *  row/key = the domain default inside generateCitekey). */
async function citekeyPatternOf(ctx: CommandContext): Promise<string | undefined> {
  // Local-first (the server's projection skips sealed envelopes).
  const body = (await ctx.local()).listFeatures() as {
    features: Array<{ feature: string; settings: Record<string, unknown> | null }>;
  };
  const settings = body.features.find((row) => row.feature === "sources")?.settings;
  const pattern = settings?.citekeyPattern;
  return typeof pattern === "string" && pattern.trim() !== "" ? pattern : undefined;
}

/** Every live citekey value — the generator's collision set. The store's
 *  classMembers walk is extends-aware (a journal_article member IS a source
 *  family member); the listObjects class filter is direct-only. */
async function existingCitekeys(ctx: CommandContext): Promise<string[]> {
  const local = await ctx.local();
  const keys: string[] = [];
  for (const row of local.store.classMembers(SYSTEM_CLASS_UUIDS.source)) {
    const full = await getFullObject(ctx, row.id);
    for (const property of fullPropertiesOf(full)) {
      if (property.schemaId === SYSTEM_PROPERTY_UUIDS.citekey && typeof property.value === "string" && property.value.trim() !== "") {
        keys.push(property.value);
      }
    }
  }
  return keys;
}

/** Resolve one DOI through the server's resolver. A provider failure is a
 *  NETWORK error (exit 5), not domain — the DOI may be perfectly valid. */
async function resolveDoiRecord(ctx: CommandContext, doi: string): Promise<ResolverRecord> {
  try {
    return await ctx.client.getJson<ResolverRecord>(`/api/resolve?doi=${encodeURIComponent(doi)}`);
  } catch (error) {
    if (
      error instanceof CliError &&
      typeof error.details === "object" &&
      error.details !== null &&
      (error.details as { code?: unknown }).code === "resolver_unavailable"
    ) {
      throw new CliError(EXIT.network, error.message, error.details);
    }
    throw error;
  }
}

/**
 * Plan + apply one resolved record's fills against ONE node through the
 * unified reconcile planner (the fetch-metadata contract: Notees-wins held
 * gate, the node's class binding roster, creators fill only when unheld,
 * the year rides the date chain). Shared by the create path (fresh node,
 * empty held set) and --update-existing. Returns the filled pool names.
 */
async function applyResolverRecord(
  ctx: CommandContext,
  target: { nodeId: string; className: SystemClassName; held: ReadonlySet<string> },
  record: ResolverRecord,
  dryRun: boolean,
  push = true,
): Promise<string[]> {
  const plan = planSourceFill(record, {
    held: target.held,
    roster: sourceClassProperties(target.className),
  });
  const names = [
    ...plan.fills.map((fill) => fill.name),
    ...(plan.dateYear !== null ? (["publicationDate"] as const) : []),
    ...(plan.authors !== null ? (["authors"] as const) : []),
    ...(plan.editors !== null ? (["editors"] as const) : []),
  ];
  if (dryRun) return names;
  // Batch rides push:false (one push at the end, the object-create-batch
  // contract); single mode pushes per write like fetch-metadata.
  const writeProperty = async (schemaId: string, value: unknown, idx?: number): Promise<void> => {
    if (push) {
      await setProperty(ctx, target.nodeId, schemaId, value, idx ?? 0);
      return;
    }
    const local = await ctx.local();
    await local.setProperty(target.nodeId, { propertySchemaId: schemaId, value, idx: idx ?? 0 }, { push: false });
  };
  for (const fill of plan.fills) {
    await writeProperty(SYSTEM_PROPERTY_UUIDS[fill.name], fill.value);
  }
  if (plan.dateYear !== null) {
    const yearId = dateNodeId(`${plan.dateYear}-01-01`, "year");
    if (!push) {
      const local = await ctx.local();
      if (local.store.getNode(yearId) === undefined) {
        try {
          await local.createObject(
            { id: yearId, isEmbedded: false, classIds: [SYSTEM_CLASS_UUIDS.year], name: String(plan.dateYear) },
            { push: false },
          );
        } catch {
          // Another writer created it — the chain node exists either way.
        }
      }
    } else {
      await ensureYearNode(ctx, yearId, String(plan.dateYear));
    }
    await writeProperty(SYSTEM_PROPERTY_UUIDS.publicationDate, { nodeId: yearId });
  }
  for (const [index, literal] of (plan.authors ?? []).entries()) {
    await writeProperty(SYSTEM_PROPERTY_UUIDS.authors, literal, index);
  }
  for (const [index, literal] of (plan.editors ?? []).entries()) {
    await writeProperty(SYSTEM_PROPERTY_UUIDS.editors, literal, index);
  }
  return names;
}

/** The system class id for the record's classKey (unknown keys fall back to
 *  book — the resolver's own fallback class). */
function classIdOfRecord(record: ResolverRecord): { id: string; name: SystemClassName } {
  const name = (
    record.classKey in SYSTEM_CLASS_UUIDS ? record.classKey : "book"
  ) as SystemClassName;
  return { id: SYSTEM_CLASS_UUIDS[name], name };
}

async function sourceCreate(ctx: CommandContext, options: {
  doi?: string;
  doiList?: string;
  batch?: boolean;
  parent?: string;
  dryRun?: boolean;
  yes?: boolean;
  updateExisting?: boolean;
  createAnyway?: boolean;
  jobs?: string;
  stopOnError?: boolean;
}): Promise<void> {
  const modes = [options.doi !== undefined, options.doiList !== undefined, options.batch === true].filter(Boolean).length;
  if (modes !== 1) {
    failUsage("pass exactly one of --doi <doi>, --doi-list <file>, or --batch (a JSON array on stdin)");
  }
  if (options.updateExisting === true && options.createAnyway === true) {
    failUsage("--update-existing and --create-anyway are mutually exclusive");
  }
  const jobs = Number.parseInt(options.jobs ?? "8", 10);
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 32) failUsage("--jobs must be an integer between 1 and 32");

  // The batch entries (single mode rides the same path with one entry).
  const entries: Array<{ doi: string; parent?: string | undefined; index: number }> = [];
  if (options.doi !== undefined) {
    entries.push({ doi: normalizeDoiArg(options.doi), parent: options.parent, index: 0 });
  } else if (options.doiList !== undefined) {
    let raw: string;
    try {
      raw = readFileSync(options.doiList, "utf8");
    } catch (error) {
      throw new CliError(EXIT.usage, `cannot read ${options.doiList}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      entries.push({ doi: normalizeDoiArg(trimmed), parent: options.parent, index: entries.length });
    }
    if (entries.length === 0) failUsage(`--doi-list ${options.doiList} carries no DOIs`);
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readStdin(ctx.io));
    } catch {
      throw new CliError(EXIT.usage, "--batch expects a JSON array of { doi, parent? } on stdin");
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      failUsage("--batch expects a non-empty JSON array of { doi, parent? }");
    }
    parsed.forEach((entry, index) => {
      if (!isRecord(entry) || typeof entry.doi !== "string") {
        failUsage(`--batch entry ${index} is not { doi, parent? }`);
      }
      entries.push({
        doi: normalizeDoiArg(entry.doi),
        parent: typeof entry.parent === "string" ? entry.parent : options.parent,
        index,
      });
    });
  }

  const dryRun = options.dryRun === true;
  const batch = entries.length > 1;
  const local = await ctx.local();
  const pattern = await citekeyPatternOf(ctx);
  // The collision set reads lazily on the first CREATE (update/adopt paths
  // never need it); the PROMISE memoizes so concurrent creates share ONE set
  // and same-batch collisions suffix deterministically (never two independent
  // base-key computations).
  let takenPromise: Promise<Set<string>> | null = null;
  const collisionSet = (): Promise<Set<string>> => {
    takenPromise ??= existingCitekeys(ctx).then(
      (keys) => new Set(keys.map((key) => key.toLowerCase())),
    );
    return takenPromise;
  };

  /** One entry's end-to-end upsert. Never throws: failures ride the result. */
  const runOne = async (entry: { doi: string; parent?: string | undefined }): Promise<SourceCreateResult> => {
    const record = await resolveDoiRecord(ctx, entry.doi);
    const { id: classId, name: className } = classIdOfRecord(record);

    const heldOf = (object: unknown): Set<string> =>
      new Set(fullPropertiesOf(object).map((property) => property.schemaId));

    // The idempotency gate: this DOI already lives on a source.
    const existing = await findSourceByIdentifier(ctx, "doi", entry.doi);
    if (existing !== undefined && options.createAnyway !== true) {
      const existingClassName = sourceClassOf(existing.classIds);
      let update = options.updateExisting === true;
      if (
        !update &&
        options.yes !== true &&
        canPrompt(ctx.io, ctx.opts) &&
        (await confirm(
          ctx.io,
          `${entry.doi} is already on "${deriveDisplayName(existing) ?? existing.id}" — fill the properties it does not already hold? [y/N] `,
        ))
      ) {
        update = true;
      }
      if (!update) {
        return {
          doi: entry.doi,
          action: "existing",
          nodeId: existing.id,
          citekey: null,
          title: deriveDisplayName(existing) ?? "",
          filled: [],
          dryRun,
        };
      }
      const filled = await applyResolverRecord(
        ctx,
        {
          nodeId: existing.id,
          className: existingClassName ?? "source",
          held: heldOf(existing),
        },
        record,
        dryRun,
        !batch,
      );
      return {
        doi: entry.doi,
        action: "updated",
        nodeId: existing.id,
        citekey: null,
        title: deriveDisplayName(existing) ?? "",
        filled,
        dryRun,
      };
    }

    // The create path: citekey first (the collision set updates in place so
    // same-batch collisions suffix), then the record's fills on the fresh node.
    const existingKeys = await collisionSet();
    const citekey = generateCitekey(pattern, {
      authors: record.authors,
      year: record.year ?? null,
      title: record.title,
    }, [...existingKeys]);
    if (citekey !== "") existingKeys.add(citekey.toLowerCase());
    let nodeId = "(dry-run)";
    if (!dryRun) {
      const created = await local.createObject(
        {
          isEmbedded: false,
          name: record.title,
          classIds: [classId],
          ...(entry.parent !== undefined ? { parentId: entry.parent } : {}),
        },
        { push: false },
      );
      nodeId = created.id;
      if (citekey !== "") {
        if (batch) {
          await local.setProperty(nodeId, { propertySchemaId: SYSTEM_PROPERTY_UUIDS.citekey, value: citekey }, { push: false });
        } else {
          await setProperty(ctx, nodeId, SYSTEM_PROPERTY_UUIDS.citekey, citekey);
        }
      }
    }
    const filled = await applyResolverRecord(
      ctx,
      { nodeId, className, held: new Set<string>() },
      record,
      dryRun,
      !batch,
    );
    return { doi: entry.doi, action: "created", nodeId, citekey: citekey || null, title: record.title, filled, dryRun };
  };

  // Group by parent (the object-create-batch contract: one parent's entries
  // stay sequential — child position follows apply order), everything else
  // concurrent. A repeated DOI serializes on its first occurrence via the
  // in-flight map, so the batch cannot duplicate itself.
  const groups = new Map<string, typeof entries>();
  for (const entry of entries) {
    const key = entry.parent !== undefined ? `parent:${entry.parent}` : `root:${entry.index}`;
    const list = groups.get(key) ?? [];
    list.push(entry);
    groups.set(key, list);
  }
  const results: SourceCreateResult[] = [];
  const failures: Array<{ index: number; doi: string; error: string }> = [];
  const inFlight = new Map<string, Promise<SourceCreateResult>>();
  let stopped = false;
  let done = 0;

  const runEntry = async (entry: (typeof entries)[number]): Promise<SourceCreateResult> => {
    const previous = inFlight.get(entry.doi);
    const run = async (): Promise<SourceCreateResult> => {
      if (previous !== undefined) {
        // The same DOI rode earlier in this batch. A failed first attempt
        // rejects here — the retry runs fresh below. An adopted created
        // result reports as "existing" for THIS input (the node is the first
        // entry's); an update flag re-runs to fill through the idempotency
        // gate.
        const prior = await previous.catch(() => null);
        if (prior !== null) {
          if (options.updateExisting !== true && prior.action !== "created") return prior;
          if (options.updateExisting !== true) return { ...prior, action: "existing", filled: [] };
        }
      }
      return runOne(entry);
    };
    const promise = run();
    inFlight.set(entry.doi, promise);
    return promise;
  };

  const queue = [...groups.values()];
  await Promise.all(
    Array.from({ length: Math.min(jobs, queue.length) }, async () => {
      for (let group = queue.shift(); group !== undefined; group = queue.shift()) {
        for (const entry of group) {
          if (stopped) {
            failures.push({ index: entry.index, doi: entry.doi, error: "skipped (--stop-on-error)" });
            continue;
          }
          try {
            const result = await runEntry(entry);
            results[entry.index] = result;
          } catch (error) {
            // Single-entry mode lets the original error ride (its exit code
            // is the contract — a 404 DOI is domain, a provider failure is
            // network); batch mode collects failures like object create.
            if (!batch) throw error;
            failures.push({ index: entry.index, doi: entry.doi, error: error instanceof Error ? error.message : String(error) });
            if (options.stopOnError === true) stopped = true;
          }
          done += 1;
          if (entries.length > 1 && done % 100 === 0) {
            ctx.io.stderr.write(`notees: source create ${done}/${entries.length}\n`);
          }
        }
      }
    }),
  );

  if (!dryRun) {
    await local.push();
    await warnIfPushPending(ctx, local);
  }

  const ordered = entries.map((_, index) => results[index]).filter((result): result is SourceCreateResult => result !== undefined);
  const machine = {
    dryRun,
    results: ordered.map(({ ...row }) => row),
    failures: [...failures].sort((a, b) => a.index - b.index),
  };
  if (entries.length === 1) {
    const only = machine.results[0];
    if (only !== undefined) {
      const human =
        `${dryRun ? "dry-run: " : ""}${only.action} ${only.doi} → "${only.title}"` +
        (only.action === "existing"
          ? ` — already on ${only.nodeId}\n`
          : ` — ${only.nodeId}` +
            (only.citekey !== null ? ` (citekey ${only.citekey})` : "") +
            (only.filled.length > 0 ? `\n${dryRun ? "planned" : "filled"}: ${only.filled.join(", ")}\n` : "\n"));
      emit(ctx, human, only);
    }
  } else {
    const table = formatTable([
      ["DOI", "CITEKEY", "NODE", "ACTION"],
      ...ordered.map((row) => [row.doi, row.citekey ?? "", row.nodeId, row.action + (row.dryRun ? " (dry-run)" : "")]),
    ]);
    emit(ctx, `${table}\n`, machine);
  }
  if (machine.failures.length > 0) {
    const detail = machine.failures
      .slice(0, 5)
      .map((failure) => `#${failure.index} ${failure.doi}: ${failure.error}`)
      .join("; ");
    throw new CliError(
      EXIT.domain,
      `source create: ${machine.failures.length}/${entries.length} failed (${detail}${machine.failures.length > 5 ? "; …" : ""})`,
      machine,
    );
  }
}

/**
 * `notees update [--check] [--to <tag>] [--force] [--rollback]` — self-update
 * for the install.sh layout, the single supported install path since the
 * pacman/PKGBUILD channel retired (the `kimi upgrade` shape: the tool
 * updates the files it owns). Resolves the stable release — the signed
 * release index on the repo's `releases` branch first (the same
 * manifest-first resolution install.sh runs), the releases API as the
 * fallback for an unreachable/invalid manifest — and, when the resolved
 * version already matches the running one, does nothing unless
 * `--force`/`-f` asks for a reinstall (repairing a tampered or damaged
 * local bundle). Downloads the bundle + its sha256, verifies the checksum
 * and the minisign release signature against the embedded release key (a
 * release the key cannot confirm is refused, not installed — checksum =
 * corruption, signature = authenticity), smoke-runs the staged bundle
 * (`--version` must answer with the tag's version), then swaps it into
 * place with a same-directory atomic rename, keeping the previous bundle
 * at `<target>.bak`. The staged download lands in the target's own
 * directory, so the rename never crosses filesystems (EXDEV). Guards
 * refuse, never corrupt: a pacman-owned path (`pacman -Qo` answers) or a
 * non-writable directory stops with an honest message. `--check` reports
 * current → latest and writes nothing. `--to cli-vX.Y.Z` pins an exact
 * release. `--rollback` smoke-restores the `.bak` backup and rotates the
 * swap, so rolling forward again is the same command. The network surface
 * is GitHub only (no credential, no workspace). Exit codes:
 * transport → 5, no-release / checksum / signature / smoke-mismatch /
 * guard refusal → 1, a malformed `--to` → 2.
 */

/** The release-asset download base (install.sh's NOTEES_RELEASE_BASE). */
const UPDATE_REPO = "miquelrosell99/notees";
const RELEASES_API = `https://api.github.com/repos/${UPDATE_REPO}/releases?per_page=100`;
const CLI_TAG_PATTERN = /^cli-v\d+\.\d+\.\d+$/;

const updateBase = (): string =>
  (process.env.NOTEES_RELEASE_BASE ?? `https://github.com/${UPDATE_REPO}/releases/download`).replace(/\/+$/, "");

/** The running bundle's path — NOTEES_UPDATE_TARGET is the test seam (an
 *  installed copy always updates itself; tests aim the command at a temp
 *  file instead of the vitest runner). */
const ownBundlePath = (): string => process.env.NOTEES_UPDATE_TARGET ?? process.argv[1] ?? "";

async function fetchReleaseList(ctx: CommandContext): Promise<Array<{ tag_name?: unknown }>> {
  let response: Response;
  try {
    response = await fetch(RELEASES_API, { headers: { accept: "application/vnd.github+json" } });
  } catch (error) {
    throw new CliError(EXIT.network, `could not reach GitHub (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!response.ok) {
    throw new CliError(EXIT.network, `GitHub answered ${response.status} listing releases`);
  }
  const body = (await response.json()) as Array<{ tag_name?: unknown }>;
  if (!Array.isArray(body)) {
    throw new CliError(EXIT.domain, "GitHub answered an unexpected releases shape");
  }
  return body;
}

/** Parse `cli-vX.Y.Z` into numeric parts (null for any other tag). */
function cliVersionParts(tag: string): [number, number, number] | null {
  const match = /^cli-v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** The newest `cli-v*` release tag by VERSION (install.sh's resolution, shared
 *  shape). GitHub's release-list order is NOT guaranteed — observed shuffled
 *  after platform incidents, with an older cli-v* sorted before a newer one —
 *  so never take the first matching entry; pick the maximum version. */
function resolveLatestTag(releases: ReadonlyArray<{ tag_name?: unknown }>): string | null {
  let best: string | null = null;
  let bestParts: [number, number, number] | null = null;
  for (const release of releases) {
    const tag = release.tag_name;
    if (typeof tag !== "string") continue;
    const parts = cliVersionParts(tag);
    if (parts === null) continue;
    if (
      bestParts === null ||
      parts[0] > bestParts[0] ||
      (parts[0] === bestParts[0] && parts[1] > bestParts[1]) ||
      (parts[0] === bestParts[0] && parts[1] === bestParts[1] && parts[2] > bestParts[2])
    ) {
      best = tag;
      bestParts = parts;
    }
  }
  return best;
}

async function fetchBytes(url: string, what: string): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    throw new CliError(EXIT.network, `could not download ${what} (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!response.ok) {
    throw new CliError(EXIT.network, `downloading ${what} answered ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/** Fetch a release's .minisign asset; null when the release predates signing. */
async function fetchSignatureIfPresent(ctx: CommandContext, tag: string): Promise<string | null> {
  try {
    const response = await fetch(`${updateBase()}/${tag}/cli.mjs.minisign`);
    if (!response.ok) return null;
    return await response.text();
  } catch (error) {
    if (ctx.opts.json !== true) {
      ctx.io.stderr.write(`warning: could not fetch the release signature for ${tag} (${error instanceof Error ? error.message : String(error)}) — proceeding on checksum only\n`);
    }
    return null;
  }
}

async function cliUpdate(ctx: CommandContext, options: { check?: boolean; to?: string; force?: boolean; rollback?: boolean }): Promise<void> {
  let target: string;
  try {
    target = realpathSync(ownBundlePath());
  } catch (error) {
    throw new CliError(EXIT.domain, `cannot resolve this install's path (${error instanceof Error ? error.message : String(error)}) — rerun install.sh`);
  }

  // --rollback: restore the last-good bundle the previous update kept at
  // <target>.bak (written since cli-v4.7.12), so a bad release is one command
  // to undo. The swap rotates: the version you roll back FROM becomes the new
  // .bak, so rolling forward again is the same command.
  if (options.rollback === true) {
    const backup = `${target}.bak`;
    if (!existsSync(backup)) {
      throw new CliError(EXIT.domain, `no rollback backup at ${backup} — backups are written by \`notees update\` since cli-v4.7.12`);
    }
    const smoke = spawnSync(process.execPath, [backup, "--version"], { timeout: 30_000, encoding: "utf8" });
    const answered = smoke.stdout?.trim() ?? "";
    if (smoke.status !== 0 || !/^\d+\.\d+\.\d+$/.test(answered)) {
      throw new CliError(EXIT.domain, `the rollback bundle failed its smoke run (--version answered ${JSON.stringify(answered)}) — refusing to swap`);
    }
    const currentContents = readFileSync(target);
    const currentMode = statSync(target).mode;
    const tmp = `${target}.rolling-back-${randomBytes(4).toString("hex")}`;
    renameSync(target, tmp);
    try {
      renameSync(backup, target);
      writeFileSync(backup, currentContents, { mode: currentMode });
      unlinkSync(tmp);
    } catch (error) {
      try {
        renameSync(tmp, target);
      } catch {
        // best-effort restore
      }
      throw error;
    }
    emit(ctx, `rolled back notees → ${answered}\n  ${target}\n`, { action: "rolled_back", to: answered, path: target });
    return;
  }
  // Guard: a package-manager-owned install updates through its manager,
  // never through a self-replace (the ownership model the CLI ecosystem
  // converges on; the pacman channel itself retired with cli-v4.6.10).
  const pacman = spawnSync("pacman", ["-Qo", target], { stdio: "ignore" });
  if (pacman.status === 0) {
    throw new CliError(EXIT.domain, "this install is pacman-managed — update it with your package manager, or migrate to install.sh + `notees update`");
  }
  try {
    accessSync(dirname(target), fsConstants.W_OK);
  } catch {
    throw new CliError(EXIT.domain, `${dirname(target)} is not writable — reinstall into a user-writable dir (install.sh uses ~/.local/bin) or update as the owning user`);
  }

  // Step progress rides stderr in human mode only — stdout (and the JSON
  // machine surface) stays clean for the final result.
  const progress = (step: string): void => {
    if (ctx.opts.json !== true) ctx.io.stderr.write(`${step}\n`);
  };

  // Resolution: the curated release index (orphan `releases` branch) is
  // authoritative when readable — its read path (raw.githubusercontent.com)
  // is decoupled from the Releases API ordering and Actions platform health.
  // Any failure falls back to the releases-API max-version resolution.
  let tag: string;
  let manifestEntry: ReleaseEntry | null = null;
  if (options.to !== undefined) {
    if (!CLI_TAG_PATTERN.test(options.to)) {
      failUsage(`--to expects an exact release tag (cli-vX.Y.Z), got ${JSON.stringify(options.to)}`);
    }
    tag = options.to;
  } else {
    progress("Resolving the latest release (release index, then the releases API)…");
    const index = await fetchReleaseIndex(fetch);
    manifestEntry = index?.components.cli.stable ?? null;
    tag = manifestEntry?.tag ?? resolveLatestTag(await fetchReleaseList(ctx)) ?? "";
    if (tag === "") {
      throw new CliError(EXIT.domain, "no cli-v* release found (release index unreachable and the releases API answered none)");
    }
  }
  const to = tag.slice("cli-v".length);

  const upToDate = to === CLI_VERSION;
  if (options.check === true) {
    emit(
      ctx,
      upToDate
        ? `notees ${CLI_VERSION} is the latest release (${tag})\n`
        : `notees ${CLI_VERSION} → ${tag} available — \`notees update\` installs it\n`,
      { action: "check", current: CLI_VERSION, latest: to, tag, upToDate },
    );
    return;
  }
  if (upToDate && options.force !== true) {
    emit(
      ctx,
      `notees ${CLI_VERSION} is already up to date (${tag})\n`,
      { action: "up_to_date", current: CLI_VERSION, latest: to, tag, upToDate: true },
    );
    return;
  }

  // Stage beside the target: the final rename must not cross filesystems.
  const staged = join(dirname(target), `.notees-update-${randomBytes(4).toString("hex")}.mjs`);
  try {
    progress(`Downloading cli.mjs (${tag})…`);
    const bundle = await fetchBytes(`${updateBase()}/${tag}/cli.mjs`, `cli.mjs for ${tag}`);
    progress(`Verifying sha256 + release signature (${(bundle.length / (1024 * 1024)).toFixed(1)} MB)…`);
    const actual = createHash("sha256").update(bundle).digest("hex");
    // The manifest carries the curated digest; the pinned/API fallback reads
    // the release's own sha256 file. Both are checked the same way.
    let expected: string;
    if (manifestEntry !== null) {
      expected = manifestEntry.sha256;
    } else {
      const checksum = await fetchBytes(`${updateBase()}/${tag}/cli.mjs.sha256`, `cli.mjs.sha256 for ${tag}`);
      expected = checksum.toString("utf8").trim().split(/\s+/)[0] ?? "";
    }
    if (expected === "" || actual !== expected) {
      throw new CliError(EXIT.domain, `checksum mismatch for ${tag} (expected ${expected || "∅"}, got ${actual}) — refusing to install`);
    }
    // Authenticity: verify the minisign-compatible release signature against
    // the pubkey embedded in this source. The manifest carries the signature
    // inline; otherwise try the release's .minisign asset (absent on legacy
    // releases → warn once and proceed on the checksum alone).
    // NOTEES_RELEASE_PUBKEY overrides the embedded release key (tests and
    // operators running a fork with their own signing key).
    const releasePubkey = process.env.NOTEES_RELEASE_PUBKEY ?? RELEASE_SIGNING_PUBKEY_B64;
    const signatureText =
      manifestEntry?.signature ?? (await fetchSignatureIfPresent(ctx, tag));
    if (signatureText !== null) {
      try {
        verifyMinisign(bundle, signatureText, releasePubkey);
      } catch (error) {
        if (error instanceof SignatureVerificationError) {
          throw new CliError(EXIT.domain, `release signature verification FAILED for ${tag}: ${error.message} — refusing to install (possible forged release)`);
        }
        throw error;
      }
      progress("Release signature verified (embedded release key).");
    } else if (ctx.opts.json !== true) {
      ctx.io.stderr.write(`warning: no release signature for ${tag} (pre-signing release) — verified by checksum only\n`);
    }
    // Keep the last-good bundle beside the target so `--rollback` can restore it.
    writeFileSync(`${target}.bak`, readFileSync(target));
    const mode = statSync(target).mode;
    writeFileSync(staged, bundle);
    chmodSync(staged, mode);
    // The staged bundle must run standalone before it replaces the live one.
    progress("Smoke-testing staged bundle…");
    const smoke = spawnSync(process.execPath, [staged, "--version"], { timeout: 30_000, encoding: "utf8" });
    const answered = smoke.stdout?.trim() ?? "";
    if (smoke.status !== 0 || answered !== to) {
      throw new CliError(
        EXIT.domain,
        `the staged bundle failed its smoke run (--version answered ${JSON.stringify(answered)}, expected ${JSON.stringify(to)}, exit ${smoke.status ?? "timeout"}) — refusing to install`,
      );
    }
    progress(`Installing to ${target}…`);
    renameSync(staged, target);
  } catch (error) {
    try {
      unlinkSync(staged);
    } catch {
      // already moved or never written — nothing to clean
    }
    throw error;
  }

  emit(
    ctx,
    `updated notees ${CLI_VERSION} → ${to} (${tag})\n  ${target}\n`,
    { action: "updated", from: CLI_VERSION, to, tag, path: target, backup: `${target}.bak`, forced: options.force === true },
  );
}

async function importBibtex(ctx: CommandContext, filePath: string, options: SourceImportOptions): Promise<void> {
  const entries = parseBibtex(readImportFile(filePath));
  await runSourceImport(ctx, "bibtex", filePath, entries.map(bibToCsl), 0, {
    ...options,
    venueFills: venueFillsOf,
  });
}

async function importCslJson(ctx: CommandContext, filePath: string, options: SourceImportOptions): Promise<void> {
  const items = parseCslJson(readImportFile(filePath), (message) => {
    throw new CliError(EXIT.usage, `cannot import ${filePath}: ${message}`);
  });
  await runSourceImport(ctx, "csl-json", filePath, items, 0, {
    ...options,
    venueFills: venueFillsOf,
  });
}

async function importZoteroRdf(ctx: CommandContext, filePath: string, options: SourceImportOptions): Promise<void> {
  let result: ZoteroRdfParseResult;
  try {
    result = parseZoteroRdf(readImportFile(filePath));
  } catch (error) {
    throw new CliError(
      EXIT.usage,
      `cannot import ${filePath}: not well-formed Zotero RDF (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  await runSourceImport(ctx, "zotero-rdf", filePath, result.items, result.skipped, {
    ...options,
    // Identifier adoption: when the citekey misses, a doi (then isbn) match
    // adopts the node before the @citekey title tier.
    adoptByIdentifier: true,
    // Notees-wins (the fleet's drift-reconcile ruling): the import fills only
    // the properties a matched (or freshly created) source does not already
    // hold — owner-fixed values are never clobbered, and a re-run is a no-op.
    fillOnlyEmpty: true,
    extraFills: zoteroExtraFills,
    parserExtras: {
      keylessSkipped: result.keylessSkipped,
      tagsSkipped: result.tagsSkipped,
      attachmentsSkipped: result.attachmentsSkipped,
      publisherNameMissing: result.publisherNameMissing,
    },
  });
}

/**
 * `notees import logseq-db <file.sqlite>` — the Logseq DB drift reconcile
 * (decode → plan → report; dry-run by default, `--write`/`--yes` applies).
 * The planner/executor lives in import-logseq-db.ts; this is the thin ctx
 * adapter, mirroring how the other import handlers delegate.
 */
async function importLogseqDb(
  ctx: CommandContext,
  filePath: string,
  options: {
    strategy?: string;
    restoreDiffs?: boolean;
    write?: boolean;
    yes?: boolean;
    dryRun?: boolean;
  },
): Promise<void> {
  if (options.dryRun === true && (options.write === true || options.yes === true)) {
    failUsage("--dry-run and --write/--yes are mutually exclusive (dry-run is the default)");
  }
  const strategy = options.strategy ?? "notees-wins";
  if (strategy !== "notees-wins" && strategy !== "newer-wins") {
    failUsage(`--strategy must be notees-wins or newer-wins (got ${JSON.stringify(strategy)})`);
  }
  await runLogseqDbImport({
    client: ctx.client,
    local: await ctx.local(),
    io: ctx.io,
    json: ctx.opts.json === true,
    file: filePath,
    write: options.write === true || options.yes === true,
    strategy,
    restoreDiffs: options.restoreDiffs === true,
  });
}

/**
 * The shared source-import pipeline: schema ensure → source upsert/adopt →
 * field writes. All three formats feed it as CslItem[]. Creators ride the
 * CSL text properties only — imports NEVER create
 * person/org nodes and NEVER write linkedAuthors.
 *
 * Lookup order per entry: (a) citekey-property match (authoritative);
 * (b) exact node-title match on `citekey` / `@citekey` — adoption renames the
 * node to the spec title, sets the Citekey property, repairs eligibility with
 * the spec's source class when the node's class closure misses the citekey
 * schema's scope, then takes the normal update path. `--dry-run` runs the
 * whole match/plan phase and writes nothing (schemas included); `--no-create`
 * skips would-create entries (match-only mode).
 */
async function runSourceImport(
  ctx: CommandContext,
  format: "bibtex" | "csl-json" | "zotero-rdf",
  filePath: string,
  items: CslItem[],
  parserSkipped: number,
  options: SourceImportOptions,
): Promise<void> {
  if (items.length === 0) {
    throw new CliError(EXIT.domain, `no importable entries found in ${filePath}`);
  }
  const dryRun = options.dryRun === true;
  const specs = items.map(cslToNodeSpecs);

  // Schema ensure — part of the plan under --dry-run (write nothing). The
  // extra-fill schemas (zotero-rdf) and the venue-fill schemas
  // (bibtex/csl-json) join the shared CSL schema set.
  const schemaNames = new Set<SystemPropertyName>(usedSchemaNames(items));
  if (options.extraFills !== undefined) {
    for (const item of items) {
      for (const fill of options.extraFills(item)) schemaNames.add(fill.name);
    }
  }
  if (options.venueFills !== undefined) {
    for (const item of items) {
      for (const fill of options.venueFills(item)) schemaNames.add(fill.name);
    }
  }
  const schemaPlan: Array<{ name: SystemPropertyName; status: "present" | "ensured" | "would-ensure" }> = [];
  for (const name of schemaNames) {
    if (!dryRun) {
      await ensurePropertySchema(ctx, name);
      schemaPlan.push({ name, status: "ensured" });
      continue;
    }
    try {
      (await ctx.local()).getPropertySchema(SYSTEM_PROPERTY_UUIDS[name]);
      schemaPlan.push({ name, status: "present" });
    } catch {
      schemaPlan.push({ name, status: "would-ensure" });
    }
  }

  // Adoption eligibility: the citekey schema's scope decides which class
  // closures may carry it (resolveEligibleClasses is the Slice-B helper,
  // lifted to module scope for exactly this reuse).
  // Local-first (the server projection is content-empty for a sealed log).
  const citekeySchema = (await ctx.local()).getPropertySchema(SYSTEM_PROPERTY_UUIDS.citekey) as unknown as {
    propertySchema: ApiPropertySchema;
  };
  const eligible = await resolveEligibleClasses(ctx, citekeySchema.propertySchema);
  const eligibleIds = eligible === null ? null : new Set(eligible.map((entry) => entry.id));

  const counts: SourceImportCounts = {
    created: 0,
    updated: 0,
    adopted: 0,
    skipped: parserSkipped,
    ambiguous: 0,
    persons: 0,
    personsCreated: 0,
    ...(options.parserExtras !== undefined
      ? {
          tagsSkipped: options.parserExtras.tagsSkipped,
          attachmentsSkipped: options.parserExtras.attachmentsSkipped,
          publisherNameMissing: options.parserExtras.publisherNameMissing,
        }
      : {}),
  };
  const importedIds: string[] = [];
  const skippedEntries: Array<{ citekey: string | null; title: string }> = [];
  const plans: ImportEntryPlan[] = [];
  const fillOnlyEmpty = options.fillOnlyEmpty === true;
  const entryFills: Array<{ citekey: string; nodeId: string; action: string; fills: SourceFieldFill[] }> = [];

  for (const [specIndex, spec] of specs.entries()) {
    // (a) citekey-property match stays authoritative; (b) a doi, then an
    // isbn identifier adopts (the main repo's match order — the Zotero
    // citationKey rides into the citekey fill); (c) title match adopts.
    const existing = await findSourceByCitekey(ctx, spec.citekey);
    let matched = existing;
    let action: "create" | "update" | "adopt";
    if (existing !== undefined) {
      action = "update";
    } else {
      // (b) Identifier adoption tiers (zotero-rdf only — a bibtex citekey
      // identifies an ENTRY, two entries may legitimately share a doi): a
      // doi, then an isbn hit adopts (the main repo's match order — the
      // Zotero citationKey rides into the citekey fill).
      const identifierMatch = options.adoptByIdentifier === true
        ? (spec.doi !== undefined ? await findSourceByIdentifier(ctx, "doi", spec.doi) : undefined) ??
          (spec.isbn !== undefined ? await findSourceByIdentifier(ctx, "isbn", spec.isbn) : undefined)
        : undefined;
      if (identifierMatch !== undefined) {
        matched = identifierMatch;
        action = "adopt";
      } else {
        const titleMatches = await findSourcesByTitle(ctx, spec.citekey);
        if (titleMatches.length > 0) {
          matched = titleMatches[0];
          action = "adopt";
          counts.ambiguous += titleMatches.length - 1;
        } else {
          action = "create";
        }
      }
    }

    if (action === "create" && options.create === false) {
      counts.skipped += 1;
      skippedEntries.push({ citekey: spec.citekey, title: spec.title });
      plans.push({ citekey: spec.citekey, action: "skip", title: spec.title, persons: [] });
      continue;
    }

    // Creators ride the CSL text properties only — `authors`/`editors` text
    // rows in upsertSource/plannedFills. Imports
    // NEVER create person/org nodes and NEVER write linkedAuthors (that
    // track is for manual, user-selected picks); the persons counters stay
    // at 0 for --json additive stability.
    const needsClassAssign =
      action === "adopt" &&
      eligibleIds !== null &&
      matched !== undefined &&
      !matched.classIds.some((classId) => eligibleIds.has(classId));

    // Per-field fills (zotero-rdf): Notees-wins — only the fields the matched
    // node does not already hold a value for. Freshly created nodes hold
    // nothing, so creation fills everything. The same list drives the dry-run
    // plan, the report, and the writes in upsertSource. The venue fills
    // (bibtex/csl-json) ride the same report/plan but write through the
    // format's entry-authoritative branch.
    const heldSchemaIds = new Set(
      (matched === undefined ? [] : fullPropertiesOf(matched)).map((p) => p.schemaId),
    );
    const fills =
      options.extraFills === undefined
        ? (options.venueFills?.(items[specIndex]!) ?? [])
        : plannedFills(spec, items[specIndex]!, heldSchemaIds, fillOnlyEmpty);

    if (dryRun) {
      plans.push({
        citekey: spec.citekey,
        action,
        ...(matched !== undefined ? { nodeId: matched.id } : {}),
        title: spec.title,
        persons: [],
        ...(needsClassAssign ? { classAssign: spec.className } : {}),
        ...(options.extraFills !== undefined || options.venueFills !== undefined ? { fills } : {}),
      });
      if (action === "create") counts.created += 1;
      else if (action === "adopt") counts.adopted += 1;
      else counts.updated += 1;
      continue;
    }

    const id = await upsertSource(ctx, spec, counts, action, matched, needsClassAssign, fillOnlyEmpty, fills);
    importedIds.push(id);
    if (options.extraFills !== undefined || options.venueFills !== undefined) {
      entryFills.push({ citekey: spec.citekey, nodeId: id, action, fills });
    }
  }

  if (dryRun) {
    const summary =
      `${counts.created} create, ${counts.updated} update, ${counts.adopted} adopt, ` +
      `${counts.skipped} skip (${counts.ambiguous} ambiguous title collisions)`;
    const withFills = options.extraFills !== undefined || options.venueFills !== undefined;
    const rows = plans.map((plan) => [
      plan.citekey ?? "(unkeyed)",
      plan.action,
      plan.nodeId ?? "",
      plan.title,
      ...(plans.some((p) => p.classAssign !== undefined) ? [plan.classAssign ?? ""] : []),
      ...(withFills ? [(plan.fills ?? []).map((f) => f.name).join(", ")] : []),
    ]);
    const headers = ["CITEKEY", "ACTION", "NODE", "TITLE"];
    if (plans.some((p) => p.classAssign !== undefined)) headers.push("CLASS ASSIGN");
    if (withFills) headers.push("FILLS (PLANNED)");
    const wouldEnsure = schemaPlan.filter((s) => s.status === "would-ensure").map((s) => s.name);
    const keylessLines =
      options.parserExtras !== undefined && options.parserExtras.keylessSkipped.length > 0
        ? options.parserExtras.keylessSkipped
            .map((k) => `keyless skipped: ${k.id || "(no rdf:about)"} — ${k.title || "(no title)"}`)
            .join("\n") + "\n"
        : "";
    emit(
      ctx,
      `dry run (${format}, ${filePath}) — no writes\n` +
        `${formatTable([headers, ...rows])}\n` +
        `schemas: ${schemaPlan.map((s) => s.name).join(", ")}` +
        (wouldEnsure.length > 0 ? ` (${wouldEnsure.join(", ")} would be ensured)` : " (all present)") +
        (keylessLines.length > 0 ? `\n${keylessLines}` : "") +
        `\nplanned: ${plans.length} entries — ${summary}\n`,
      {
        dryRun: true,
        format,
        filePath,
        schemas: schemaPlan,
        entries: plans,
        counts,
        ...(options.parserExtras !== undefined ? { keylessSkipped: options.parserExtras.keylessSkipped } : {}),
      },
    );
    return;
  }

  const machine: Record<string, unknown> = { ...counts, entries: importedIds };
  if (skippedEntries.length > 0) machine.skippedEntries = skippedEntries;
  if (options.extraFills !== undefined || options.venueFills !== undefined) machine.entryFills = entryFills;
  if (options.parserExtras !== undefined) {
    machine.keylessSkipped = options.parserExtras.keylessSkipped;
  }
  const entryLines =
    entryFills.length > 0
      ? entryFills
          .map((entry) => {
            const names = entry.fills.map((f) => f.name).join(", ");
            return `${entry.citekey}: ${entry.action}, filled ${entry.fills.length}${names.length > 0 ? ` (${names})` : ""}`;
          })
          .join("\n") + "\n"
      : "";
  const extraSummary =
    options.parserExtras !== undefined
      ? `, ${options.parserExtras.tagsSkipped} tags skipped, ${options.parserExtras.attachmentsSkipped} attachments skipped` +
        (options.parserExtras.keylessSkipped.length > 0
          ? `\nkeyless skipped:\n` +
            options.parserExtras.keylessSkipped
              .map((k) => `  ${k.id || "(no rdf:about)"} — ${k.title || "(no title)"}`)
              .join("\n")
          : "")
      : "";
  emit(
    ctx,
    entryLines +
      `imported ${importedIds.length} entries: ${counts.created} created, ${counts.updated} updated, ` +
      `${counts.adopted} adopted, ${counts.skipped} skipped, ${counts.ambiguous} ambiguous` +
      extraSummary +
      `\n`,
    machine,
  );
}

/**
 * Title-match lookup for adoption: exact node-title equality on `citekey` or
 * `@citekey` after trim (these strings are distinctive — substring matching
 * would be wrong). The objects?q= full-text search narrows the candidate set;
 * the exact filter is the authority.
 */
async function findSourcesByTitle(ctx: CommandContext, citekey: string): Promise<FullApiObject[]> {
  const body = await (await ctx.local()).listObjects({ q: citekey });
  body.objects as FullApiObject[];
  const seen = new Set<string>();
  const matches: FullApiObject[] = [];
  for (const object of body.objects) {
    const name = object.name?.trim();
    if (name !== citekey && name !== `@${citekey}`) continue;
    if (seen.has(object.id)) continue;
    seen.add(object.id);
    matches.push(object);
  }
  return matches;
}

async function upsertSource(
  ctx: CommandContext,
  spec: ReturnType<typeof cslToNodeSpecs>,
  counts: SourceImportCounts,
  action: "create" | "update" | "adopt",
  matched: FullApiObject | undefined,
  needsClassAssign: boolean,
  fillOnlyEmpty: boolean,
  fills: SourceFieldFill[],
): Promise<string> {
  const local = await ctx.local();
  let id: string;
  if (action === "create") {
    const created = await local.createObject({
      isEmbedded: false,
      name: spec.title,
      classIds: [SYSTEM_CLASS_UUIDS[spec.className]],
    });
    id = created.id;
    counts.created += 1;
  } else {
    id = matched!.id;
    if (action === "adopt") {
      counts.adopted += 1;
      // Eligibility repair: the node's class closure misses the citekey
      // scope — assign the spec's source class first (the write would fail
      // loud otherwise).
      if (needsClassAssign) {
        await local.assignClass(id, SYSTEM_CLASS_UUIDS[spec.className]);
      }
    } else {
      counts.updated += 1;
    }
    if (matched!.name !== spec.title) {
      // Title-is-content: the title update rewrites the node's text content.
      await local.updateObject(id, {
        contentAst: [{ type: "text", text: spec.title }],
      });
    }
  }
  const properties = matched === undefined ? [] : fullPropertiesOf(matched);
  if (fillOnlyEmpty) {
    // Notees-wins fill mode (zotero-rdf): the caller planned every property
    // write as a fill, already filtered against this pre-write snapshot — the
    // node keeps every value it already holds (owner-fixed values survive).
    if (!properties.some((p) => p.schemaId === SYSTEM_PROPERTY_UUIDS.citekey)) {
      await setProperty(ctx, id, SYSTEM_PROPERTY_UUIDS.citekey, spec.citekey);
    }
    for (const fill of fills) {
      if (fill.name === "publicationDate") {
        // Date-chain ref, not a bare string: the year node backlinks
        // everything dated that year. The year node's id is content-addressed
        // (deterministic), so ensure-then-link is idempotent.
        const year = yearFromDate(fill.value);
        if (year !== undefined) {
          const yearId = dateNodeId(`${year}-01-01`, "year");
          await ensureYearNode(ctx, yearId, String(year));
          await setProperty(ctx, id, SYSTEM_PROPERTY_UUIDS.publicationDate, { nodeId: yearId });
        } else {
          await setProperty(ctx, id, SYSTEM_PROPERTY_UUIDS.publicationDate, fill.value);
        }
        continue;
      }
      if (fill.name === "accessDate") {
        // accessDate is a datetime schema (day precision): a Zotero
        // dcterms:dateSubmitted value ("", optionally with a time
        // part) resolves through the date chain at day precision; anything
        // else falls back to the raw string (the publicationDate precedent).
        const day = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(String(fill.value));
        if (day !== null) {
          const iso = `${day[1]}-${day[2]!.padStart(2, "0")}-${day[3]!.padStart(2, "0")}`;
          try {
            parseIsoDate(iso);
            const ref = await ensureDateChainRef(ctx, iso, "day");
            await setProperty(ctx, id, SYSTEM_PROPERTY_UUIDS.accessDate, ref);
            continue;
          } catch {
            // Not a real calendar day — the raw fallback below.
          }
        }
        await setProperty(ctx, id, SYSTEM_PROPERTY_UUIDS.accessDate, fill.value);
        continue;
      }
      const values = Array.isArray(fill.value) ? fill.value : [fill.value];
      for (let idx = 0; idx < values.length; idx += 1) {
        await setProperty(ctx, id, SYSTEM_PROPERTY_UUIDS[fill.name], values[idx], idx);
      }
    }
    return id;
  }
  const setIfChanged = async (schemaId: string, value: unknown): Promise<void> => {
    const current = properties.find((p) => p.schemaId === schemaId && (p.idx ?? 0) === 0)?.value;
    if (JSON.stringify(current ?? null) === JSON.stringify(value)) return;
    await setProperty(ctx, id, schemaId, value);
  };
  await setIfChanged(SYSTEM_PROPERTY_UUIDS.citekey, spec.citekey);
  if (spec.doi !== undefined) await setIfChanged(SYSTEM_PROPERTY_UUIDS.doi, spec.doi);
  if (spec.isbn !== undefined) await setIfChanged(SYSTEM_PROPERTY_UUIDS.isbn, spec.isbn);
  if (spec.url !== undefined) await setIfChanged(SYSTEM_PROPERTY_UUIDS.url, spec.url);
  if (spec.publisher !== undefined) await setIfChanged(SYSTEM_PROPERTY_UUIDS.publisher, spec.publisher);
  if (spec.publicationDate !== undefined) {
    // Date-chain ref, not a bare string: the year node
    // backlinks everything dated that year. The year node's id is
    // content-addressed (deterministic), so ensure-then-link is idempotent.
    const year = yearFromDate(spec.publicationDate);
    if (year !== undefined) {
      const yearId = dateNodeId(`${year}-01-01`, "year");
      await ensureYearNode(ctx, yearId, String(year));
      await setIfChanged(SYSTEM_PROPERTY_UUIDS.publicationDate, { nodeId: yearId });
    } else {
      await setIfChanged(SYSTEM_PROPERTY_UUIDS.publicationDate, spec.publicationDate);
    }
  }
  // Venue fills (bibtex/csl-json — in this branch `fills` is the
  // binding-gated container/volume/issue/pages/ISSN set): same
  // entry-authoritative semantics as the spec fields above; the values were
  // already filtered to what the item's class binds.
  for (const fill of fills) {
    await setIfChanged(SYSTEM_PROPERTY_UUIDS[fill.name], fill.value);
  }
  // Authorship rides the CSL text properties only:
  // `authors` carries the "Family, Given" text literals (the citation track
  // export reads first); imports NEVER create persons and NEVER write
  // `linkedAuthors` — that people-graph track is for manual, user-selected
  // picks. Both text lists are replaced wholesale — set the new values, unset
  // the stale tail. Notees-wins fill (zotero-rdf) instead keeps any list the
  // node already holds.
  const replaceList = async (
    schemaId: string,
    values: unknown[],
  ): Promise<void> => {
    const previousCount = properties.filter((p) => p.schemaId === schemaId).length;
    for (let idx = 0; idx < values.length; idx += 1) {
      await setProperty(ctx, id, schemaId, values[idx], idx);
    }
    for (let idx = values.length; idx < previousCount; idx += 1) {
      await deleteProperty(ctx, id, schemaId, idx);
    }
  };
  await replaceList(
    SYSTEM_PROPERTY_UUIDS.authors,
    spec.authors.filter((literal) => literal.length > 0),
  );
  if (spec.editors !== undefined) {
    await replaceList(
      SYSTEM_PROPERTY_UUIDS.editors,
      spec.editors.filter((literal) => literal.length > 0),
    );
  }
  return id;
}

/** Local midnight ISO (the CLI is a local client — never UTC). */
function todayIsoLocal(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Ensure a date-chain node exists (content-addressed id) and HEAL a stray
 * one — full parity with the web client's ensureDateChain: pre-guard writers
 * left chain nodes parentless, mis-parented, mislabeled (ISO-dashed
 * content), or trashed, and a broken level fails every deeper create
 * (MoveGuardError / NotFoundError) — which a silent skip turned into
 * "ensure prints ids for nodes that don't exist".
 *
 * Existence is GET-then-heal-then-create: each heal is one op, idempotent,
 * issued only while the stored level actually differs. The create's catch
 * tolerates ONLY the raced-create convergence (the deterministic id makes
 * the loser's already-exists mean "there", verified against the store); any
 * other failure rethrows — the command must not swallow a broken chain.
 */
async function ensureChainNode(
  ctx: CommandContext,
  id: string,
  label: string,
  classId: string,
  parentId: string | null,
): Promise<void> {
  const local = await ctx.local();
  const existing = local.store.getNode(id);
  if (existing !== undefined) {
    if (existing.is_active !== 1) {
      await local.restoreObject(id);
    }
    if ((existing.parent_id ?? null) !== parentId) {
      await local.submit(
        "object.move",
        { objectId: id, parentId },
        [id, ...(parentId !== null ? [parentId] : [])],
      );
    }
    const first = (JSON.parse(existing.content ?? "[]") as Array<{ type?: unknown; text?: unknown }>)[0];
    const text = first !== undefined && first.type === "text" ? String(first.text ?? "") : "";
    if (text !== label) {
      await local.updateObject(id, { contentAst: [{ type: "text", text: label }] });
    }
    return;
  }
  try {
    await local.createObject({
      id,
      isEmbedded: false,
      ...(parentId !== null ? { parentId } : {}),
      classIds: [classId],
      name: label,
    });
  } catch (error) {
    if (local.store.getNode(id) === undefined) throw error;
    // Raced create: the deterministic id converged on another writer's
    // envelope — the chain node exists either way.
  }
}

/** Ensure a year node exists (content-addressed id; the date chain's root). */
async function ensureYearNode(ctx: CommandContext, yearId: string, label: string): Promise<void> {
  await ensureChainNode(ctx, yearId, label, SYSTEM_CLASS_UUIDS.year, null);
}

/**
 * Ensure the year → month → day chain for an ISO date exists and return the
 * {nodeId} ref at the requested precision. The nodes ride the compact
 * dateNodeLabel names (the `today`/`date ensure` convention); the ids are
 * content-addressed (deterministic), so ensure-then-link is idempotent.
 */
async function ensureDateChainRef(
  ctx: CommandContext,
  iso: string,
  precision: "year" | "month" | "day",
): Promise<{ nodeId: string }> {
  const parts = parseIsoDate(iso);
  const yearId = dateNodeId(iso, "year");
  await ensureChainNode(ctx, yearId, dateNodeLabel(parts, "year"), SYSTEM_CLASS_UUIDS.year, null);
  if (precision === "month" || precision === "day") {
    await ensureChainNode(
      ctx,
      dateNodeId(iso, "month"),
      dateNodeLabel(parts, "month"),
      SYSTEM_CLASS_UUIDS.month,
      yearId,
    );
  }
  if (precision === "day") {
    await ensureChainNode(
      ctx,
      dateNodeId(iso, "day"),
      dateNodeLabel(parts, "day"),
      SYSTEM_CLASS_UUIDS.day,
      dateNodeId(iso, "month"),
    );
  }
  return { nodeId: dateNodeId(iso, precision) };
}

/** `notees today`: ensure the local date chain + the day page,
 *  print the day object; --append adds a text block to it and reports
 *  the created block's id (human line / `appendedBlock` in --json). */
async function today(ctx: CommandContext, options: { append?: string }): Promise<void> {
  const iso = todayIsoLocal();
  const parts = parseIsoDate(iso);
  const ids = chainNodeIds(iso);
  await ensureChainNode(ctx, ids.year, dateNodeLabel(parts, "year"), SYSTEM_CLASS_UUIDS.year, null);
  await ensureChainNode(ctx, ids.month, dateNodeLabel(parts, "month"), SYSTEM_CLASS_UUIDS.month, ids.year);
  await ensureChainNode(ctx, ids.day, dateNodeLabel(parts, "day"), SYSTEM_CLASS_UUIDS.day, ids.month);
  let appendedBlock: { id: string } | undefined;
  if (options.append !== undefined && options.append.trim() !== "") {
    const local = await ctx.local();
    const created = await local.createObject({
      parentId: ids.day,
      contentAst: [{ type: "text", text: options.append }],
    });
    appendedBlock = { id: created.id };
  }
  const day = await getFullObject(ctx, ids.day);
  if (appendedBlock === undefined) {
    emit(ctx, `${JSON.stringify(day, null, 2)}\n`, day);
    return;
  }
  emit(
    ctx,
    `appended block ${appendedBlock.id} to ${day.name ?? ids.day}\n`,
    { ...day, appendedBlock },
  );
}

/**
 * `notees date ensure <YYYY-MM-DD>` — ensure the date-chain nodes (year →
 * month → day) exist for an arbitrary date, not just today. The ids are the
 * domain's content-addressed chain ids (@notees/domain `chainNodeIds` — never
 * re-hardcoded here) and the creates ride the same client path as `today`
 * (GET-then-create; the deterministic id makes a re-run's 409 mean "already
 * there", so the command is idempotent). Prints the day node id.
 */
async function dateEnsure(ctx: CommandContext, isoDate: string): Promise<void> {
  let parts: ReturnType<typeof parseIsoDate>;
  try {
    parts = parseIsoDate(isoDate);
  } catch {
    failUsage(`date ensure expects a valid calendar date YYYY-MM-DD (got ${JSON.stringify(isoDate)})`);
  }
  const ids = chainNodeIds(isoDate);
  await ensureChainNode(ctx, ids.year, dateNodeLabel(parts, "year"), SYSTEM_CLASS_UUIDS.year, null);
  await ensureChainNode(ctx, ids.month, dateNodeLabel(parts, "month"), SYSTEM_CLASS_UUIDS.month, ids.year);
  await ensureChainNode(ctx, ids.day, dateNodeLabel(parts, "day"), SYSTEM_CLASS_UUIDS.day, ids.month);
  emit(ctx, `${ids.day}\n`, { yearId: ids.year, monthId: ids.month, dayId: ids.day });
}

/**
 * The bare `notees date <YYYYMMDD>` argument: the compact calendar date
 * (ISO 8601 basic format) converted to the dashed form the ensure path
 * parses. Fail loud on anything else — a malformed date must never silently
 * address a nearby day.
 */
function parseCompactDateArg(compact: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(compact);
  if (match === null) {
    failUsage(`notees date expects a compact date YYYYMMDD (got ${JSON.stringify(compact)}) — or "notees date ensure YYYY-MM-DD"`);
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/** `notees journal`: daily notes, newest first. */
async function journal(ctx: CommandContext, options: { limit: string }): Promise<void> {
  const limit = Number.parseInt(options.limit, 10);
  const body = await (await ctx.local()).listObjects({ class: SYSTEM_CLASS_UUIDS.day, limit: 500 });
  const days = (body.objects as unknown as FullApiObject[])
    .map((object) => ({ object, parsed: parseDateNodeId(object.id) }))
    .filter((entry): entry is { object: FullApiObject; parsed: NonNullable<typeof entry.parsed> } => entry.parsed !== null)
    .sort((a, b) => (a.parsed.year - b.parsed.year) || (a.parsed.month - b.parsed.month) || (a.parsed.day - b.parsed.day))
    .reverse()
    .slice(0, Number.isFinite(limit) && limit > 0 ? limit : 20);
  const machine = { days: days.map(({ object }) => ({ id: object.id, name: object.name })) };
  emit(
    ctx,
    machine.days.map((day) => `${day.id}  ${day.name ?? ""}`).join("\n") + (machine.days.length > 0 ? "\n" : ""),
    machine,
  );
}

/** Citekey lookup — the property filter matches the JSON-encoded scalar. */
async function findSourceByCitekey(
  ctx: CommandContext,
  citekey: string,
): Promise<FullApiObject | undefined> {
  const body = await (await ctx.local()).listObjects({
    property: `${SYSTEM_PROPERTY_UUIDS.citekey}:${citekey}`,
  });
  const first = body.objects[0];
  if (first === undefined) return undefined;
  return getFullObject(ctx, first.id);
}

/**
 * Identifier lookup for the doi/isbn adoption tier: an exact
 * property-value hit on the identifier schema (the citekey lookup's
 * mechanism, applied to doi/isbn).
 */
async function findSourceByIdentifier(
  ctx: CommandContext,
  prop: "doi" | "isbn",
  value: string,
): Promise<FullApiObject | undefined> {
  const body = await (await ctx.local()).listObjects({
    property: `${SYSTEM_PROPERTY_UUIDS[prop]}:${value}`,
  });
  const first = body.objects[0];
  if (first === undefined) return undefined;
  return getFullObject(ctx, first.id);
}

async function exportBibtex(ctx: CommandContext, options: {
  ids?: string[];
  linkedTo?: string;
  depth?: string;
  fixpoint?: boolean;
  output?: string;
}): Promise<void> {
  const ids = requireExportSelectors("export bibtex", options);
  const depth = parseDepth(options);
  const local = await ctx.local();
  const schemaIndex = await fetchSchemaIndex(local);
  const resolver = makeObjectResolver(local, schemaIndex);
  const included = await collectClosure(local, resolver, { ids, linkedTo: options.linkedTo, depth });

  // Only source-class nodes render as entries; the rest of the closure is
  // context (skipped, counted for the report).
  const rendered: string[] = [];
  const entryIds: string[] = [];
  let skipped = 0;

  // The authorship read contract is dual-track (SCHEMA.md "Citations", owner
  //):`authors` text rows ("Family, Given") are the citation
  // source of truth; `linkedAuthors` ({nodeId} refs to agent nodes) is the
  // people-graph track that nodeToCsl resolves through resolveAgentName only
  // when no authors row resolves. Both ref kinds resolve to current display
  // names up front, batched through the objects API (the resolver caches per
  // id). Date-node refs (publicationDate) resolve through resolveName.
  const agentRefIds = new Set<string>();
  const dateRefIds = new Set<string>();
  for (const node of included.values()) {
    if (sourceClassOf(node.classIds) === undefined) continue;
    for (const property of node.properties) {
      if (property.schemaId !== SYSTEM_PROPERTY_UUIDS.linkedAuthors) continue;
      if (isRecord(property.value) && typeof property.value.nodeId === "string") {
        agentRefIds.add(property.value.nodeId);
      }
    }
    const pub = node.properties.find((p) => p.schemaId === SYSTEM_PROPERTY_UUIDS.publicationDate);
    if (pub !== undefined && isRecord(pub.value) && typeof pub.value.nodeId === "string") {
      dateRefIds.add(pub.value.nodeId);
    }
  }
  const agentNames = new Map<string, string>();
  for (const agentId of agentRefIds) {
    const agentNode = await resolver.getObject(agentId);
    if (agentNode === undefined) continue;
    const displayName = deriveDisplayName(agentNode) || agentNode.name?.trim() || "";
    if (displayName.length > 0) agentNames.set(agentId, displayName);
  }
  const dateNames = new Map<string, string>();
  for (const refId of dateRefIds) {
    const refNode = await resolver.getObject(refId);
    if (refNode === undefined) continue;
    const displayName = deriveDisplayName(refNode) || refNode.name?.trim() || "";
    if (displayName.length > 0) dateNames.set(refId, displayName);
  }

  for (const node of included.values()) {
    if (sourceClassOf(node.classIds) === undefined) {
      skipped += 1;
      continue;
    }
    rendered.push(
      serializeBibEntry(
        cslToBib(
          nodeToCsl(node, node.properties, {
            resolveName: (refId) => dateNames.get(refId),
            resolveAgentName: (refId) => agentNames.get(refId),
          }),
        ),
      ),
    );
    entryIds.push(node.id);
  }

  const text = rendered.join("\n\n") + (rendered.length > 0 ? "\n" : "");
  const machine = { entries: entryIds.length, skipped, ids: entryIds };
  if (options.output !== undefined) {
    writeFileSync(options.output, text);
    emit(ctx, `wrote ${entryIds.length} entries to ${options.output}\n`, machine);
    return;
  }
  emit(ctx, text, { ...machine, bib: text });
}

// --- program assembly --------------------------------------------------------

function rootOf(command: Command): Command {
  let root = command;
  while (root.parent !== null) root = root.parent;
  return root;
}

/** Resolve the shared per-invocation context from the root program options. */
function ctxOf(command: Command, options: { allowMissingKey?: boolean } = {}): CommandContext {
  const root = rootOf(command);
  const opts = root.opts<GlobalOptions>();
  const statePath = defaultStatePath();
  const { server, workspace } = requireServer(opts, defaultConfigPath());
  const stateKey = `${opts.profile ?? "default"}:${server}`;
  const { apiKey } = resolveKey(opts, statePath, stateKey, options.allowMissingKey === true);
  const client = new ApiClient({
    server,
    apiKey,
    // exactOptionalPropertyTypes: omit rather than assign undefined.
    ...(workspace !== undefined ? { workspace } : {}),
    statePath,
    stateKey,
  });
  let localPromise: Promise<LocalWorkspace> | null = null;
  const ctx: CommandContext = {
    io: (root.getOptionValue("__io") as CliIo | undefined) ?? defaultIo,
    opts,
    client,
    statePath,
    stateKey,
    local(localOptions?: { persistent?: boolean }): Promise<LocalWorkspace> {
      // One session per invocation: one-shot commands open a private
      // ephemeral projection (never the persistent store file a concurrent
      // `notees serve` may own); `--offline` reads and `notees shell` pass
      // `{ persistent: true }` to use the durable projection. The open runs
      // the custody probe + a full sync cycle, so reads are fresh and the
      // durable unpushed backlog replays before anything else.
      if (localPromise === null) {
        localPromise = (async () => {
          const workspaceId = (await client.workspaceId()) ?? DEFAULT_WORKSPACE_ID;
          const session = await openLocalWorkspace({
            server,
            apiKey,
            workspaceId,
            storeDir: join(dirname(statePath), "stores"),
            statePath,
            stateKey,
            writeBarrier: opts.offline !== true,
            ephemeral: localOptions?.persistent === true ? false : opts.offline !== true,
            ...(opts.verbose === true ? { verbose: true } : {}),
            onDiagnostic: (message) => {
              const io = (root.getOptionValue("__io") as CliIo | undefined) ?? defaultIo;
              if (opts.json !== true) io.stderr.write(`note: ${message}\n`);
            },
            onWarning: (message) => {
              const io = (root.getOptionValue("__io") as CliIo | undefined) ?? defaultIo;
              io.stderr.write(`warn: ${message}\n`);
            },
          });
          if (opts.live === true) {
            try {
              ctx.freshTarget = await session.ensureFresh();
            } catch (error) {
              throw error instanceof FreshnessError
                ? mapFreshnessFailure(error)
                : mapSyncError(error, ctx.client.server);
            }
          }
          return session;
        })();
      }
      return localPromise;
    },
  };
  return ctx;
}

// --- auth --------------------------------------------------------------------

/**
 * `notees auth login` — email + password → session, then mint a dedicated CLI
 * API key (revocable from the app, nk_-shaped for older clients) and store it
 * per profile+server in the CLI state file (already mode 0600). Later
 * invocations fall back to the stored credential, so scripts stop minting
 * throwaway keys.
 */
async function authLogin(
  ctx: CommandContext,
  options: { email?: string; password?: string; passwordStdin?: boolean; unlock?: boolean },
): Promise<void> {
  let email = options.email ?? process.env.NOTEES_EMAIL;
  if ((email === undefined || email.length === 0) && canPrompt(ctx.io, ctx.opts)) {
    email = await promptLine(ctx.io, "Email: ");
  }
  if (email === undefined || email.length === 0) {
    failUsage("auth login requires --email <email> (or NOTEES_EMAIL)");
  }
  let password = options.password ?? process.env.NOTEES_PASSWORD;
  if (options.passwordStdin === true) {
    // A piped stdin reads to EOF as before; a terminal gets the hidden
    // single-line prompt instead of a silent read-until-Ctrl-D.
    password =
      stdinIsTty(ctx.io) && ctx.opts.json !== true
        ? await promptSecret(ctx.io, "Password: ")
        : (await readStdin(ctx.io)).trim();
  }
  if ((password === undefined || password.length === 0) && canPrompt(ctx.io, ctx.opts)) {
    password = await promptSecret(ctx.io, "Password: ");
  }
  if (password === undefined || password.length === 0) {
    failUsage("auth login requires a password: --password <pw>, NOTEES_PASSWORD, or --password-stdin");
  }
  const login = await ctx.client.postJson<{ token: string; user: { email: string } }>("/api/auth/login", {
    email,
    password,
  });
  const keyClient = new ApiClient({ server: ctx.client.server, apiKey: login.token });
  const created = await keyClient.postJson<{ apiKey: { id: string }; token: string }>("/api/api-keys", {
    name: `notees-cli @ ${hostname()} (${new Date().toISOString().slice(0, 10)})`,
  });
  const credential: StoredCredential = {
    kind: "apiKey",
    token: created.token,
    keyId: created.apiKey.id,
    sessionToken: login.token,
    email: login.user.email,
    createdAt: new Date().toISOString(),
  };
  updateServerState(ctx.statePath, ctx.stateKey, (current) => ({ ...current, credential }));
  // E2EE is the only mode: the standing credential must open keyed
  // workspaces. Install machine-key custody for the just-minted key (the
  // two-phase flow's phase 2 — we hold the session) so later commands
  // resolve workspace keys with no password and no cached master.
  try {
    const unlockBody = await keyClient.postJson<{ kdf: Parameters<typeof unwrapMasterKeyWithBytes>[1] }>(
      "/api/auth/unlock",
      { email, password },
    );
    const { bytes: masterBytes } = await unwrapMasterKeyWithBytes(password, unlockBody.kdf);
    const masterKey = await importMasterKey(masterBytes, true);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const machineKey = await importMasterKey(deriveMachineKey(created.token, salt));
    await keyClient.postJson(`/api/api-keys/${created.apiKey.id}/custody`, {
      salt: b64uEncode(salt),
      wrappedMaster: await wrapWorkspaceKey(machineKey, masterKey),
    });
    await ensureAccountPrivateSeed(keyClient, masterKey);
  } catch {
    // Custody is best-effort at login (a server without the custody surface,
    // a kdf-less account): the first keyed command names the unlock path.
  }
  const profile = ctx.opts.profile ?? "default";
  // --unlock: the same gesture finishes the keyed-workspace setup — the just-
  // minted user credential is the one that can unwrap the workspace key.
  let unlockNote = "";
  let unlockMachine: Record<string, unknown> = {};
  if (options.unlock === true) {
    const result = await unlockWorkspace(
      new ApiClient({ server: ctx.client.server, apiKey: created.token }),
      ctx.statePath,
      ctx.stateKey,
    );
    unlockNote = unlockHuman(result);
    unlockMachine = { unlock: { workspaceId: result.workspaceId, keySource: result.keySource } };
  }
  emit(
    ctx,
    `logged in as ${email} — CLI API key stored for ${ctx.client.server} (profile ${profile})\n${unlockNote}`,
    { email, server: ctx.client.server, profile, keyId: created.apiKey.id, ...unlockMachine },
  );
}

/**
 * `notees auth store` — take an existing user API key (the global --key flag,
 * --key-stdin, or the hidden TTY prompt), probe-verify it against the server
 * (a 401 maps to exit 3, network to 5), then write it per profile+server
 * into the CLI state file (mode 0600) — the same slot `auth login` writes.
 * Unlike a login-minted key there is no keyId, so `auth logout` clears it
 * locally but cannot revoke it server-side. The key is never printed; the
 * machine output carries metadata only. On a terminal --key-stdin prompts
 * for one hidden line instead of reading silently until Ctrl-D; with no key
 * flag at all an interactive TTY gets the same prompt.
 *
 * NB: the token comes from the root --key option on purpose — commander
 * matches options against the whole ancestor chain, so a `--key` after
 * `auth store` populates the global flag, and defining a second `--key` on
 * the subcommand would silently shadow it.
 */
async function authStore(ctx: CommandContext, options: { keyStdin?: boolean }): Promise<void> {
  const flagKey = ctx.opts.key;
  if (flagKey !== undefined && flagKey.length > 0 && options.keyStdin === true) {
    failUsage("auth store takes either --key or --key-stdin, not both");
  }
  let token: string | undefined;
  if (options.keyStdin === true) {
    token =
      stdinIsTty(ctx.io) && ctx.opts.json !== true
        ? await promptSecret(ctx.io, "Paste the API key (input hidden): ")
        : (await readStdin(ctx.io)).trim();
  } else if (flagKey !== undefined && flagKey.length > 0) token = flagKey;
  if ((token === undefined || token.length === 0) && canPrompt(ctx.io, ctx.opts)) {
    token = await promptSecret(ctx.io, "Paste the API key (input hidden): ");
  }
  if (token === undefined || token.length === 0) {
    failUsage("auth store requires a key: --key <credential> or --key-stdin");
  }
  await new ApiClient({ server: ctx.client.server, apiKey: token }).getJson("/api/workspaces");
  const credential: StoredCredential = {
    kind: "apiKey",
    token,
    createdAt: new Date().toISOString(),
  };
  updateServerState(ctx.statePath, ctx.stateKey, (current) => ({ ...current, credential }));
  const profile = ctx.opts.profile ?? "default";
  emit(
    ctx,
    `stored API key for ${ctx.client.server} (profile ${profile}) — verified against the server; ` +
      "`notees auth logout` clears it locally (server-side revocation only for CLI-minted keys)\n",
    { stored: true, server: ctx.client.server, profile, kind: credential.kind, createdAt: credential.createdAt },
  );
}

/** `notees auth logout` — revoke the stored key server-side, then clear it. */
async function authLogout(ctx: CommandContext): Promise<void> {
  const stored = serverState(ctx.statePath, ctx.stateKey).credential;
  if (stored === undefined) {
    failUsage(`no stored credential for ${ctx.client.server} (profile ${ctx.opts.profile ?? "default"})`);
  }
  if (stored.kind === "apiKey" && stored.keyId !== undefined && stored.token.length > 0) {
    // The key may authenticate its own revocation.
    const keyClient = new ApiClient({ server: ctx.client.server, apiKey: stored.token });
    await keyClient.deleteJson(`/api/api-keys/${encodeURIComponent(stored.keyId)}`);
  }
  updateServerState(ctx.statePath, ctx.stateKey, (current) => {
    const next = { ...current };
    delete next.credential;
    return next;
  });
  // Session end reverts to the password: the cached master key (encrypted
  // workspaces) is user custody, cleared with the credential — the web
  // client's custody store does the same at sign-out.
  clearCachedMasterKey(ctx.statePath, ctx.stateKey);
  emit(ctx, `logged out — stored credential removed (server key revoked)\n`, { revoked: stored.kind === "apiKey" });
}

/** `notees auth status` — is a stored credential present, and does it still work? */
async function authStatus(ctx: CommandContext): Promise<void> {
  const stored = serverState(ctx.statePath, ctx.stateKey).credential;
  if (stored === undefined) {
    emit(ctx, `not logged in — no stored credential for ${ctx.client.server}\n`, { loggedIn: false });
    return;
  }
  const machine: Record<string, unknown> = {
    loggedIn: true,
    server: ctx.client.server,
    profile: ctx.opts.profile ?? "default",
    kind: stored.kind,
    email: stored.email ?? null,
    createdAt: stored.createdAt,
    valid: false,
  };
  let detail = "invalid or expired";
  try {
    await new ApiClient({ server: ctx.client.server, apiKey: stored.token }).getJson("/api/workspaces");
    machine.valid = true;
    detail = "valid";
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error);
  }
  machine.detail = detail;
  emit(
    ctx,
    `logged in as ${stored.email ?? "(unknown)"} — ${stored.kind} stored ${stored.createdAt.slice(0, 10)}, ${detail}\n`,
    machine,
  );
}

/**
 * The custody-unlock core shared by `auth unlock` and `auth login --unlock`:
 * resolve the workspace, open the local session (the custody probe resolves
 * the envelope crypto from the cached master key or, on first use, from
 * NOTEES_EMAIL + NOTEES_PASSWORD — the bytes then cache in the state file),
 * and report how the key answered. Also pre-warms the sync, so the gesture
 * doubles as "make the local store fresh".
 */
async function unlockWorkspace(
  client: ApiClient,
  statePath: string,
  stateKey: string,
): Promise<{ workspaceId: string; keySource: KeySource }> {
  const workspaceId = (await client.workspaceId()) ?? DEFAULT_WORKSPACE_ID;
  const session = await openLocalWorkspace({
    server: client.server,
    apiKey: client.apiKey,
    workspaceId,
    storeDir: join(dirname(statePath), "stores"),
    statePath,
    stateKey,
  });
  try {
    // Never a best-effort session here: the open resolved custody or
    // refused loud (E2EE is the only mode — there is no unkeyed unlock).
    if (session.keySource === null) {
      throw new Error("auth unlock: custody unresolved without a best-effort session");
    }
    return { workspaceId, keySource: session.keySource };
  } finally {
    await session.close();
  }
}

function unlockHuman(result: { workspaceId: string; keySource: KeySource }): string {
  return result.keySource === "machine"
    ? "unlocked by machine key — this API key carries custody: no password, ever\n"
    : result.keySource === "cache"
      ? "already unlocked — the cached master key answered (no password needed)\n"
      : "unlocked — the master key is cached in the state file; later commands need no " +
        "password (`notees auth lock` reverts)\n";
}

/** `notees auth unlock` — one-shot custody unlock for encrypted workspaces. */
async function authUnlock(ctx: CommandContext): Promise<void> {
  const result = await unlockWorkspace(ctx.client, ctx.statePath, ctx.stateKey);
  emit(ctx, unlockHuman(result), { workspaceId: result.workspaceId, encrypted: true, keySource: result.keySource });
}

/** `notees auth lock` — drop the cached master key; the next keyed command needs the password again. */
async function authLock(ctx: CommandContext): Promise<void> {
  const cleared = clearCachedMasterKey(ctx.statePath, ctx.stateKey);
  emit(
    ctx,
    cleared
      ? "cached master key cleared — the next keyed command needs NOTEES_EMAIL / NOTEES_PASSWORD again\n"
      : "no cached master key for this server+profile — nothing to clear\n",
    { cleared },
  );
}

async function authEncryptionKey(ctx: CommandContext): Promise<void> {
  const result = await authKeyShow(ctx.client, ctx.statePath, ctx.stateKey);
  emit(
    ctx,
    `${result.fingerprint}\n${result.created ? "created" : "existing"} account encryption key for ${result.userId}\n`,
    result,
  );
}

async function addressedWorkspace(ctx: CommandContext, reference: string): Promise<{ client: ApiClient; id: string }> {
  const client = new ApiClient({
    server: ctx.client.server,
    apiKey: ctx.client.apiKey,
    workspace: reference,
    statePath: ctx.statePath,
    stateKey: ctx.stateKey,
  });
  const id = await client.workspaceId();
  if (id === undefined) failUsage(`workspace "${reference}" did not resolve to an id`);
  return { client, id };
}

async function workspaceMemberList(ctx: CommandContext, reference: string): Promise<void> {
  const { client, id } = await addressedWorkspace(ctx, reference);
  const members = await workspaceMembers(client, id);
  const rows = members.map((member) => [member.email, member.role, member.userId]);
  emit(ctx, `${formatTable([["EMAIL", "ROLE", "USER ID"], ...rows])}\n`, { workspaceId: id, members });
}

async function workspaceInvite(ctx: CommandContext, reference: string, email: string, role: WorkspaceRole): Promise<void> {
  const { client, id } = await addressedWorkspace(ctx, reference);
  const invitation = await inviteWorkspaceMember(client, id, email, role, ctx.statePath, ctx.stateKey);
  emit(ctx, `${invitation.userId}  ${invitation.email}  ${invitation.role} (${invitation.epochs} epoch key(s) sealed)\n`, {
    workspaceId: id,
    invitation,
  });
}

async function workspaceRevoke(ctx: CommandContext, reference: string, memberRef: string): Promise<void> {
  const { client, id } = await addressedWorkspace(ctx, reference);
  const result = await revokeWorkspaceMember(client, id, memberRef, ctx.statePath, ctx.stateKey);
  emit(ctx, `removed ${result.email} and rotated workspace ${id} to epoch ${result.activeEpoch}\n`, result);
}

async function workspaceRotate(ctx: CommandContext, reference: string): Promise<void> {
  const { client, id } = await addressedWorkspace(ctx, reference);
  const result = await rotateWorkspaceKey(client, id, ctx.statePath, ctx.stateKey);
  emit(
    ctx,
    `rotated workspace ${id} from epoch ${result.previousEpoch} to ${result.currentEpoch} for ${result.recipients} recipients\n`,
    result,
  );
}

function sharedSpaceError(ctx: CommandContext, sharedSpaceId: string, error: Error): void {
  ctx.io.stderr.write(`notees: shared space ${sharedSpaceId}: ${error.message}\n`);
}

async function workspaceShareCreate(
  ctx: CommandContext,
  sourceReference: string,
  rootNodeId: string,
  options: { name?: string; mode?: "read" | "read-write" },
): Promise<void> {
  const { client, id } = await addressedWorkspace(ctx, sourceReference);
  const result = await createSharedSpace({
    client,
    statePath: ctx.statePath,
    stateKey: ctx.stateKey,
    storeDir: join(dirname(ctx.statePath), "stores"),
    sourceWorkspaceId: id,
    rootNodeId,
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
    onError: (error) => sharedSpaceError(ctx, "create", error),
  });
  emit(
    ctx,
    `${result.sharedSpaceId}  source=${result.sourceWorkspaceId} target=${result.sharedWorkspaceId} root=${result.rootNodeId} mode=${result.mode}\n` +
      `${result.rejected.length} rejected input(s)\n`,
    result,
  );
}

async function workspaceShareRun(ctx: CommandContext, sharedSpaceId: string, options: { once?: boolean }): Promise<void> {
  const controller = await openSharedSpaceById({
    client: ctx.client,
    statePath: ctx.statePath,
    stateKey: ctx.stateKey,
    storeDir: join(dirname(ctx.statePath), "stores"),
    sharedSpaceId,
    onError: (error) => sharedSpaceError(ctx, sharedSpaceId, error),
  });
  const close = async (): Promise<void> => {
    await controller.close({ release: true, flush: options.once === true });
    emit(
      ctx,
      `${sharedSpaceId} stopped — ${controller.rejected.length} rejected input(s)\n`,
      { sharedSpaceId, leaderId: controller.leaderId, rejected: controller.rejected, state: controller.state },
    );
  };
  try {
    await controller.start();
    if (options.once === true) {
      await controller.flush();
      await close();
      return;
    }
    ctx.io.stderr.write(`notees: shared space ${sharedSpaceId} mirror leader ${controller.leaderId} running; Ctrl-C stops and releases the lease\n`);
    await new Promise<void>((resolve, reject) => {
      const shutdown = (): void => {
        void close().then(resolve, reject);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  } catch (error) {
    await controller.close({ release: true, flush: false });
    throw error;
  }
}

// --- config --------------------------------------------------------------------

interface ConfigContext {
  io: CliIo;
  opts: GlobalOptions;
  /** The CONFIG file (XDG config home) — the preferences half of state.ts's split. */
  configPath: string;
  profile: string;
}

function emitConfig(ctx: ConfigContext, human: string, machine: unknown): void {
  if (ctx.opts.json === true) {
    ctx.io.stdout.write(`${JSON.stringify(machine, null, 2)}\n`);
  } else {
    ctx.io.stdout.write(human);
  }
}

/**
 * `notees config` never needs a server — it only touches the local config
 * file (the preferences half of state.ts's split), so it resolves just
 * io/profile/configPath (no requireServer, no client, no credential).
 */
function configCtxOf(command: Command): ConfigContext {
  const root = rootOf(command);
  const opts = root.opts<GlobalOptions>();
  return {
    io: (root.getOptionValue("__io") as CliIo | undefined) ?? defaultIo,
    opts,
    configPath: defaultConfigPath(),
    profile: opts.profile ?? "default",
  };
}

const CONFIG_KEYS = ["server", "workspace", "default-workspace"] as const;
type ConfigKey = (typeof CONFIG_KEYS)[number];

/** A workspace id passes verbatim; anything else resolves as a name. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function configKeyOf(key: string): ConfigKey {
  if ((CONFIG_KEYS as readonly string[]).includes(key)) return key as ConfigKey;
  failUsage(`unknown config key ${key} (expected: ${CONFIG_KEYS.join(" or ")})`);
}

/** `notees config set server|workspace <value>` — persist the per-profile default. */
async function configSet(
  ctx: ConfigContext,
  key: Exclude<ConfigKey, "default-workspace">,
  value: string,
): Promise<void> {
  if (value.length === 0) failUsage(`config set ${key} requires a non-empty value`);
  updateProfileDefaults(ctx.configPath, ctx.profile, (current) => ({
    ...current,
    [key]: value,
    updatedAt: new Date().toISOString(),
  }));
  emitConfig(ctx, `${key} default set to ${value} (profile ${ctx.profile})\n`, {
    key,
    value,
    profile: ctx.profile,
  });
}

/** `notees config get server|workspace` — print the stored default (null when unset). */
async function configGet(
  ctx: ConfigContext,
  key: Exclude<ConfigKey, "default-workspace">,
): Promise<void> {
  const value = profileDefaults(ctx.configPath, ctx.profile)[key];
  if (value === undefined) {
    emitConfig(ctx, `no default ${key} set (profile ${ctx.profile})\n`, {
      key,
      value: null,
      profile: ctx.profile,
    });
    return;
  }
  emitConfig(ctx, `${key}: ${value} (profile ${ctx.profile})\n`, { key, value, profile: ctx.profile });
}

/** `notees config list` — both stored defaults for this profile. */
async function configList(ctx: ConfigContext): Promise<void> {
  const defaults = profileDefaults(ctx.configPath, ctx.profile);
  const server = defaults.server ?? null;
  const workspace = defaults.workspace ?? null;
  emitConfig(
    ctx,
    `profile ${ctx.profile}\nserver: ${server ?? "(not set)"}\nworkspace: ${workspace ?? "(not set)"}\n`,
    { profile: ctx.profile, server, workspace },
  );
}

/**
 * `notees config set default-workspace <name|id>` — the shared account-default
 * workspace flag (the web manager's Default pill + launch auto-open). A uuid
 * passes verbatim; a name resolves through the workspace directory (the
 * ApiClient resolution + per-profile cache). Writes BOTH the profile default
 * (the local echo — bare `notees <cmd>` keeps working offline and under the
 * operator key) and the account prefs blob (`defaultWorkspaceId`, the value
 * the web reads — a plain-JSON blob only; a sealed blob is reported, never
 * corrupted).
 */
async function configSetDefaultWorkspace(command: Command, value: string): Promise<void> {
  const root = rootOf(command);
  const opts = root.opts<GlobalOptions>();
  const io = (root.getOptionValue("__io") as CliIo | undefined) ?? defaultIo;
  const configPath = defaultConfigPath();
  const profile = opts.profile ?? "default";
  const { server } = requireServer(opts, configPath);
  const { apiKey } = resolveKey(opts, defaultStatePath(), server, false);
  const trimmed = value.trim();
  const id = UUID_PATTERN.test(trimmed)
    ? trimmed
    : await new ApiClient({
        server,
        apiKey,
        workspace: trimmed,
        statePath: defaultStatePath(),
        stateKey: server,
      }).workspaceId();
  if (id === undefined || id === "") {
    failUsage(`config set default-workspace could not resolve "${value}" to a workspace id`);
  }
  updateProfileDefaults(configPath, profile, (current) => ({
    ...current,
    workspace: id,
    updatedAt: new Date().toISOString(),
  }));
  const client = new ApiClient({ server, apiKey });
  const blob = await client.getPrefsBlob();
  let account: string;
  if (blob === null) {
    account = "skipped (the prefs blob is unreadable with this credential — user credentials only; the operator key owns no prefs)";
  } else {
    let parsed: Record<string, unknown> | null = null;
    try {
      const candidate: unknown = JSON.parse(blob);
      if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = null; // sealed (wrapped) blob — opaque to the CLI
    }
    if (parsed === null) {
      account = "skipped (the prefs blob is sealed — set or clear the flag from the web app on a signed-in device)";
    } else {
      parsed.defaultWorkspaceId = id;
      account = (await client.putPrefsBlob(JSON.stringify(parsed)))
        ? "set"
        : "skipped (the prefs write was refused)";
    }
  }
  const human = `default workspace set to ${id} (profile ${profile})\naccount flag: ${account}\n`;
  const machine = { key: "default-workspace", value: id, profile, account };
  if (opts.json === true) {
    io.stdout.write(`${JSON.stringify(machine, null, 2)}\n`);
  } else {
    io.stdout.write(human);
  }
}

/** `notees config get default-workspace` — the account flag first, then the profile default. */
async function configGetDefaultWorkspace(command: Command): Promise<void> {
  const root = rootOf(command);
  const opts = root.opts<GlobalOptions>();
  const io = (root.getOptionValue("__io") as CliIo | undefined) ?? defaultIo;
  const configPath = defaultConfigPath();
  const profile = opts.profile ?? "default";
  const { server } = requireServer(opts, configPath);
  const { apiKey } = resolveKey(opts, defaultStatePath(), server, true);
  let value: string | null = null;
  let source = "unset";
  if (apiKey !== "") {
    const blob = await new ApiClient({ server, apiKey }).getPrefsBlob();
    if (blob !== null) {
      try {
        const candidate = JSON.parse(blob) as { defaultWorkspaceId?: unknown };
        if (typeof candidate.defaultWorkspaceId === "string" && candidate.defaultWorkspaceId !== "") {
          value = candidate.defaultWorkspaceId;
          source = "account";
        }
      } catch {
        // Sealed blob — fall through to the profile default.
      }
    }
  }
  if (value === null) {
    const stored = profileDefaults(configPath, profile).workspace;
    if (stored !== undefined) {
      value = stored;
      source = "profile";
    }
  }
  const human =
    value === null
      ? `no default workspace set (profile ${profile})\n`
      : `default workspace: ${value} (source: ${source}, profile ${profile})\n`;
  const machine = { key: "default-workspace", value, source, profile };
  if (opts.json === true) {
    io.stdout.write(`${JSON.stringify(machine, null, 2)}\n`);
  } else {
    io.stdout.write(human);
  }
}

// --- help --------------------------------------------------------------------

/**
 * `notees help` — the command overview. One row per top-level command. The
 * one-line description is derived from each command's own description() (the
 * --help strings stay the single source of truth; only the key-flags column
 * is curated here). A top-level command without a HELP_ROWS entry — or a
 * stale entry for a removed command — fails loud at render time, so the
 * overview can never silently drift from the program.
 */
const HELP_ROWS: Record<string, { flags: string }> = {
  object: { flags: "create --batch · get --ids · merge --dry-run" },
  cover: { flags: "set --asset · get · clear" },
  property: { flags: "create --type · bind · delete --yes" },
  search: { flags: "(the query grammar — see search --help)" },
  today: { flags: "--append" },
  date: { flags: "ensure <YYYY-MM-DD>" },
  journal: { flags: "--limit" },
  class: { flags: "list --tree · remap --dry-run · set-extends · render-as" },
  tag: { flags: "assign · unassign" },
  trash: { flags: "empty --yes" },
  workflow: { flags: "list · enable <id> · disable <id>" },
  feature: { flags: "list · enable <feature> · disable <feature>" },
  auth: { flags: "login · store --key-stdin · status · key show" },
  workspace: { flags: "members · invite --role · revoke · rotate · share create/run" },
  config: { flags: "set · get · list" },
  ops: { flags: "[opType]" },
  backlinks: { flags: "<id>" },
  asset: { flags: "add <path…> --object --jobs --stop-on-error · attach --object · list --object --limit · get --output" },
  sync: { flags: "status" },
  serve: { flags: "[--port · --origin · --token-file · --sync-interval · --styles-dir]" },
  word: { flags: "serve [--port · --restart] (server/credential via the global options)" },
  doctor: { flags: "(resolves flag > env > stored)" },
  update: { flags: "[--check] [--to <tag>]" },
  shell: { flags: "[script]" },
  export: { flags: "markdown · json · bibtex" },
  import: { flags: "bibtex · csl-json · zotero-rdf · koreader · logseq-db" },
  mcp: { flags: "serve (MCP over stdio — agent-facing; private per-process store, dry_run on every mutating tool)" },
  source: { flags: "fetch-metadata <id> [--dry-run] · create --doi <doi> [--parent <id>] [--dry-run] [--update-existing|--create-anyway] [--yes] [--doi-list <file>|--batch] [--jobs <n>] [--stop-on-error] [--json]" },
  help: { flags: "<command> [subcommand]" },
};

function renderCommandOverview(program: Command): string {
  const known = new Set(program.commands.map((command) => command.name()));
  for (const name of Object.keys(HELP_ROWS)) {
    if (!known.has(name)) {
      throw new Error(`notees help: HELP_ROWS entry "${name}" has no top-level command — remove the stale entry`);
    }
  }
  const rows: string[][] = [["COMMAND", "WHAT IT DOES", "KEY FLAGS"]];
  for (const command of program.commands) {
    const entry = HELP_ROWS[command.name()];
    if (entry === undefined) {
      throw new Error(
        `notees help: top-level command "${command.name()}" has no HELP_ROWS entry — the overview must stay complete`,
      );
    }
    // First sentence of the command's own description — the full text lives
    // in --help and `notees help <command>`, never duplicated here.
    const description = command.description().split(/(?<=[.!?])\s/u, 1)[0] ?? "";
    rows.push([command.name(), description, entry.flags]);
  }
  return [
    "notees — the Notees CLI",
    "",
    "Usage: notees <command> [options]  |  notees help <command> [subcommand]  (the same text as --help)",
    "",
    "Every command: --json (stable machine output) · --server <url> · --key <credential> ·",
    "               --workspace <name|id> · --profile <name>  (env: NOTEES_SERVER / NOTEES_API_KEY / NOTEES_WORKSPACE)",
    "Exit codes:    0 ok · 1 domain · 2 usage · 3 auth · 4 conflict · 5 network",
    "Destructive commands ask y/N on a TTY; non-interactive runs refuse without --yes (blast-radius preview, exit 2).",
    "",
    formatTable(rows),
    "",
  ].join("\n");
}

function buildProgram(): Command {
  const program = new Command();
  program
    .name("notees")
    .description("Notees CLI")
    .version(CLI_VERSION)
    .option("--json", "stable machine-readable output (also automatic for structured commands when stdout is piped)")
    .option("--verbose", "show sync phase progress and benign sync diagnostics on stderr", false)
    .option("--server <url>", "server base URL (env NOTEES_SERVER, else `notees config set server`; required if neither)")
    .option("--key <credential>", "operator key, user API key, or session token (env NOTEES_API_KEY)")
    .option("--workspace <name|id>", "workspace for the object API (env NOTEES_WORKSPACE, else `notees config set workspace`; default: the server's default workspace)", undefined)
    .option("--offline", "queue local writes without pushing them (durable outbox; no relay-ack barrier)", false)
    .option("--live", "verify the local projection against the live relay head before reading (reports verifiedAtSeq)", false)
    .option("--allow-degraded", "allow reads on a non-fresh projection instead of failing the freshness barrier", false)
    .option("--profile <name>", "profile name for local state", "default")
    .exitOverride();

  const object = program.command("object").description("object operations");
  object
    .command("get [id]")
    .description("fetch an object (a local miss runs one confirmation sync before 404 — the error details carry the store cursor and any sync failure; --ids <uuid...> fetches many, in order — unknown ids land in `missing`, exit stays 0)")
    .addOption(new Option("--ids <uuid...>", "fetch several objects (mutually exclusive with the positional id; a 404 id is tolerated: returned under `missing`)"))
    .option("--format <fmt>", "render content as plain text or markdown ([[Title]] mentions, [[YYYY/MM/DD]] date pills); --json/piped adds `rendered` alongside `contentAst`")
    .option("--group-by-schema", "group multi-slot properties by schema (human summary + additive `propertiesBySchema` in JSON)", false)
    .action(async (id: string | undefined, options: { ids?: string[]; format?: string; groupBySchema?: boolean }, command: Command) => {
      if (options.ids !== undefined && options.ids.length > 0) {
        if (id !== undefined) failUsage("object get takes either an id or --ids, not both");
        if (options.format !== undefined || options.groupBySchema === true) failUsage("--format and --group-by-schema apply to single-id object get (not --ids)");
        await objectGetMany(ctxOf(command), options.ids);
        return;
      }
      if (id === undefined) failUsage("object get requires an id or --ids");
      await objectGet(ctxOf(command), id, options);
    });
  object
    .command("create")
    .description("create an object (prints the new id)")
    .option("--id <uuid>", "create with this exact UUID (deterministic creation, e.g. a date chain; exit 4 if it already exists)")
    .option("--isClass", "declare a class node (a root: no --parent/--class/--isEmbedded)")
    .addOption(
      new Option("--isEmbedded", "create embedded in the parent's body (the Block role — the server default when parented)").default(
        undefined,
      ),
    )
    .addOption(
      new Option("--no-isEmbedded", "create standalone (the Page role — the parent's main-children zone)"),
    )
    .option("--name <name>", "object name")
    .option(
      "--content <json>",
      "contentAst token array for rich content (mentions, markdown links [label](href) in text tokens, …; mutually exclusive with --name; validated against the content grammar — a mention's custom label rides the optional customLabel key, never a captured text)",
    )
    .option("--content-file <path>", "read the contentAst JSON array from a UTF-8 file (leading BOM stripped; shell-quoting-free; mutually exclusive with --name/--content/--content-stdin)")
    .option("--content-stdin", "read the contentAst JSON array from stdin (mutually exclusive with --name/--content/--content-file/--stdin)", false)
    .option("--class <id>", "class id (repeatable)", (value: string, previous: string[]) => previous.concat([value]), [] as string[])
    .option("--parent <id>", "parent object id")
    .option("--icon <icon>", "icon (applied via a follow-up update — see object.update)")
    .option("--color <color>", "color (applied via a follow-up update)")
    .option("--stdin", "read the object body as JSON from stdin")
    .option("--batch", "read a JSON array of create bodies from stdin and create them all (see --jobs)", false)
    .option("--jobs <n>", "batch concurrency 1–32 (default 8; entries under one parent always stay in order)", "8")
    .option("--stop-on-error", "batch: abort the remaining entries on the first failure", false)
    .option("--if-absent", "find-or-create by exact --name within the --parent/--class scope (requires one of them): 0 matches → create and report created:true; 1 → the existing id with created:false and zero ops; more → exit 4 conflict listing details.candidates (never picks one silently; non-json still prints the bare id)", false)
    .option("--ignore-case", "--if-absent: match titles case-insensitively (default is exact case-sensitive match)", false)
    .action(async (options: { batch?: boolean; stdin?: boolean; jobs?: string; stopOnError?: boolean; ifAbsent?: boolean; ignoreCase?: boolean } & object, command: Command) => {
      if (options.batch === true) {
        if (options.stdin === true) failUsage("--batch and --stdin are mutually exclusive");
        if (options.ifAbsent === true) failUsage("--if-absent applies to single-object create, not --batch");
        await objectCreateBatch(ctxOf(command), options);
        return;
      }
      await objectCreate(ctxOf(command), options);
    });
  object
    .command("restore <ids...>")
    .description("restore trashed objects (whole-tree; descendants trashed independently stay trashed)")
    .action(async (ids: string[], _options: object, command: Command) => {
      await objectRestore(ctxOf(command), ids);
    });
  object
    .command("move <id>")
    .description("move a node under a new parent (optionally anchored next to a sibling)")
    .option("--parent <id>", "new parent object id (required)", undefined)
    .option("--after <id>", "place right after this sibling", undefined)
    .option("--before <id>", "place right before this sibling", undefined)
    .action(async (id: string, options: { parent?: string; after?: string; before?: string }, command: Command) => {
      await objectMove(ctxOf(command), id, options);
    });
  object
    .command("merge <source> <target>")
    .description(
      "merge one object into another: the source's children move, its class/tag bindings and authored properties remap " +
        "(the target keeps values it already has), references to the source (mentions, property references, aliases, " +
        "collections) retarget, and the source moves to the trash. Preview-first: --dry-run shows the plan and its " +
        "fingerprint, --yes proceeds, --expect <fingerprint> refuses the merge when the library changed since the " +
        "preview (exit 4). Planner guards (self-merge, a target inside the source's subtree, a class or trashed " +
        "endpoint) fail as 422 → exit 1",
    )
    .option("--dry-run", "print the merge plan without writing", false)
    .option("--yes", "proceed without prompting (destructive; a TTY otherwise asks y/N)", false)
    .option("--expect <fingerprint>", "apply only when the re-planned merge matches this preview fingerprint (the stale-state guard)", undefined)
    .action(async (source: string, target: string, options: { dryRun?: boolean; yes?: boolean; expect?: string }, command: Command) => {
      await objectMerge(ctxOf(command), source, target, options);
    });
  const property = object.command("property").description("typed property operations");
  property
    .command("set [id] [schema] [value]")
    .description(
      "set a property value, verified locally and acknowledged by the relay online (schema: uuid or name; value parses as JSON when possible, else string; " +
        "text values may be a string or a {\"nodeId\":\"…\"} carrier-block ref). " +
        "Positional --idx OVERWRITES slot n via LWW (never appends; strict integer 0..2^53-1 digits only); prefer elementId for concurrent multi-value edits. " +
        "Online success requires slot read-back == requested value AND relay ack (additive --json slotValue/applied/acknowledged/verified alongside existing keys). " +
        "LWW drop into a different value exits 4 with reason=lww_ignored; push failure exits non-zero with details.outbox and details.acknowledged=false; --offline queues locally (exit 0, acknowledged:false, verified:'local'). " +
        "Select schemas take an option id or label (labels resolve to option ids; unmatched fails loud unless --force stores verbatim, warning on stderr). " +
        "Use --value-file <path> or --value-stdin to bypass shell quoting (exact UTF-8, BOM stripped; --raw-value skips JSON parse). " +
        "--dry-run validates shape/scope/select resolution and prints { valid: true, … } with zero writes (the exact real error on invalid). " +
        "--batch --stdin reads [{objectId, schema, value, idx?}] and pushes ONCE in input causal order (results/results[].ok/results[].acknowledged/results[].verified + verifiedCount/failedCount/failures; exit 0 only when all ok, else 1). " +
        "Batch pre-validation exit-2-before-any-write rule: JSON shape/schema-string/strict-idx errors always exit 2 with zero writes in BOTH modes; unknown/ambiguous schema name, missing node, or invalid value shape exits 2 with zero writes under --atomic, but is collected per item in default mode; --stop-on-error marks later items skipped with aborted:true. --jobs affects validation/lookup only, never concurrent push. --verify-remote pulls once after acks and checks converged slots (adds remoteVerified). Multi-node builds → `notees import tree`",
    )
    .option("--idx <n>", "slot index to overwrite for multi-valued schemas (strict digits-only non-negative integer, default 0)", "0")
    .option("--force", "select schemas: store a value that matches no stored option instead of refusing (warns on stderr)", false)
    .option("--value-file <path>", "read the value from a UTF-8 file instead of the positional argument (JSON-parsed unless --raw-value; mutually exclusive with positional value)")
    .option("--value-stdin", "read the value from stdin instead of the positional argument (mutually exclusive with positional value and --value-file)", false)
    .option("--raw-value", "store the exact file/stdin/argument string without JSON parsing (so JSON-looking paths stay strings)", false)
    .option("--dry-run", "validate the value (shape, scope, select resolution) and print { valid: true, objectId, schemaId, idx, value } without writing anything (an invalid value fails with the exact real error)", false)
    .option("--batch", "read a JSON array of {objectId, schema, value, idx?} from stdin and set them verifiably (requires --stdin)", false)
    .option("--stdin", "with --batch: read the entries from stdin", false)
    .option("--jobs <n>", "batch validation/lookup parallelism 1–32 (default 8) — never concurrent push()", "8")
    .option("--atomic", "batch: all-or-nothing local write (any pre-validation failure exits 2 with zero writes; any apply failure rolls back all) — mutually exclusive with --stop-on-error", false)
    .option("--stop-on-error", "batch (default mode): stop at first failing item, mark later items skipped (aborted: true)", false)
    .option("--verify-remote", "after push acks, pull once and re-verify each slot on the converged store (adds remoteVerified; batch only, not with --offline)", false)
    .action(async (id: string | undefined, schema: string | undefined, value: string | undefined, options: { idx?: string; force?: boolean; valueFile?: string; valueStdin?: boolean; rawValue?: boolean; dryRun?: boolean; offline?: boolean; batch?: boolean; stdin?: boolean; jobs?: string; atomic?: boolean; stopOnError?: boolean; verifyRemote?: boolean }, command: Command) => {
      if (options.batch === true) {
        if (id !== undefined || schema !== undefined || value !== undefined) {
          failUsage("--batch takes no positional arguments (entries come from --stdin)");
        }
        if (options.valueFile !== undefined || options.valueStdin === true || options.rawValue === true) {
          failUsage("--value-file/--value-stdin/--raw-value apply to single property set, not --batch");
        }
        if (options.dryRun === true) failUsage("--dry-run applies to single property set, not --batch (batch pre-validates every entry before any write)");
        if (options.stdin !== true) failUsage("--batch requires --stdin (the JSON array is read from stdin)");
        await objectPropertySetBatch(ctxOf(command), options);
        return;
      }
      if (options.atomic === true || options.verifyRemote === true || options.stopOnError === true) {
        failUsage("--atomic, --verify-remote, and --stop-on-error apply to --batch");
      }
      if (options.stdin === true) failUsage("--stdin requires --batch (for single values use --value-stdin)");
      if (id === undefined || schema === undefined) {
        failUsage("object property set requires <id> <schema> <value> (or --value-file/--value-stdin, or --batch --stdin)");
      }
      await objectPropertySet(ctxOf(command), id, schema, value, options);
    });
  property
    .command("delete <id> <schema>")
    .description("unset a property value (schema: uuid or name)")
    .option("--idx <n>", "slot index for multi-valued schemas", "0")
    .action(async (id: string, schema: string, options: { idx?: string }, command: Command) => {
      await objectPropertyDelete(ctxOf(command), id, schema, options);
    });

  const cover = program.command("cover").description("node covers — the one-gesture image cover (asset node + the coverAssetId wire field)");
  cover
    .command("set <nodeId> [file]")
    .description("set a node's cover from a file (or --asset <assetNodeId>); replaces by default, --skip-existing for re-runnable scripts")
    .option("--asset <assetNodeId>", "point the cover at an existing asset node instead of uploading")
    .option("--skip-existing", "when a cover is already set, print its asset id and change nothing", false)
    .action(async (nodeId: string, file: string | undefined, options: { asset?: string; skipExisting?: boolean }, command: Command) => {
      await coverSet(ctxOf(command), nodeId, file, options);
    });
  cover
    .command("get <nodeId>")
    .description("print the cover's asset node id")
    .action(async (nodeId: string, _options: object, command: Command) => {
      await coverGet(ctxOf(command), nodeId);
    });
  cover
    .command("clear <nodeId>")
    .description("remove the cover (the asset node survives — it stays an ordinary asset)")
    .action(async (nodeId: string, _options: object, command: Command) => {
      await coverClear(ctxOf(command), nodeId);
    });

  const schemaCmd = program.command("property").description("property schema operations");
  schemaCmd
    .command("list")
    .description("list property schemas")
    .action(async (_options: object, command: Command) => {
      await propertyList(ctxOf(command));
    });
  schemaCmd
    .command("get <schema>")
    .description("show one property schema with its resolved eligible classes (schema: uuid or name)")
    .action(async (schema: string, _options: object, command: Command) => {
      await propertyGet(ctxOf(command), schema);
    });
  schemaCmd
    .command("audit <schema>")
    .description(
      "sweep every authored value of a schema and report drift — unknown option ids, wrong shapes " +
        "(dry-run by default; exit 0 either way). --apply repairs select/multi_select drift to one option " +
        "(--to label|id) with --jobs concurrency, then re-reads for the honest remaining count",
    )
    .option("--apply", "repair the drifted rows (select/multi_select only; requires --to)", false)
    .option("--to <label|id>", "the option label or id --apply writes")
    .option("--jobs <n>", "repair concurrency 1–32 (default 8)", "8")
    .action(async (schema: string, options: { apply?: boolean; to?: string; jobs?: string }, command: Command) => {
      await propertyAudit(ctxOf(command), schema, options);
    });
  schemaCmd
    .command("create <name>")
    .description("create a property schema (prints the new id)")
    .option("--type <type>", "property type (default: text)", "text")
    .option("--multi", "allow multiple values", false)
    .option("--option <label>", "select option label (repeatable)", (value: string, previous: string[]) => previous.concat([value]), [] as string[])
    .option("--targetClass <ref>", "constrain node-typed targets to this class (repeatable; uuid or title)", (value: string, previous: string[]) => previous.concat([value]), [] as string[])
    .option("--pad <n>", "number schemas: zero-pad the integer part to N digits (display only)")
    .option("--decimals <n>", "number schemas: digits after the point 0-10 (display only)")
    .option("--rounding <mode>", "number schemas: round | floor | ceil | truncate (display only)")
    .option("--default <json>", "the property's one global default value (JSON, typed per --type; a wrong-typed default is rejected server-side)")
    .action(async (name: string, options: { type?: string; multi?: boolean; option?: string[]; targetClass?: string[]; pad?: string; decimals?: string; rounding?: string; default?: string }, command: Command) => {
      await propertyCreate(ctxOf(command), name, options);
    });
  schemaCmd
    .command("rename <schema> <name>")
    .description("rename a property schema (schema: uuid or name)")
    .action(async (schema: string, name: string, _options: object, command: Command) => {
      await propertyRename(ctxOf(command), schema, name);
    });
  schemaCmd
    .command("delete <schema>")
    .description("delete a property schema — soft-delete: bindings go inactive, authored values survive (schema: uuid or name; --yes or the TTY y/N prompt confirms)")
    .option("--yes", "confirm the destructive action", false)
    .action(async (schema: string, options: { yes?: boolean }, command: Command) => {
      await propertyDelete(ctxOf(command), schema, options);
    });
  schemaCmd
    .command("bind <class> <schema>")
    .description(
      "bind a property schema to a class (class.property.set; class/schema: uuid or title/name — the binding is presence-only: " +
        "class properties render alphabetically, the global default lives on the schema via property create --default)",
    )
    .action(async (classRef: string, schemaRef: string, _options: object, command: Command) => {
      await propertyBind(ctxOf(command), classRef, schemaRef);
    });
  schemaCmd
    .command("unbind <class> <schema>")
    .description("remove a class binding (class.property.unset; authored values survive)")
    .action(async (classRef: string, schemaRef: string, _options: object, command: Command) => {
      await propertyUnbind(ctxOf(command), classRef, schemaRef);
    });
  object
    .command("children <id>")
    .description(
      "list an object's children in child-position order (main children and inline blocks; " +
        "the endpoint is unpaginated — --offset/--limit window client-side, --count prints just the number, --fields projects rows). " +
        "Name-less rich-token children (e.g. a lone mention) display the target's current title — resolved live, never stored. " +
        "A missing parent id runs one confirmation sync before 404 (the error details carry the store cursor and any sync failure)",
    )
    .option("--offset <n>", "skip the first n children", undefined)
    .option("--limit <n>", "return at most n children", undefined)
    .option("--count", "print only the child count", false)
    .option("--fields <a,b,c>", "project each row to these keys (id is always kept)", undefined)
    .option("--format <fmt>", "render each child's content as plain text or markdown (JSON adds `rendered`; lone-mention rows also carry `linkTarget` + `titleKind: \"link\"`)")
    .action(async (id: string, options: { offset?: string; limit?: string; count?: boolean; fields?: string; format?: string }, command: Command) => {
      await objectChildren(ctxOf(command), id, options);
    });
  object
    .command("upsert")
    .description("find-or-create by exact title within --class/--parent scopes (prints the id; creates nothing when exactly one match exists)")
    .option("--name <name>", "object title to find or create", "")
    .option("--class <id>", "class id scope (repeatable)", (value: string, previous: string[]) => previous.concat([value]), [] as string[])
    .option("--parent <id>", "parent object id scope")
    .addOption(
      new Option("--isEmbedded", "create embedded in the parent's body (the Block role — the server default when parented)").default(undefined),
    )
    .addOption(new Option("--no-isEmbedded", "create standalone (the Page role — the parent's main-children zone)"))
    .action(async (options: { name?: string; class?: string[]; parent?: string; isEmbedded?: boolean }, command: Command) => {
      await objectUpsert(ctxOf(command), options);
    });
  object
    .command("update [id]")
    .description("update an object (or many: --batch --stdin reads a JSON array of { id | objectId, ...fields })")
    .option("--name <name>", "new name")
    .option(
      "--content <json>",
      "replace the node's content with this contentAst token array (mentions, markdown links [label](href) in text tokens, …; mutually exclusive with --name; validated against the content grammar — a mention's custom label rides the optional customLabel key, never a captured text)",
    )
    .option("--content-file <path>", "read the replacement contentAst JSON array from a UTF-8 file (leading BOM stripped; mutually exclusive with --name/--content/--content-stdin)")
    .option("--content-stdin", "read the replacement contentAst JSON array from stdin (mutually exclusive with --name/--content/--content-file)", false)
    .addOption(
      new Option("--isEmbedded", "demote: embed the node in the parent's body (the Block role)").default(
        undefined,
      ),
    )
    .addOption(new Option("--no-isEmbedded", "promote: standalone under the parent (the Page role)"))
    .option("--icon <icon>", "icon")
    .option("--color <color>", "color: preset token (red…gray) or #RRGGBB; 'none' clears")
    .option("--batch", "read a JSON array of { id | objectId, name?, content?, contentAst?, isEmbedded?, icon?, color? } from stdin and update them all (requires --stdin; entries pre-validate before ANY write — exit 2 on malformed input; per-item failures exit 1 unless --stop-on-error; updates serialize in input order and push once — --jobs is validation-only; all-or-nothing subtree builds → `notees import tree`)", false)
    .option("--stdin", "with --batch: read the entries from stdin", false)
    .option("--jobs <n>", "batch validation/lookup parallelism 1–32 (default 8) — never concurrent writes", "8")
    .option("--stop-on-error", "batch: abort the remaining entries on the first failure", false)
    .action(async (id: string | undefined, options: { name?: string; isEmbedded?: boolean; icon?: string; color?: string; batch?: boolean; stdin?: boolean; jobs?: string; stopOnError?: boolean }, command: Command) => {
      if (options.batch === true) {
        if (id !== undefined) failUsage("object update --batch takes no <id> argument (each entry carries its own id)");
        if (options.stdin !== true) failUsage("--batch requires --stdin (the JSON array is read from stdin)");
        await objectUpdateBatch(ctxOf(command), options);
        return;
      }
      if (options.stdin === true) failUsage("--stdin requires --batch (for single updates use --content-stdin)");
      if (id === undefined) failUsage("object update requires <id> (or --batch --stdin for many)");
      await objectUpdate(ctxOf(command), id, options);
    });
  object
    .command("delete <id>")
    .description("delete an object (--yes or the TTY y/N prompt confirms)")
    .option("--permanent", "permanently delete (unrecoverable)", false)
    .option("--yes", "confirm the destructive action", false)
    .action(async (id: string, options: { permanent?: boolean; yes?: boolean }, command: Command) => {
      await objectDelete(ctxOf(command), id, options);
    });
  object
    .command("list")
    .description(
      "list objects. Name-less rows whose content is rich tokens only (e.g. a lone mention) display " +
        "the resolved target title — derived live, never stored",
    )
    .addOption(new Option("--isClass", "filter: class nodes only").default(undefined))
    .addOption(new Option("--no-isClass", "filter: non-class nodes only"))
    .addOption(
      new Option(
        "--isEmbedded",
        "filter: embedded body rows (parented non-class nodes with the flag set — blocks)",
      ).default(undefined),
    )
    .addOption(
      new Option("--no-isEmbedded", "filter: standalone rows (non-class roots + child pages — the pages listing)"),
    )
    .option("--class <id>", "class id (repeatable)", (value: string, previous: string[]) => previous.concat([value]), [] as string[])
    .option("--parent <id>", "filter: direct children of this object id")
    .addOption(new Option("--trashed", "filter: trashed (inactive) rows — the trash listing").default(undefined))
    .addOption(new Option("--embedded", "filter: embedded body rows only (blocks) — explicit twin of --isEmbedded; combinable with --all").default(undefined))
    .addOption(
      new Option(
        "--inactive",
        "filter: inactive (trashed) rows — explicit twin of --trashed; combinable with --all. Trap: a bare --all lists ACTIVE rows only, embedded blocks included, trashed rows never",
      ).default(undefined),
    )
    .option("--q <text>", "full-text filter")
    .option("--property <schemaId:value>", "exact-match property filter (value = everything after the first colon)")
    .option("--limit <n>", "page size")
    .option("--cursor <id>", "pagination cursor")
    .option("--format <fmt>", "render each row's content as plain text or markdown (JSON adds `rendered`; lone-mention rows also carry `linkTarget` + `titleKind: \"link\"`)")
    .option(
      "--all",
      "fetch every page (follows the cursor to exhaustion; --limit becomes the page size). Lists every ACTIVE row — classes, standalone pages, and embedded blocks, unless narrowed by a filter; trashed rows are excluded (add --inactive/--trashed for the trash)",
      false,
    )
    .action(async (options: object, command: Command) => {
      await objectList(ctxOf(command), options);
    });

  object
    .command("duplicates")
    .description(
      "audit: exact-twin clusters — live nodes with identical content + class set under one parent (read-only; " +
        "the mass-import failure class; collapse a cluster with `object merge`)",
    )
    .option("--min-cluster <n>", "minimum cluster size (default 2)", "2")
    .action(async (options: { minCluster?: string }, command: Command) => {
      await objectDuplicates(ctxOf(command), options);
    });

  const trash = program.command("trash").description("trash operations (list it with `object list --trashed`)");
  trash
    .command("empty")
    .description("permanently delete every trashed object — the trash.empty op (unrecoverable; --yes or the TTY y/N prompt confirms)")
    .option("--yes", "confirm the destructive action", false)
    .action(async (options: { yes?: boolean }, command: Command) => {
      await trashEmpty(ctxOf(command), options);
    });

  program
    .command("search <query>")
    .description(
      "search — plain text (FTS) or the query language: class:Name (name or uuid), isClass:true|false, isEmbedded:true|false, " +
        "prop:name:<op>value (:= != :> :>= :< :<=, bare : = contains, no value = exists; schema by name or uuid), " +
        "bare schema fields (year:>2010), text:term, name:term / title:term (title contains; a user property schema literally named name/title wins bare name:/title:, prop:name:/prop:title: always force the schema), linked:Name (name or uuid), \"quoted phrases\", AND OR NOT, ( ). " +
        "--json rows carry the match tier (0–3 direct · 4 parent-name · 5 alias · 6 fuzzy rescue · 7 property fan-out)",
    )
    .addOption(new Option("--isClass", "filter: class nodes only (plain-text search only)").default(undefined))
    .addOption(new Option("--no-isClass", "filter: non-class nodes only (plain-text search only)"))
    .addOption(
      new Option("--isEmbedded", "filter: embedded body rows only — blocks (plain-text search only)").default(undefined),
    )
    .addOption(
      new Option("--no-isEmbedded", "filter: standalone rows only — pages (plain-text search only)"),
    )
    .action(async (queryText: string, options: { isClass?: boolean; isEmbedded?: boolean }, command: Command) => {
      await search(ctxOf(command), queryText, options);
    });

  program
    .command("today")
    .description("open today's daily note — ensures the local date chain and the day page, prints it")
    .option("--append <text>", "append a text block to the daily note and report the created block id")
    .action(async (options: { append?: string }, command: Command) => {
      await today(ctxOf(command), options);
    });

  const date = program.command("date").description("date-chain operations (the deterministic daily-note hierarchy; bare `notees date [YYYYMMDD]` ensures the chain — today when the date is omitted)");
  date
    .argument("[YYYYMMDD]", "ensure the chain for this compact date (default: today)")
    .action(async (compact: string | undefined, _options: object, command: Command) => {
      const iso = compact === undefined ? todayIsoLocal() : parseCompactDateArg(compact);
      await dateEnsure(ctxOf(command), iso);
    });
  date
    .command("ensure <YYYY-MM-DD>")
    .description(
      "ensure the year/month/day date-chain nodes exist for the given date (idempotent; prints the day node id, " +
        "--json prints {yearId, monthId, dayId})",
    )
    .action(async (isoDate: string, _options: object, command: Command) => {
      await dateEnsure(ctxOf(command), isoDate);
    });

  program
    .command("journal")
    .description("list daily notes, newest first")
    .option("--limit <n>", "max entries", "20")
    .action(async (options: { limit: string }, command: Command) => {
      await journal(ctxOf(command), options);
    });

  const klass = program.command("class").description("class operations");
  klass
    .command("list")
    .description("list classes (flat table; --tree renders the extends hierarchy)")
    .option("--tree", "render the extends hierarchy as an indented tree", false)
    .action(async (options: { tree?: boolean }, command: Command) => {
      await classList(ctxOf(command), options);
    });
  klass
    .command("assign <objectId> <class>")
    .description("assign an object to a class (class: uuid or title; idempotent)")
    .action(async (objectId: string, classRef: string, _options: object, command: Command) => {
      await classMembership(ctxOf(command), objectId, classRef, "assign");
    });
  klass
    .command("unassign <objectId> <class>")
    .description("remove an object's class membership (class: uuid or title; idempotent)")
    .action(async (objectId: string, classRef: string, _options: object, command: Command) => {
      await classMembership(ctxOf(command), objectId, classRef, "unassign");
    });
  klass
    .command("set-extends <class> [parents...]")
    .description(
      "replace a class's FULL extends parent set with the given parents (class/parents: uuid or title; repeat parents for several, " +
        "give none to detach all — unlisted parents detach; --yes or the TTY y/N prompt confirms, previews the resulting parent set without it)",
    )
    .option("--yes", "confirm the replacement (the full parent set is replaced)", false)
    .action(async (classRef: string, parentRefs: string[], options: { yes?: boolean }, command: Command) => {
      await classSetExtends(ctxOf(command), classRef, parentRefs, options);
    });
  klass
    .command("render-as <class> <role>")
    .description(
      "set the class's parentlessRole render contract — where its PARENTLESS members render (class: uuid or title; role: page|block; " +
        'the web class page "Render as" control: page = document chrome (the default), block = Block-role citizenship — queries/collections/search ' +
        "blocks scope, out of the Pages hub and the graph; extends-aware one-way demote; idempotent)",
    )
    .action(async (classRef: string, role: string, _options: object, command: Command) => {
      await classRenderAs(ctxOf(command), classRef, role);
    });
  klass
    .command("remap <from> <to>")
    .description(
      "move every member of a class to another class and remap extends edges (from/to: uuid or title; " +
        "the emptied class stays; --parent scopes to members under one parent; --yes or the TTY y/N prompt confirms, preview without it, --dry-run to inspect)",
    )
    .option("--dry-run", "print what would move and exit 0 without writing", false)
    .option("--yes", "confirm the bulk remap", false)
    .option("--parent <id>", "scope: only members whose direct parent is this object id", undefined)
    .option("--jobs <n>", "member-move concurrency 1–32 (default 8; membership is order-free)", "8")
    .action(async (fromRef: string, toRef: string, options: { dryRun?: boolean; yes?: boolean; parent?: string; jobs?: string }, command: Command) => {
      await classRemap(ctxOf(command), fromRef, toRef, options);
    });
  klass
    .command("empty <class>")
    .description("unassign every member of a class (the nodes stay; class: uuid or title; --parent scopes to one parent's members; idempotent)")
    .option("--parent <id>", "scope: only members whose direct parent is this object id", undefined)
    .action(async (classRef: string, options: { parent?: string }, command: Command) => {
      await classBulkMembers(ctxOf(command), classRef, "unassign", options);
    });
  klass
    .command("delete-members <class>")
    .description(
      "trash every member node of a class (recoverable from the trash; class: uuid or title; --parent scopes to one parent's members; " +
        "--yes or the TTY y/N prompt confirms, preview without it, --dry-run to inspect)",
    )
    .option("--dry-run", "print what would be trashed and exit 0 without writing", false)
    .option("--yes", "confirm the bulk trash", false)
    .option("--parent <id>", "scope: only members whose direct parent is this object id", undefined)
    .action(async (classRef: string, options: { dryRun?: boolean; yes?: boolean; parent?: string }, command: Command) => {
      await classBulkMembers(ctxOf(command), classRef, "trash", options);
    });

  const tag = program.command("tag").description("tag operations (a tag is any page)");
  tag
    .command("assign <objectId> <tag>")
    .alias("add")
    .description("assign a tag to an object (alias: add; tag: page uuid or page title; idempotent)")
    .action(async (objectId: string, tagRef: string, _options: object, command: Command) => {
      await tagMembership(ctxOf(command), objectId, tagRef, "assign");
    });
  tag
    .command("unassign <objectId> <tag>")
    .alias("remove")
    .description("remove an object's tag (alias: remove; tag: page uuid or page title; idempotent)")
    .action(async (objectId: string, tagRef: string, _options: object, command: Command) => {
      await tagMembership(ctxOf(command), objectId, tagRef, "unassign");
    });

  const workflow = program
    .command("workflow")
    .description(
      "workflow vocabulary — opt-in, fully editable user-space class families materialized from @notees/domain's declarative registry " +
        "(installed state derives from one anchor-page probe per workflow, never a ledger; NOT the server-side /api/workflows automation rules)",
    );
  workflow
    .command("list")
    .description(
      "list the known workflows with their derived install state: one local anchor-page probe each — " +
        "absent = available, present + active = installed, present + archived = disabled",
    )
    .action(async (_options: object, command: Command) => {
      await workflowList(ctxOf(command));
    });
  workflow
    .command("enable <id>")
    .description(
      "materialize a workflow (anchor tag page, classes, property schemas + options, bindings, templates) — executes planWorkflowToggle as " +
        "ONE relay batch, skipping steps that already converge; re-runs never overwrite user edits (idempotent)",
    )
    .action(async (wfId: string, _options: object, command: Command) => {
      await workflowToggle(ctxOf(command), wfId, "enabled");
    });
  workflow
    .command("disable <id>")
    .description(
      "archive what a workflow materialized (the anchor tag page + its classes + template nodes; instances keep their class_ids — " +
        "hide-surfaces-keep-data, reversible with `workflow enable`; no uninstall/delete)",
    )
    .action(async (wfId: string, _options: object, command: Command) => {
      await workflowToggle(ctxOf(command), wfId, "disabled");
    });

  const feature = program
    .command("feature")
    .description("workspace feature toggles — the core class families (tasks, events, meetings, sources, persons) + the journal surfaces");
  feature
    .command("list")
    .description("list every feature with its enabled state (an untoggled feature reads enabled — the absent row IS the default-on state)")
    .action(async (_options: object, command: Command) => {
      await featureList(ctxOf(command));
    });
  feature
    .command("enable <feature>")
    .description("enable a feature (one workspace.feature.set envelope; a row carrying a settings record keeps it — read-modify-merged, never wiped)")
    .action(async (name: string, _options: object, command: Command) => {
      await featureToggle(ctxOf(command), name, true);
    });
  feature
    .command("disable <feature>")
    .description("disable a feature (hide-surfaces-keep-data: the family's classes leave pickers/hubs, existing objects keep their data)")
    .action(async (name: string, _options: object, command: Command) => {
      await featureToggle(ctxOf(command), name, false);
    });

  const auth = program.command("auth").description("sign in and store a credential for this server");
  auth
    .command("login")
    .description(
      "log in with email + password and store a CLI API key (per profile). Missing credentials prompt " +
        "interactively on a TTY (the password hidden). " +
        "--unlock finishes the encrypted-workspace setup in the same gesture: the just-minted user credential " +
        "unwraps the workspace key and caches it (what `auth unlock` does on its own)",
    )
    .option("--email <email>", "account email (env NOTEES_EMAIL)")
    .option("--password <pw>", "account password (env NOTEES_PASSWORD) — prefer --password-stdin to keep it out of shell history")
    .option("--password-stdin", "read the password from stdin (a TTY gets a hidden one-line prompt instead)", false)
    .option("--unlock", "after login, unlock an encrypted workspace in the same gesture (caches the workspace key)", false)
    .action(async (options: { email?: string; password?: string; passwordStdin?: boolean; unlock?: boolean }, command: Command) => {
      await authLogin(ctxOf(command, { allowMissingKey: true }), options);
    });
  auth
    .command("store")
    .description(
      "verify and store an existing API key as the standing credential (pass it with the global --key flag, use " +
        "--key-stdin, or run bare on a TTY for a hidden prompt); `auth logout` clears it locally (server-side " +
        "revocation only for CLI-minted keys)",
    )
    .option("--key-stdin", "read the key from stdin (mutually exclusive with the global --key flag; a TTY gets a hidden one-line prompt instead)", false)
    .action(async (options: { keyStdin?: boolean }, command: Command) => {
      await authStore(ctxOf(command, { allowMissingKey: true }), options);
    });
  auth
    .command("logout")
    .description("revoke the stored CLI API key and remove it from the state file")
    .action(async (_options: object, command: Command) => {
      await authLogout(ctxOf(command, { allowMissingKey: true }));
    });
  auth
    .command("status")
    .description("is a stored credential present for this server, and does it still authenticate?")
    .action(async (_options: object, command: Command) => {
      await authStatus(ctxOf(command, { allowMissingKey: true }));
    });
  auth
    .command("unlock")
    .description(
      "unlock an encrypted (E2EE) workspace once: derive the account master key from NOTEES_EMAIL + " +
        "NOTEES_PASSWORD, unwrap the workspace key, and cache the master key in the state file — later " +
        "commands need no password until `auth lock`",
    )
    .action(async (_options: object, command: Command) => {
      await authUnlock(ctxOf(command));
    });
  auth
    .command("lock")
    .description("clear the cached master key (the password is required again on the next keyed command)")
    .action(async (_options: object, command: Command) => {
      await authLock(ctxOf(command, { allowMissingKey: true }));
    });
  const authKey = auth.command("key").description("account encryption identity for recipient key wraps");
  authKey
    .command("show")
    .description("print this account's public-key fingerprint, creating its master-wrapped identity when missing")
    .action(async (_options: object, command: Command) => {
      await authEncryptionKey(ctxOf(command));
    });

  const workspace = program.command("workspace").description("shared-workspace membership and X25519 key custody");
  workspace
    .command("members <workspace>")
    .description("list workspace members and their owner/editor/member roles")
    .action(async (reference: string, _options: object, command: Command) => {
      await workspaceMemberList(ctxOf(command), reference);
    });
  workspace
    .command("invite <workspace> <email>")
    .description("seal every workspace epoch key to an account's X25519 public key and add it as a member")
    .addOption(new Option("--role <role>", "member role (member is restricted to granted subtrees)").choices(["editor", "member", "owner"]).default("editor"))
    .action(async (reference: string, email: string, options: { role: WorkspaceRole }, command: Command) => {
      await workspaceInvite(ctxOf(command), reference, email, options.role);
    });
  workspace
    .command("revoke <workspace> <member>")
    .description("remove a member (by email or user id) and rotate the workspace key for the remaining members")
    .action(async (reference: string, member: string, _options: object, command: Command) => {
      await workspaceRevoke(ctxOf(command), reference, member);
    });
  workspace
    .command("rotate <workspace>")
    .description("create the next workspace key epoch and wrap it for every current member")
    .action(async (reference: string, _options: object, command: Command) => {
      await workspaceRotate(ctxOf(command), reference);
    });
  const sharedSpace = workspace.command("share").description("isolated shared-space creation and live mirroring");
  sharedSpace
    .command("create <source> <root>")
    .description("create an independently keyed target, link it, copy assets, and bootstrap the authored subtree")
    .option("--name <name>", "target workspace name")
    .addOption(new Option("--mode <mode>", "mirror direction").choices(["read-write", "read"]).default("read-write"))
    .action(async (source: string, root: string, options: { name?: string; mode: "read" | "read-write" }, command: Command) => {
      await workspaceShareCreate(ctxOf(command), source, root, options);
    });
  sharedSpace
    .command("run <shared-space>")
    .description("acquire the mirror leader lease and run live bidirectional sync (source-only in read mode)")
    .option("--once", "flush recovered work once, release the lease, and exit", false)
    .action(async (id: string, options: { once?: boolean }, command: Command) => {
      await workspaceShareRun(ctxOf(command), id, options);
    });

  const config = program
    .command("config")
    .description("per-profile defaults (default server, default workspace) so bare `notees <cmd>` works without env vars");

  program
    .command("update")
    .description(
      "self-update this install to the newest cli-v* release (the install.sh layout — no-op when already current unless --force; download, checksum-verify, smoke-run, atomic swap; pacman-managed installs update through their manager)",
    )
    .option("--check", "report the current vs latest release and write nothing", false)
    .option("--to <tag>", "update to an exact release tag (cli-vX.Y.Z) instead of the newest")
    .option("-f, --force", "reinstall even when the running version already matches the target release (repairs a tampered install)", false)
    .option("--rollback", "restore the previous bundle from the update backup (<target>.bak, written since cli-v4.7.12); the swap rotates so rolling forward again is the same command", false)
    .action(async (options: { check?: boolean; to?: string; force?: boolean; rollback?: boolean }, command: Command) => {
      await cliUpdate(ctxOf(command), options);
    });
  config
    .command("set <key> <value>")
    .description("store a default for this profile: key is `server` (base URL), `workspace` (name|id), or `default-workspace` (name|id — also sets the shared account flag the web manager reads)")
    .action(async (key: string, value: string, _options: object, command: Command) => {
      const configKey = configKeyOf(key);
      if (configKey === "default-workspace") {
        await configSetDefaultWorkspace(command, value);
        return;
      }
      await configSet(configCtxOf(command), configKey, value);
    });
  config
    .command("get <key>")
    .description("print the stored default for `server`, `workspace`, or `default-workspace` (nothing stored → empty value, exit 0)")
    .action(async (key: string, _options: object, command: Command) => {
      const configKey = configKeyOf(key);
      if (configKey === "default-workspace") {
        await configGetDefaultWorkspace(command);
        return;
      }
      await configGet(configCtxOf(command), configKey);
    });
  config
    .command("list")
    .description("print both stored defaults for this profile")
    .action(async (_options: object, command: Command) => {
      await configList(configCtxOf(command));
    });

  program
    .command("ops [opType]")
    .description("list the operation catalog (or one op's description, example payload, and affected-node shape)")
    .action(async (opType: string | undefined, _options: object, command: Command) => {
      await opsList(ctxOf(command), opType);
    });

  program
    .command("backlinks <id>")
    .description("list backlinks to an object")
    .action(async (id: string, _options: object, command: Command) => {
      await backlinks(ctxOf(command), id);
    });

  const asset = program.command("asset").description("asset operations");
  asset
    .command("add")
    .argument("<path...>", "files and/or directories — a directory adds every regular file in it, recursively")
    .description("upload files (bulk: per-item failures, exit 1; --object attaches every uploaded asset to a node)")
    .option("--object <id>", "attach every uploaded asset to this node")
    .option("--jobs <n>", "upload concurrency 1–32 (default 8)", "8")
    .option("--stop-on-error", "abort the remaining files on the first failure", false)
    .option("--mime <type/subtype>", "declare the uploaded mime explicitly (overrides sniffing + extension fallback; uploads are never refused on type — unknown files ride application/octet-stream)")
    .action(async (paths: string[], options: { object?: string; jobs?: string; stopOnError?: boolean; mime?: string }, command: Command) => {
      await assetAdd(ctxOf(command), paths, options);
    });
  asset
    .command("attach <assetId>")
    .description("link an EXISTING asset to a node (idempotent — re-attach is a state no-op)")
    .requiredOption("--object <id>", "the node to attach the asset to")
    .action(async (assetId: string, options: { object: string }, command: Command) => {
      await assetAttach(ctxOf(command), assetId, options);
    });
  asset
    .command("detach <assetId>")
    .description("detach an asset from a node (removes the node_asset link; the CAS blob and asset metadata survive; works even if the CAS blob is gone)")
    .option("--object <id>", "the node to detach the asset from (required)")
    .action(async (assetId: string, options: { object?: string }, command: Command) => {
      await assetDetach(ctxOf(command), assetId, options);
    });
  asset
    .command("list")
    .description("list workspace assets, newest first (needs the server's asset index route)")
    .option("--object <id>", "only assets attached to this node (client-side filter)")
    .option("--limit <n>", "max assets 1–1000 (server default 100)")
    .action(async (options: { object?: string; limit?: string }, command: Command) => {
      await assetList(ctxOf(command), options);
    });
  asset
    .command("get <id>")
    .description("download an asset")
    .option("--output <path>", "write to a file instead of stdout")
    .action(async (id: string, options: { output?: string }, command: Command) => {
      await assetGet(ctxOf(command), id, options);
    });

  const sync = program.command("sync").description("sync the local store with the relay (push the unpushed backlog, pull catch-up)");
  sync
    .command("status", { isDefault: false })
    .description("open + bootstrap-sync the local store, then report server stats + local cursor watermarks")
    .action(async (_options: object, command: Command) => {
      await syncStatus(ctxOf(command));
    });
  sync.action(async (_options: object, command: Command) => {
    await syncOnce(ctxOf(command));
  });

  program
    .command("serve")
    .description(
      "run the localhost citation bridge for the Word add-in (127.0.0.1 only; search + CSL renders over the local store; runs until Ctrl-C)",
    )
    .option("--port <n>", "port to bind (default 8474; 0 = OS-assigned)", "8474")
    .addOption(
      new Option("--origin <url>", "allowed Word add-in web origin (repeatable); requests carrying an Origin header must match")
        .argParser((value: string, previous: string[] | undefined) => [...(previous ?? []), value]),
    )
    .option("--token-file <path>", "also write the pairing token to this file (mode 0600)")
    .option("--sync-interval <seconds>", "background sync interval, >= 5 (default 60)", "60")
    .option("--styles-dir <dir>", "directory of user-supplied .csl styles (bundled styles always available)")
    .action(async (options: {
      port?: string;
      origin?: string[];
      tokenFile?: string;
      syncInterval?: string;
      stylesDir?: string;
    }, command: Command) => {
      await runServe(ctxOf(command), options);
    });

  const word = program
    .command("word")
    .description("the Word add-in — local gateway: task-pane statics + sideload manifest + same-origin /api proxy to the sync server");
  word
    .command("serve")
    .description(
      "serve the Word add-in on http://localhost:<port> (127.0.0.1 only), render the sideload manifest into the per-user cache dir, and proxy /api/* to the configured sync server with auth injected (the pane holds no server URL or key); runs until Ctrl-C",
    )
    .option("--port <n>", "port to bind (default 8471; env NOTEES_WORD_PORT; 0 = OS-assigned)")
    .option("--restart", "stop a running notees word serve (same cache dir) and start anew")
    .action(async (options: { port?: string; restart?: boolean }, command: Command) => {
      await runWordServe(command, options);
    });

  program
    .command("doctor")
    .description(
      "auth + reachability + version probe (server/workspace/credential resolved flag > env > stored config; reports FAILs instead of usage errors)",
    )
    .action(async (_options: object, command: Command) => {
      await doctor(command);
    });

  program
    .command("shell [script]")
    .description("interactive object-graph shell (Node REPL with helpers; a script file argument or piped stdin runs as a one-shot script)")
    .action(async (script: string | undefined, _options: object, command: Command) => {
      const ctx = ctxOf(command);
      await runShell({
        client: ctx.client,
        openLocal: async () => {
          // The shell OWNS the persistent store across its commands — never
          // an ephemeral projection (S5); it reports acknowledgements through
          // submitOps/submitOp (savedIds/savedCount) — no close-time write
          // barrier here.
          const local = await ctx.local({ persistent: true });
          local.optOutWriteBarrier();
          return local;
        },
        io: ctx.io,
        json: ctx.opts.json === true,
        stdin: ctx.io.stdin,
        ...(script !== undefined ? { scriptFile: script } : {}),
      });
    });

  const mcpCmd = program.command("mcp").description("Model Context Protocol surfaces (agent-facing)");
  mcpCmd
    .command("serve")
    .description(
      "MCP server over stdio (Content-Length framed JSON-RPC; stdout is 100% MCP frames, logs on stderr). " +
        "One workspace session per process with a private per-process store; custody via the CLI key chain. " +
        "Reads verify freshness by default (verifiedAtSeq); every mutating tool accepts dry_run.",
    )
    .action(async (_options: object, command: Command) => {
      const ctx = ctxOf(command);
      await runMcpServer(ctx.client, ctx.statePath);
    });
  const exportCmd = program.command("export").description("export operations");
  exportCmd
    .command("markdown")
    .description("export objects as Markdown (<uuid>.md files + notees-manifest.json)")
    .addOption(new Option("--ids <uuid...>", "export exactly these object ids (no closure)"))
    .option("--linked-to <uuid>", "export the seed plus the pages that transitively link to it")
    .option("--class <id|title>", "export the class's current members (seeds the bundle like --ids)")
    .addOption(
      new Option("--depth <n>", "closure hops beyond the seed's direct referrers (hops = depth + 1; default 3)").default("3"),
    )
    .option("--fixpoint", "expand the closure until no new pages are found", false)
    .option("--output-dir <dir>", "write the bundle into this directory")
    .option("--stdout", "print the concatenated bundle instead of writing files", false)
    .action(
      async (
        options: {
          ids?: string[];
          linkedTo?: string;
          class?: string;
          depth?: string;
          fixpoint?: boolean;
          outputDir?: string;
          stdout?: boolean;
        },
        command: Command,
      ) => {
        await exportMarkdown(ctxOf(command), {
          ...options,
          ...(options.class !== undefined ? { classRef: options.class } : {}),
        });
      },
    );
  exportCmd
    .command("json")
    .description(
      "export objects as a JSON archive (notees-json-archive v1: nodes with contentAst, classIds, properties, child ids, edges)",
    )
    .addOption(new Option("--ids <uuid...>", "export exactly these object ids (no closure)"))
    .option("--linked-to <uuid>", "export the seed plus the pages that transitively link to it")
    .option("--class <id|title>", "export the class's current members (seeds the archive like --ids)")
    .addOption(
      new Option("--depth <n>", "closure hops beyond the seed's direct referrers (hops = depth + 1; default 3)").default("3"),
    )
    .option("--fixpoint", "expand the closure until no new pages are found", false)
    .option("--output <file>", "write the archive to this file instead of stdout")
    .action(
      async (
        options: {
          ids?: string[];
          linkedTo?: string;
          class?: string;
          depth?: string;
          fixpoint?: boolean;
          output?: string;
        },
        command: Command,
      ) => {
        await exportJson(ctxOf(command), {
          ...options,
          ...(options.class !== undefined ? { classRef: options.class } : {}),
        });
      },
    );
  exportCmd
    .command("bibtex")
    .description("export source objects as a BibTeX document (sources only; closure nodes without a source class are skipped)")
    .addOption(new Option("--ids <uuid...>", "export exactly these object ids (no closure)"))
    .option("--linked-to <uuid>", "export the seed plus the pages that transitively link to it")
    .addOption(
      new Option("--depth <n>", "closure hops beyond the seed's direct referrers (hops = depth + 1; default 3)").default("3"),
    )
    .option("--fixpoint", "expand the closure until no new pages are found", false)
    .option("--output <file>", "write the .bib document to this file instead of stdout")
    .action(
      async (
        options: {
          ids?: string[];
          linkedTo?: string;
          depth?: string;
          fixpoint?: boolean;
          output?: string;
        },
        command: Command,
      ) => {
        await exportBibtex(ctxOf(command), options);
      },
    );

  const importCmd = program
    .command("import")
    .description(
      "import operations: an atomic JSON node tree (tree --file tree.json), or bibliographic/reading sources (bibtex / csl-json / zotero-rdf / koreader / logseq-db)",
    );
  importCmd
    .command("tree")
    .description(
      "import a JSON node tree (a node object or array of nodes with nested children) in ONE atomic op transaction; emits JSONL per-node progress on stderr",
    )
    .requiredOption("--file <tree.json>", "the JSON tree file ('-' reads stdin)")
    .option("--parent <id>", "create the tree's roots under this existing node (default: workspace root)")
    .option("--dry-run", "validate the tree and report the plan without writing", false)
    .option("--skip-existing", "reuse nodes whose explicit id already exists instead of failing (idempotent re-runs)", false)
    .action(async (options: { file: string; parent?: string; dryRun?: boolean; skipExisting?: boolean }, command: Command) => {
      const ctx = ctxOf(command);
      const local = await ctx.local();
      await ensureReadFresh(ctx, local);
      const report = await runTreeImport(local, ctx.io, {
        file: options.file,
        ...(options.parent !== undefined ? { parent: options.parent } : {}),
        ...(options.dryRun === true ? { dryRun: true } : {}),
        ...(options.skipExisting === true ? { skipExisting: true } : {}),
      });
      await warnIfPushPending(ctx, local);
      const human = report.nodes
        .map((entry) => `${entry.existing ? "=" : "+"} ${entry.path}  ${entry.id}${entry.existing ? " (existing)" : ""}`)
        .join("\n") + `\n${report.dryRun ? "dry run: " : ""}${report.created} created, ${report.existing} existing\n`;
      emit(ctx, human, report);
    });
  const importOptions = (cmd: Command): Command =>
    cmd
      .option("--dry-run", "plan only: report per-entry actions and planned fills/schemas, write nothing", false)
      .addOption(new Option("--no-create", "match only: skip entries that would create a new source"));
  importOptions(importCmd.command("bibtex <file>"))
    .description(
      "import a .bib file (creators land on the text Authors/Editors properties only — no person nodes; upsert by citekey, adopt @citekey-titled nodes)",
    )
    .action(async (filePath: string, options: SourceImportOptions, command: Command) => {
      await importBibtex(ctxOf(command), filePath, options);
    });
  importOptions(importCmd.command("csl-json <file>"))
    .description("import a CSL-JSON file (top-level array or an object with an items array)")
    .action(async (filePath: string, options: SourceImportOptions, command: Command) => {
      await importCslJson(ctxOf(command), filePath, options);
    });
  importOptions(importCmd.command("zotero-rdf <file>"))
    .description(
      "import a Zotero RDF export as a value-filling upsert (match: citekey → doi → isbn → @citekey title → create; Notees-wins: only properties a matched source does not already hold are filled, gated by the item class's bound field roster; " +
      "dc:subject tags and attachments are counted but never mapped; unkeyed items are skipped and listed)",
    )
    .action(async (filePath: string, options: SourceImportOptions, command: Command) => {
      await importZoteroRdf(ctxOf(command), filePath, options);
    });
  importCmd
    .command("koreader <dir>")
    .description(
      "sync a KOReader docsettings folder (reading state + highlights): find-or-create book sources by title, " +
        "mirror status/last-read onto the workspace's reading-tracker properties when present (skipped with a count otherwise), " +
        "and land highlights as quote blocks under the book (KOReader · marker convention; idempotent — quote text is the upsert identity)",
    )
    .option("--dry-run", "plan only: report what would sync, write nothing", false)
    .action(async (dir: string, options: { dryRun?: boolean }, command: Command) => {
      await importKoreader(ctxOf(command), dir, options);
    });
  importCmd
    .command("logseq-db <file>")
    .description(
      "import a Logseq DB (.sqlite) export — decode the kvs transit store, plan the drift reconcile " +
        "(missing-node creates with preserved uuids, property fills, title conflicts), and report; " +
        "dry-run is the default: nothing is written without --write/--yes",
    )
    .addOption(
      new Option("--strategy <mode>", "title conflicts: notees-wins keeps Notees titles, never writing them (default); newer-wins writes the Logseq title only when its :block/updated-at is strictly newer than the Notees updatedAt")
        .choices(["notees-wins", "newer-wins"])
        .default("notees-wins"),
    )
    .option("--restore-diffs", "also restore differing property values from Logseq (default: fill missing values only — restores clobber Notees values)", false)
    .option("--write", "apply the plan (default is a dry run that prints the full report and writes nothing)", false)
    .option("--yes", "alias for --write (the destructive-confirm convention)", false)
    .option("--dry-run", "plan only, write nothing — the default; mutually exclusive with --write/--yes", false)
    .action(async (filePath: string, options: {
      strategy?: string;
      restoreDiffs?: boolean;
      write?: boolean;
      yes?: boolean;
      dryRun?: boolean;
    }, command: Command) => {
      await importLogseqDb(ctxOf(command), filePath, options);
    });

  const sourceCmd = program.command("source").description("source-library operations");
  for (const gesture of ["mark-read", "resume", "abandon"] as const) {
    sourceCmd
      .command(`${gesture} <id>`)
      .description(
        gesture === "mark-read"
          ? "mark the source read: Estado Consumido + Primera lectura (fill-once) + Última lectura (overwrite)"
          : gesture === "resume"
            ? "mark the source as reading now: Estado Leyendo, clears the abandon date (read dates survive)"
            : "abandon the source: Estado Abandonado + Abandonado el (--reason lands a note block)",
      )
      .option("--reason <text>", "abandon only: the why — lands as a note block under the source", undefined)
      .action(async (id: string, options: { reason?: string }, command: Command) => {
        await sourceReadingGesture(ctxOf(command), id, gesture, options);
      });
  }
  sourceCmd
    .command("fetch-metadata <id>")
    .description(
      "resolve the source's DOI (else its PMID) through the metadata resolver and fill the properties it does not already hold " +
        "(Notees-wins: owner-fixed values survive; the title/class and any authors already present are never rewritten; a field the node's class does not bind never fills)",
    )
    .option("--dry-run", "plan only: report the resolved record and the planned fills, write nothing", false)
    .action(async (id: string, options: { dryRun?: boolean }, command: Command) => {
      await fetchSourceMetadata(ctxOf(command), id, options);
    });
  sourceCmd
    .command("create")
    .description(
      "create a library source from a DOI: resolve the metadata through the server's resolver, generate the citekey, write the node + properties through the op log. " +
        "Idempotent — a DOI already on a source reports that node instead of duplicating (--update-existing fills the missing properties Notees-wins; --create-anyway writes a new node; an interactive TTY asks y/N)",
    )
    .option("--doi <doi>", "the DOI (bare 10.…/… or a doi.org URL)")
    .option("--doi-list <file>", "a file with one DOI per line (# comments and blank lines skipped) — batch mode")
    .option("--batch", "read a JSON array of { doi, parent? } from stdin — batch mode", false)
    .option("--parent <id>", "create under this node (default: the workspace root)")
    .option("--update-existing", "on an existing DOI, fill the properties the node does not already hold (Notees-wins) instead of skipping", false)
    .option("--create-anyway", "on an existing DOI, create a new node anyway", false)
    .option("--dry-run", "print the plan (resolved record, create-vs-existing, citekey, fills) and write nothing", false)
    .option("--yes", "answer yes to the interactive duplicate prompt (fill the existing source)", false)
    .option("--jobs <n>", "batch only: concurrent workers, 1-32", "8")
    .option("--stop-on-error", "batch only: stop at the first failure", false)
    .action(async (options: {
      doi?: string;
      doiList?: string;
      batch?: boolean;
      parent?: string;
      dryRun?: boolean;
      yes?: boolean;
      updateExisting?: boolean;
      createAnyway?: boolean;
      jobs?: string;
      stopOnError?: boolean;
    }, command: Command) => {
      await sourceCreate(ctxOf(command), options);
    });

  // `notees help` replaces commander's built-in help command (addHelpCommand
  // off): no argument prints the grouped overview; a command path delegates
  // to the target's own --help renderer, so the help strings have a single
  // source of truth. It resolves nothing — no server, no credential — so it
  // works offline like `notees config`.
  program.addHelpCommand(false);
  program
    .command("help [commandPath...]")
    .description("command overview (no argument), or the full --help text for one command: `notees help object merge`")
    .action((commandPath: string[], _options: object, command: Command) => {
      const root = rootOf(command);
      const io = (root.getOptionValue("__io") as CliIo | undefined) ?? defaultIo;
      if (commandPath.length === 0) {
        io.stdout.write(renderCommandOverview(root));
        return;
      }
      let current: Command = root;
      for (const part of commandPath) {
        const next = current.commands.find((candidate) => candidate.name() === part);
        if (next === undefined) {
          throw new CliError(
            EXIT.usage,
            `unknown command "${commandPath.join(" ")}" — \`notees help\` lists every command`,
          );
        }
        current = next;
      }
      const text = current.helpInformation();
      io.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    });

  return program;
}

export type CliErrorType = "usage" | "auth" | "conflict" | "network" | "domain" | "local" | "internal";

function classifyError(exitCode: number, error: unknown): { type: CliErrorType; code?: string } {
  const wireCode = (error as { details?: { code?: unknown } } | null)?.details?.code;
  const code = typeof wireCode === "string" ? wireCode : undefined;
  if (exitCode === EXIT.usage) return { type: "usage", ...(code !== undefined ? { code } : {}) };
  if (exitCode === EXIT.auth) return { type: "auth", ...(code !== undefined ? { code } : {}) };
  if (exitCode === EXIT.conflict) return { type: "conflict", ...(code !== undefined ? { code } : {}) };
  if (exitCode === EXIT.network) return { type: "network", ...(code !== undefined ? { code } : {}) };
  if (error instanceof CliError) return { type: "domain", ...(code !== undefined ? { code } : {}) };
  const sysCode = (error as { code?: unknown } | null)?.code;
  if (
    (error instanceof Error && error.message.includes("NODE_MODULE_VERSION")) ||
    (typeof sysCode === "string" && (/^E[A-Z]+$/.test(sysCode) || sysCode.startsWith("SQLITE_")))
  ) {
    return { type: "local", ...(typeof sysCode === "string" ? { code: sysCode } : {}) };
  }
  return { type: "internal" };
}

/** Parse and run argv (user-style, without node/script prefix); resolves to the process exit code. */
/** How often a command prods the release index for the update notice. */
const RELEASE_NOTICE_INTERVAL_MS = 24 * 3_600_000;

/**
 * Fire-and-forget update notice: when the release index names a version newer
 * than the running one, say so ON STDERR at most once a day (a sidecar file
 * beside the state file holds the timestamp — the state file itself is never
 * touched). Never touches stdout, never blocks the command, never fails it:
 * any error is swallowed. Skipped entirely under test runners.
 */
export async function maybeNotifyUpdate(io: CliIo): Promise<void> {
  try {
    if (process.env.VITEST !== undefined || process.env.NOTEES_DISABLE_UPDATE_NOTICE === "1") return;
    const statePath = defaultStatePath();
    const stampPath = `${statePath}.release-check`;
    try {
      const last = Number(readFileSync(stampPath, "utf8").trim());
      if (Number.isFinite(last) && Date.now() - last < RELEASE_NOTICE_INTERVAL_MS) return;
    } catch {
      // no stamp yet — proceed
    }
    const index = await fetchReleaseIndex(fetch);
    try {
      writeFileSync(stampPath, String(Date.now()));
    } catch {
      // unwritable stamp — the notice just runs again next time
    }
    const stable = index?.components.cli.stable ?? null;
    if (stable !== null && isVersionGreater(stable.version, CLI_VERSION)) {
      io.stderr.write(`note: cli-v${stable.version} is available — run \`notees update\` to install it\n`);
    }
  } catch {
    // advisory only
  }
}

export async function run(argv: string[], io: CliIo = defaultIo): Promise<number> {
  const program = buildProgram();
  let wroteStdout = false;
  const trackedIo: CliIo = {
    ...io,
    stdout: {
      write: (chunk: string) => {
        wroteStdout = true;
        return io.stdout.write(chunk);
      },
    },
  };
  program.setOptionValue("__io", trackedIo);
  const machineErrors = argv.includes("--json") || io.isTty !== true;
  const reportError = (exitCode: number, message: string, error: unknown, details?: unknown): void => {
    const { type, code } = classifyError(exitCode, error);
    if (machineErrors && !wroteStdout) {
      trackedIo.stdout.write(
        `${JSON.stringify({ error: { type, ...(code !== undefined ? { code } : {}), message, exitCode, ...(details !== undefined ? { details } : {}) } }, null, 2)}\n`,
      );
    }
    io.stderr.write(`notees: ${message}\n`);
  };

  try {
    await program.parseAsync(argv, { from: "user" });
    void maybeNotifyUpdate(trackedIo);
    return EXIT.ok;
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) return EXIT.ok; // --help / --version
      const message = error.message.length > 0 ? error.message : "invalid usage";
      reportError(EXIT.usage, message, new CliError(EXIT.usage, message));
      return EXIT.usage;
    }
    if (error instanceof CliError) {
      reportError(error.exitCode, error.message, error, error.details);
      return error.exitCode;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("NODE_MODULE_VERSION")) {
      // The native store module was built for a different Node ABI (a global
      // install rebuilt under another node) — name the remedy instead of
      // dumping the raw loader stack.
      const remedy =
        `better-sqlite3 was built for a different Node.js ABI — rebuild it under node ${process.version} ` +
        "(reinstall the CLI, or run npm rebuild better-sqlite3 in its install dir); `notees doctor` checks this";
      reportError(EXIT.domain, remedy, error);
      return EXIT.domain;
    }
    reportError(EXIT.domain, `internal error: ${message}`, error);
    return EXIT.domain;
  }
}

// Direct-execution guard: only run() when this file is the entry. argv[1] is
// the path as invoked — which may be a symlink (install.sh links
// `notees -> notees.mjs`, packages link /usr/bin/<name>) while import.meta.url
// carries the resolved realpath, so compare both spellings; a plain equality
// check silently no-ops when invoked through a symlink.
const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const asGiven = pathToFileURL(entry).href;
  let resolved = asGiven;
  try {
    resolved = pathToFileURL(realpathSync(entry)).href;
  } catch {
    // Unresolvable entry: keep the as-given spelling.
  }
  return import.meta.url === asGiven || import.meta.url === resolved;
})();
if (invokedDirectly) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`notees: fatal: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = EXIT.domain;
    });
}
