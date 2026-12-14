/**
 * consoleLang — the scripting console's command grammar, pure parse.
 *
 * One line in, one plan out. The console is the in-app twin of the CLI's
 * batch gestures: a read is the query language's compact text form, and a
 * write is one verb + one argument + a `where <query>` subject selector.
 * Writes are DRY RUNS unless they carry `--yes` — the CLI's dry-run-first
 * discipline as syntax, so a mistyped subject set can never fire blind.
 *
 *   class:Book prop:year:>2010        run a query, list the hits
 *   find class:Book                   the same, explicit
 *   open Dune                         open a page by name or id
 *   assign Fiction where class:Book   plan: add the class to the query's set
 *   unassign Fiction where prop:genre --yes   apply it (one undo entry)
 *   tag Favorites where class:Book
 *   move to Shelf where class:Book
 *   set year=1985 where name:Dune     set a property (value coerced by type)
 *   help                              the command list
 *
 * The `where` separator is a word-boundary match, case-insensitive; the
 * argument before it may be quoted ("My Class"). Everything after `where`
 * is the DSL verbatim (the DSL has its own grammar — parse errors surface
 * at run time with the query language's own message).
 */

export type ConsolePlan =
  | { kind: "help" }
  | { kind: "query"; dsl: string }
  | { kind: "open"; target: string }
  | { kind: "assign"; className: string; dsl: string; yes: boolean }
  | { kind: "unassign"; className: string; dsl: string; yes: boolean }
  | { kind: "tag"; tagName: string; dsl: string; yes: boolean }
  | { kind: "move"; parentTitle: string; dsl: string; yes: boolean }
  | { kind: "set"; propName: string; rawValue: string; dsl: string; yes: boolean };

/** The write plans share one shape; the executor switches on the kind. */
export interface ConsoleWritePlan {
  kind: "assign" | "unassign" | "tag" | "move" | "set";
  dsl: string;
  yes: boolean;
  /** Class title / tag title / destination title / property name. */
  argument: string;
  /** The set verb's literal value (only kind "set"). */
  rawValue?: string;
}

export function isWritePlan(plan: ConsolePlan): plan is ConsolePlan & { kind: ConsoleWritePlan["kind"] } {
  return plan.kind === "assign" || plan.kind === "unassign" || plan.kind === "tag" || plan.kind === "move" || plan.kind === "set";
}

/** Syntax error: the line is not any known command shape. */
export class ConsoleSyntaxError extends Error {}

/** Strip one layer of matching quotes, when present. */
function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseConsoleLine(raw: string): ConsolePlan {
  let line = raw.trim();
  if (line === "") throw new ConsoleSyntaxError("type a command — help lists them");

  let yes = false;
  if (/\s(--yes|-y)$/i.test(line)) {
    yes = true;
    line = line.replace(/\s(--yes|-y)$/i, "").trim();
  }

  if (/^help$/i.test(line)) return { kind: "help" };

  // The write verbs need a subject selector; split the head from the DSL at
  // a word-boundary "where" (end-of-line counts — a dangling where is a
  // syntax error, not part of the argument). Reads don't use it — a "where"
  // inside a bare query would have been claimed here, which is the
  // documented console grammar, not the DSL's.
  const whereMatch = /\s+where(?:\s+|$)/i.exec(line);
  const head = whereMatch === null ? line : line.slice(0, whereMatch.index).trim();
  const dsl = whereMatch === null ? "" : line.slice(whereMatch.index + whereMatch[0].length).trim();

  if (whereMatch !== null) {
    if (dsl === "") throw new ConsoleSyntaxError("expected a query after where");
    const assignMatch = /^assign\s+(.+)$/i.exec(head);
    if (assignMatch !== null) {
      return { kind: "assign", className: unquote(assignMatch[1]!), dsl, yes };
    }
    const unassignMatch = /^unassign\s+(.+)$/i.exec(head);
    if (unassignMatch !== null) {
      return { kind: "unassign", className: unquote(unassignMatch[1]!), dsl, yes };
    }
    const tagMatch = /^tag\s+(.+)$/i.exec(head);
    if (tagMatch !== null) {
      return { kind: "tag", tagName: unquote(tagMatch[1]!), dsl, yes };
    }
    const moveMatch = /^move\s+to\s+(.+)$/i.exec(head);
    if (moveMatch !== null) {
      return { kind: "move", parentTitle: unquote(moveMatch[1]!), dsl, yes };
    }
    const setMatch = /^set\s+([^=\s]+)\s*=\s*(.+)$/i.exec(head);
    if (setMatch !== null) {
      return {
        kind: "set",
        propName: unquote(setMatch[1]!),
        rawValue: unquote(setMatch[2]!),
        dsl,
        yes,
      };
    }
    throw new ConsoleSyntaxError(
      `unknown write verb — expected assign/unassign/tag/move to/set, got "${head}"`,
    );
  }

  const openMatch = /^open\s+(.+)$/i.exec(line);
  if (openMatch !== null) return { kind: "open", target: unquote(openMatch[1]!) };

  const findMatch = /^find\s+(.+)$/i.exec(line);
  if (findMatch !== null) return { kind: "query", dsl: findMatch[1]!.trim() };

  // A bare line IS a query — the console's read idiom.
  return { kind: "query", dsl: line };
}

/** The help text — one line per command, printed by the help plan. */
export const CONSOLE_HELP_LINES: readonly string[] = [
  "class:Book prop:year:>2010   run a query (any query-language text)",
  "find class:Book              the same, explicit",
  "open Dune                    open a page by name or id",
  "assign Fiction where class:Book           plan a batch class assign",
  "unassign Fiction where class:Book --yes   apply it (one undo entry)",
  "tag Favorites where class:Book",
  "move to Shelf where class:Book",
  "set year=1985 where name:Dune             set a property (value typed by schema)",
  "help                         this list",
  "Writes are dry runs until you add --yes; the plan prints the affected nodes first.",
];
