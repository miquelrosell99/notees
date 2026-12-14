/**
 * consoleLang tests — the console command grammar, pure parse:
 *
 *  - reads: bare DSL, explicit find, open; help;
 *  - writes: assign/unassign/tag/move/set with a where-clause, quoted
 *    arguments, and the --yes flag;
 *  - the dry-run default (no --yes ⇒ yes: false) and the syntax errors
 *    (empty line, where without a query, unknown verb).
 */

import { describe, expect, it } from "vitest";

import {
  ConsoleSyntaxError,
  parseConsoleLine,
} from "../src/features/console/consoleLang.js";

describe("consoleLang reads", () => {
  it("a bare line is a query; find is the explicit form", () => {
    expect(parseConsoleLine("class:Book prop:year:>2010")).toEqual({
      kind: "query",
      dsl: "class:Book prop:year:>2010",
    });
    expect(parseConsoleLine("find class:Book")).toEqual({ kind: "query", dsl: "class:Book" });
  });

  it("open resolves a name or id target", () => {
    expect(parseConsoleLine("open Dune")).toEqual({ kind: "open", target: "Dune" });
    expect(parseConsoleLine('open "Dune Messiah"')).toEqual({
      kind: "open",
      target: "Dune Messiah",
    });
  });

  it("help is its own plan and case-insensitive", () => {
    expect(parseConsoleLine("help")).toEqual({ kind: "help" });
    expect(parseConsoleLine("HELP")).toEqual({ kind: "help" });
  });
});

describe("consoleLang writes", () => {
  it("assign/unassign/tag take one argument plus the where query; writes default to dry run", () => {
    expect(parseConsoleLine("assign Fiction where class:Book")).toEqual({
      kind: "assign",
      className: "Fiction",
      dsl: "class:Book",
      yes: false,
    });
    expect(parseConsoleLine('unassign "My Class" where class:Book')).toEqual({
      kind: "unassign",
      className: "My Class",
      dsl: "class:Book",
      yes: false,
    });
    expect(parseConsoleLine("tag Favorites where class:Book")).toEqual({
      kind: "tag",
      tagName: "Favorites",
      dsl: "class:Book",
      yes: false,
    });
  });

  it("move to and set carry their argument shapes", () => {
    expect(parseConsoleLine("move to Shelf where class:Book")).toEqual({
      kind: "move",
      parentTitle: "Shelf",
      dsl: "class:Book",
      yes: false,
    });
    expect(parseConsoleLine("set year=1985 where name:Dune")).toEqual({
      kind: "set",
      propName: "year",
      rawValue: "1985",
      dsl: "name:Dune",
      yes: false,
    });
  });

  it("--yes (or -y) arms the apply", () => {
    expect(parseConsoleLine("assign Fiction where class:Book --yes")).toEqual(
      expect.objectContaining({ yes: true }),
    );
    expect(parseConsoleLine("assign Fiction where class:Book -y")).toEqual(
      expect.objectContaining({ yes: true }),
    );
  });
});

describe("consoleLang syntax errors", () => {
  it("empty lines, dangling where, and unknown verbs fail loud", () => {
    expect(() => parseConsoleLine("")).toThrow(ConsoleSyntaxError);
    expect(() => parseConsoleLine("   ")).toThrow(ConsoleSyntaxError);
    expect(() => parseConsoleLine("assign Fiction where")).toThrow(ConsoleSyntaxError);
    expect(() => parseConsoleLine("delete Fiction where class:Book")).toThrow(ConsoleSyntaxError);
  });
});
