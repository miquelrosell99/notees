/**
 * consoleExecute — runs console plans against the workspace client.
 *
 * Reads execute the query language over the local store (the palette's `?`
 * mode seam — parseQueryLanguage + runQueryAst, workspace name resolvers).
 * Writes share the batch model's contract: the subject set is the query's
 * result set MINUS the never-batch-written platform structure (classes,
 * deterministic date-chain nodes), the plan prints the affected nodes
 * before anything fires, and `--yes` applies the ops through the client's
 * batch primitive as ONE undo-journal entry. The set verb coerces its value
 * by the property schema's type (number/boolean/select by option label,
 * everything else verbatim) — text is the honest input form.
 */

import { parseQueryLanguage } from "@notees/query";

import type { AnyClient } from "../../ui/app/clients.js";
import { isDatePageNode, titleOf } from "../../ui/dateDisplay.js";
import type { ClientPropertySchema } from "../../core/workspace-client/types.js";
import { buildBatchOps } from "../palette-batch/batchModel.js";
import { parseResolversFor } from "../query-dsl/dslResolvers.js";
import {
  CONSOLE_HELP_LINES,
  ConsoleSyntaxError,
  parseConsoleLine,
  type ConsolePlan,
} from "./consoleLang.js";

/** One rendered output line (plain text; the page styles it). */
export interface ConsoleOutput {
  /** "in" = the echoed command, "out" = result text, "error" = red line. */
  tone: "in" | "out" | "error";
  text: string;
}

export interface ConsoleRunResult {
  lines: ConsoleOutput[];
  /** The open plan's resolution — the page navigates when non-null. */
  openNodeId: string | null;
}

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUERY_LIST_LIMIT = 20;
const PLAN_LIST_LIMIT = 10;

/** The console's write verbs map onto the batch model's op builders. */
const BATCH_VERB_BY_CONSOLE_KIND = {
  assign: "assign-class",
  unassign: "unassign-class",
  tag: "add-tag",
  move: "move-to",
} as const;

/** The write plans' op builder rides the batch model's primitive. */
function opsForWrite(
  plan: Extract<ConsolePlan, { kind: "assign" | "unassign" | "tag" | "move" }>,
  nodeIds: readonly string[],
  argumentId: string,
) {
  return buildBatchOps(BATCH_VERB_BY_CONSOLE_KIND[plan.kind], nodeIds, argumentId);
}

function titleOfId(client: AnyClient, id: string): string {
  return titleOf(client, id) || "Untitled";
}

/** Run the DSL and return the writable subject set (platform structure out). */
async function subjectIdsFor(client: AnyClient, dsl: string): Promise<string[]> {
  const ast = parseQueryLanguage(dsl, { resolvers: parseResolversFor(client) });
  const result = await Promise.resolve(client.runQueryAst(ast));
  return result.ids.filter((id) => {
    const node = client.getNode(id);
    if (node === undefined || node.isClass) return false;
    if (isDatePageNode(node)) return false;
    return true;
  });
}

/** Resolve a display title (or a bare uuid) to a node id. */
function resolveNodeRef(client: AnyClient, ref: string): string | null {
  if (UUID_LIKE.test(ref)) return ref;
  return client.resolveNodeByName(ref) ?? null;
}

/** Coerce the set verb's raw text by the schema's type (fail loud). */
export function coercePropertyValue(schema: ClientPropertySchema, raw: string): unknown {
  switch (schema.type) {
    case "number":
    case "integer": {
      const value = Number(raw);
      if (Number.isNaN(value)) {
        throw new ConsoleSyntaxError(`"${raw}" is not a number for property "${schema.name}"`);
      }
      return value;
    }
    case "boolean":
      if (/^true$/i.test(raw)) return true;
      if (/^false$/i.test(raw)) return false;
      throw new ConsoleSyntaxError(`"${raw}" is not true/false for property "${schema.name}"`);
    case "select":
    case "multi_select": {
      const option = (schema.options ?? []).find(
        (entry) => entry.id === raw || entry.label.toLowerCase() === raw.toLowerCase(),
      );
      if (option === undefined) {
        throw new ConsoleSyntaxError(
          `"${raw}" is not an option of "${schema.name}" (${(schema.options ?? [])
            .map((entry) => entry.label)
            .join(", ")})`,
        );
      }
      return schema.type === "multi_select" ? [option.id] : option.id;
    }
    default:
      return raw;
  }
}

/** Run one console line; never throws — errors ride the output lines. */
export async function runConsoleLine(
  client: AnyClient,
  raw: string,
): Promise<ConsoleRunResult> {
  const lines: ConsoleOutput[] = [{ tone: "in", text: raw.trim() }];
  const push = (text: string, tone: ConsoleOutput["tone"] = "out") => lines.push({ tone, text });
  try {
    const plan = parseConsoleLine(raw);
    switch (plan.kind) {
      case "help":
        for (const line of CONSOLE_HELP_LINES) push(line);
        return { lines, openNodeId: null };
      case "query": {
        const ast = parseQueryLanguage(plan.dsl, { resolvers: parseResolversFor(client) });
        const result = await Promise.resolve(client.runQueryAst(ast));
        push(`${result.ids.length} result${result.ids.length === 1 ? "" : "s"}`);
        for (const id of result.ids.slice(0, QUERY_LIST_LIMIT)) {
          push(`• ${titleOfId(client, id)} (${id.slice(0, 8)})`);
        }
        if (result.ids.length > QUERY_LIST_LIMIT) {
          push(`…and ${result.ids.length - QUERY_LIST_LIMIT} more`);
        }
        return { lines, openNodeId: null };
      }
      case "open": {
        const id = resolveNodeRef(client, plan.target);
        if (id === null) {
          push(`no node named "${plan.target}"`, "error");
          return { lines, openNodeId: null };
        }
        return { lines, openNodeId: id };
      }
      case "assign":
      case "unassign":
      case "tag":
      case "move":
      case "set":
        await runWrite(client, plan, push);
        return { lines, openNodeId: null };
    }
  } catch (error) {
    push(error instanceof Error ? error.message : String(error), "error");
    return { lines, openNodeId: null };
  }
}

async function runWrite(
  client: AnyClient,
  plan: Extract<ConsolePlan, { kind: "assign" | "unassign" | "tag" | "move" | "set" }>,
  push: (text: string, tone?: ConsoleOutput["tone"]) => void,
): Promise<void> {
  const subjectIds = await subjectIdsFor(client, plan.dsl);
  if (subjectIds.length === 0) {
    push("the query's set is empty (or only platform structure) — nothing to do");
    return;
  }

  let argumentId: string;
  let argumentLabel: string;
  let value: unknown;
  if (plan.kind === "set") {
    const schema = client
      .listPropertySchemas()
      .find((entry) => entry.name.toLowerCase() === plan.propName.toLowerCase());
    if (schema === undefined) {
      throw new ConsoleSyntaxError(`no property named "${plan.propName}"`);
    }
    argumentId = schema.id;
    argumentLabel = schema.name;
    value = coercePropertyValue(schema, plan.rawValue);
  } else {
    const ref =
      plan.kind === "assign" || plan.kind === "unassign"
        ? plan.className
        : plan.kind === "tag"
          ? plan.tagName
          : plan.parentTitle;
    const resolved = resolveWriteTarget(client, plan.kind, ref);
    if (resolved === null) {
      throw new ConsoleSyntaxError(`no ${plan.kind === "move" ? "page" : "class or page"} named "${ref}"`);
    }
    argumentId = resolved.id;
    argumentLabel = resolved.label;
    if (plan.kind === "move") {
      // Moving a node under itself fails loud at the store; the plan filters
      // the degenerate case instead (the rest of the set still applies).
      const filtered = subjectIds.filter((id) => id !== argumentId);
      if (filtered.length === 0) {
        push("the destination is the whole subject set — nothing to do");
        return;
      }
      return finishWrite(client, plan, filtered, argumentId, argumentLabel, undefined, push);
    }
  }
  return finishWrite(client, plan, subjectIds, argumentId, argumentLabel, value, push);
}

function resolveWriteTarget(
  client: AnyClient,
  kind: "assign" | "unassign" | "tag" | "move",
  ref: string,
): { id: string; label: string } | null {
  if (kind === "assign" || kind === "unassign") {
    const klass = client
      .listClasses()
      .find((cls) => (titleOf(client, cls.id) || "").toLowerCase() === ref.toLowerCase());
    return klass !== undefined ? { id: klass.id, label: titleOf(client, klass.id) || ref } : null;
  }
  const id = resolveNodeRef(client, ref);
  return id !== null ? { id, label: titleOfId(client, id) } : null;
}

async function finishWrite(
  client: AnyClient,
  plan: Extract<ConsolePlan, { kind: "assign" | "unassign" | "tag" | "move" | "set" }>,
  subjectIds: string[],
  argumentId: string,
  argumentLabel: string,
  value: unknown,
  push: (text: string, tone?: ConsoleOutput["tone"]) => void,
): Promise<void> {
  const verb =
    plan.kind === "assign"
      ? `assign «${argumentLabel}» to`
      : plan.kind === "unassign"
        ? `remove «${argumentLabel}» from`
        : plan.kind === "tag"
          ? `add tag «${argumentLabel}» to`
          : plan.kind === "move"
            ? `move under «${argumentLabel}»`
            : `set ${argumentLabel}=${String(value)} on`;
  push(`Plan: ${verb} ${subjectIds.length} node${subjectIds.length === 1 ? "" : "s"}`);
  for (const id of subjectIds.slice(0, PLAN_LIST_LIMIT)) {
    push(`• ${titleOfId(client, id)}`);
  }
  if (subjectIds.length > PLAN_LIST_LIMIT) {
    push(`…and ${subjectIds.length - PLAN_LIST_LIMIT} more`);
  }
  if (!plan.yes) {
    push("dry run — re-run with --yes to apply (one undo entry)");
    return;
  }
  const ops =
    plan.kind === "set"
      ? subjectIds.map((id) => ({
          kind: "setProperty" as const,
          objectId: id,
          propertySchemaId: argumentId,
          value,
          idx: 0,
        }))
      : opsForWrite(
          plan as Extract<ConsolePlan, { kind: "assign" | "unassign" | "tag" | "move" }>,
          subjectIds,
          argumentId,
        );
  const verbLabel =
    plan.kind === "assign"
      ? "assign class"
      : plan.kind === "unassign"
        ? "remove class"
        : plan.kind === "tag"
          ? "add tag"
          : plan.kind === "move"
            ? "move pages"
            : `set ${argumentLabel}`;
  await client.applyOps(ops, { verb: verbLabel });
  push(`Applied to ${subjectIds.length} node${subjectIds.length === 1 ? "" : "s"} — one undo entry.`);
}
