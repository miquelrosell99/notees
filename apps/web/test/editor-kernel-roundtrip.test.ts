/**
 * Editor kernel characterization — the golden token round trips the block
 * editor's behavior-preservation contract rides (slice 0 of the editor
 * kernel extraction).
 *
 * Three pinned surfaces, all pure:
 *
 * 1. prose ⇄ contentAst: `proseFromAst` golden projections over a token
 *    corpus (text/marks/hard_break/mention/class chip/typed_link/math/quote/
 *    prose-less tokens), and the identity round trip — applying a block's
 *    own prose back over its stream returns the stream UNTOUCHED (reference
 *    equality: the flush's skip path never rewrites a block it did not
 *    change).
 * 2. Structural edits: `applyTextEdit` splices (mark inheritance at run
 *    boundaries, mention cover-flatten, chip atomicity) and `spliceTokens`
 *    boundary trims (atomic tokens never cut).
 * 3. Mark commands: apply/remove over prose ranges split and re-merge runs
 *    exactly; `marksOnRange` reports the shared set.
 *
 * Every expectation here records SHIPPED behavior — a red test after a
 * refactor means the refactor changed the contract, not the test.
 */

import { describe, expect, it } from "vitest";

import { applyTextEdit, spliceTokens } from "../src/editor/edit-apply.js";
import { computeCandidateSpans, withCandidateSpans } from "../src/editor/capture.js";
import { applyMarkToRange, marksOnRange, removeMarkFromRange } from "../src/editor/marks.js";
import { proseFromAst, proseSpans } from "../src/editor/prose.js";

const NODE_A = "0192b000-0000-7000-8000-0000000000a1";
const NODE_B = "0192b000-0000-7000-8000-0000000000b2";
const CLASS_TASK = "0192b000-0000-7000-8000-0000000000c3";

const resolveClassName = (classId: string): string =>
  classId === CLASS_TASK ? "task" : "";
const resolveMentionName = (targetId: string): string | null =>
  targetId === NODE_A ? "Alpha Page" : targetId === NODE_B ? "Beta Block" : null;

interface CorpusEntry {
  name: string;
  ast: readonly unknown[];
  prose: string;
}

/** The golden corpus: every token kind the editor's projection knows. */
const CORPUS: CorpusEntry[] = [
  { name: "empty stream", ast: [], prose: "" },
  { name: "single plain run", ast: [{ type: "text", text: "hello" }], prose: "hello" },
  {
    name: "marked runs concatenate",
    ast: [
      { type: "text", text: "bold", marks: ["bold"] },
      { type: "text", text: " plain" },
    ],
    prose: "bold plain",
  },
  {
    name: "adjacent same-mark runs concatenate",
    ast: [
      { type: "text", text: "one ", marks: ["italic"] },
      { type: "text", text: "two", marks: ["italic"] },
    ],
    prose: "one two",
  },
  {
    name: "hard breaks project to newlines",
    ast: [{ type: "text", text: "a" }, { type: "hard_break" }, { type: "text", text: "b" }],
    prose: "a\nb",
  },
  {
    name: "leading and trailing breaks",
    ast: [{ type: "hard_break" }, { type: "text", text: "x" }, { type: "hard_break" }],
    prose: "\nx\n",
  },
  {
    name: "mention resolves its target's current title",
    ast: [{ type: "text", text: "see " }, { type: "mention", targetNodeId: NODE_A }],
    prose: "see Alpha Page",
  },
  {
    name: "mention customLabel wins over the resolved title",
    ast: [{ type: "mention", targetNodeId: NODE_A, customLabel: "the alpha" }],
    prose: "the alpha",
  },
  {
    name: "broken-target mention shows the raw id (never silent retargeting)",
    ast: [{ type: "mention", targetNodeId: NODE_B.slice(0, -2) + "zz" }],
    prose: NODE_B.slice(0, -2) + "zz",
  },
  {
    name: "class chip resolves the class display name",
    ast: [{ type: "text", text: "a " }, { type: "class_link", classId: CLASS_TASK }],
    prose: "a task",
  },
  {
    name: "chip displayText override wins",
    ast: [{ type: "class_link", classId: CLASS_TASK, displayText: "todo" }],
    prose: "todo",
  },
  {
    name: "typed_link counts its captured text",
    ast: [{ type: "text", text: "the quick fox", marks: [{ type: "verb", verb: "inspired", metadata: {} }] }],
    prose: "the quick fox",
  },
  {
    name: "math counts its expression",
    ast: [{ type: "math", expression: "x^2 + y" }],
    prose: "x^2 + y",
  },
  {
    name: "quote children flatten inline",
    ast: [
      {
        type: "quote",
        children: [
          { type: "text", text: "quoted " },
          { type: "mention", targetNodeId: NODE_A },
          { type: "hard_break" },
          { type: "text", text: "tail" },
        ],
      },
    ],
    prose: "quoted Alpha Page\ntail",
  },
  {
    name: "prose-less tokens contribute nothing",
    ast: [
      { type: "text", text: "before" },
      { type: "asset_ref", assetId: "0192b000-0000-7000-8000-0000000000d4" },
      { type: "query", queryAst: {} },
      { type: "text", text: " after" },
    ],
    prose: "before after",
  },
  {
    name: "kitchen sink",
    ast: [
      { type: "text", text: "Meet " },
      { type: "mention", targetNodeId: NODE_A },
      { type: "text", text: " about " },
      { type: "class_link", classId: CLASS_TASK },
      { type: "hard_break" },
      { type: "text", text: "deadline", marks: [{ type: "verb", verb: { propertySchemaId: "0192b000-0000-7000-8000-0000000000e5" }, metadata: { locator: "p. 3" } }] },
    ],
    prose: "Meet Alpha Page about task\ndeadline",
  },
];

describe("proseFromAst golden projections", () => {
  for (const entry of CORPUS) {
    it(entry.name, () => {
      expect(proseFromAst(entry.ast, resolveClassName, resolveMentionName)).toBe(entry.prose);
    });
  }

  it("without resolvers, label-less mentions and chips are prose-invisible", () => {
    const ast = [
      { type: "text", text: "a" },
      { type: "mention", targetNodeId: NODE_A },
      { type: "class_link", classId: CLASS_TASK },
      { type: "text", text: "b" },
    ];
    expect(proseFromAst(ast)).toBe("ab");
    // A chip's own displayText still counts (it is stored, not resolved).
    expect(proseFromAst([{ type: "class_link", classId: CLASS_TASK, displayText: "todo" }])).toBe("todo");
  });
});

describe("identity round trip: a block's own prose reapplied leaves the stream untouched", () => {
  for (const entry of CORPUS) {
    it(entry.name, () => {
      const next = applyTextEdit(entry.ast, entry.prose, resolveClassName, resolveMentionName);
      // Reference equality — the flush's draft-equals-prose guard and the
      // structural apply's no-change path never rebuild an untouched stream.
      expect(next).toBe(entry.ast);
    });
  }
});

describe("proseSpans offsets", () => {
  it("spans cover every top-level token with cumulative offsets", () => {
    const ast = [
      { type: "text", text: "ab" },
      { type: "mention", targetNodeId: NODE_A },
      { type: "hard_break" },
      { type: "class_link", classId: CLASS_TASK },
    ];
    expect(proseSpans(ast, resolveClassName, resolveMentionName)).toEqual([
      { tokenIndex: 0, start: 0, end: 2 },
      { tokenIndex: 1, start: 2, end: 2 + "Alpha Page".length },
      { tokenIndex: 2, start: 12, end: 13 },
      { tokenIndex: 3, start: 13, end: 13 + "task".length },
    ]);
  });

  it("prose-less tokens get zero-length spans at the running offset", () => {
    const ast = [
      { type: "text", text: "ab" },
      { type: "asset_ref", assetId: "x" },
      { type: "text", text: "cd" },
    ];
    expect(proseSpans(ast)).toEqual([
      { tokenIndex: 0, start: 0, end: 2 },
      { tokenIndex: 1, start: 2, end: 2 },
      { tokenIndex: 2, start: 2, end: 4 },
    ]);
  });
});

describe("applyTextEdit structural splices", () => {
  it("typing inside a marked run keeps the marks", () => {
    const ast = [{ type: "text", text: "hello world", marks: ["bold"] }];
    expect(applyTextEdit(ast, "hello brave world")).toEqual([
      { type: "text", text: "hello brave world", marks: ["bold"] },
    ]);
  });

  it("typing at the end of a bold run stays bold (contentEditable behavior)", () => {
    const ast = [{ type: "text", text: "bold", marks: ["bold"] }];
    expect(applyTextEdit(ast, "bold!")).toEqual([{ type: "text", text: "bold!", marks: ["bold"] }]);
  });

  it("typing at the very start of a marked run stays unmarked (nothing abuts the splice start)", () => {
    const ast = [{ type: "text", text: "bold", marks: ["bold"] }];
    expect(applyTextEdit(ast, "!bold")).toEqual([
      { type: "text", text: "!" },
      { type: "text", text: "bold", marks: ["bold"] },
    ]);
  });

  it("a newline in the draft becomes a hard_break token", () => {
    const ast = [{ type: "text", text: "ab" }];
    expect(applyTextEdit(ast, "a\nb")).toEqual([
      { type: "text", text: "a" },
      { type: "hard_break" },
      { type: "text", text: "b" },
    ]);
  });

  it("deleting across a mention flattens the covered span only", () => {
    const ast = [
      { type: "text", text: "keep " },
      { type: "mention", targetNodeId: NODE_A },
      { type: "text", text: " tail" },
    ];
    // Draft drops "p Al" — covers the mention's tail and the surrounding text.
    const next = applyTextEdit(ast, "keAlpha Page tail", resolveClassName, resolveMentionName);
    // Everything outside the covered span is preserved; the covered span
    // flattens to plain runs.
    expect(proseFromAst(next, resolveClassName, resolveMentionName)).toBe("keAlpha Page tail");
    expect(next[0]).toEqual({ type: "text", text: "ke" });
  });

  it("a mention survives edits strictly before or after it", () => {
    const ast = [
      { type: "text", text: "pre " },
      { type: "mention", targetNodeId: NODE_A },
      { type: "text", text: " post" },
    ];
    const next = applyTextEdit(ast, "prefix pre Alpha Page post", resolveClassName, resolveMentionName);
    // The edit lands at the head: the mention token rides untouched.
    expect(next).toContainEqual({ type: "mention", targetNodeId: NODE_A });
    expect(proseFromAst(next, resolveClassName, resolveMentionName)).toBe(
      "prefix pre Alpha Page post",
    );
  });

  it("a boundary inside a chip label expands to the whole chip (never cut)", () => {
    const ast = [
      { type: "text", text: "do " },
      { type: "class_link", classId: CLASS_TASK },
      { type: "text", text: " now" },
    ];
    // The draft edits inside the chip's label span ("ta|sk" → "taXsk").
    const next = applyTextEdit(ast, "do taXsk now", resolveClassName, resolveMentionName);
    // The chip rides through whole; the replacement text flattens around it.
    expect(next).toContainEqual({ type: "class_link", classId: CLASS_TASK });
  });

  it("covered chips re-ride the splice instead of flattening away", () => {
    const ast = [
      { type: "text", text: "a " },
      { type: "class_link", classId: CLASS_TASK },
      { type: "text", text: " z" },
    ];
    // Replace the whole prose: the chip survives the splice.
    const next = applyTextEdit(ast, "replaced", resolveClassName, resolveMentionName);
    expect(next).toContainEqual({ type: "class_link", classId: CLASS_TASK });
    expect(proseFromAst(next, resolveClassName, resolveMentionName)).toContain("task");
  });
});

describe("spliceTokens boundary trims", () => {
  it("trims boundary text runs and keeps the middle verbatim", () => {
    const ast = [
      { type: "text", text: "hello world" },
    ];
    const next = spliceTokens(ast, 5, 11, [{ type: "mention", targetNodeId: NODE_A }]);
    expect(next).toEqual([
      { type: "text", text: "hello" },
      { type: "mention", targetNodeId: NODE_A },
    ]);
  });

  it("a mention boundary is atomic: any cover keeps the whole token", () => {
    const ast = [
      { type: "text", text: "x" },
      { type: "mention", targetNodeId: NODE_A, customLabel: "al" },
      { type: "text", text: "y" },
    ];
    // Splice replacing just the mention's label span.
    const next = spliceTokens(ast, 1, 3, [], resolveClassName, resolveMentionName);
    expect(next).toEqual([{ type: "text", text: "xy" }]);
  });

  it("splicing inside a verb-marked text run keeps the verb mark on the remaining text", () => {
    const ast = [
      { type: "text", text: "abcdef", marks: [{ type: "verb", verb: "v", metadata: {} }] },
    ];
    const next = spliceTokens(ast, 2, 4, []);
    expect(next).toEqual([{ type: "text", text: "abef", marks: [{ type: "verb", verb: "v", metadata: {} }] }]);
  });

  it("merges adjacent text runs with equal marks after the splice", () => {
    const ast = [
      { type: "text", text: "ab", marks: ["bold"] },
      { type: "mention", targetNodeId: NODE_A },
      { type: "text", text: "cd", marks: ["bold"] },
    ];
    const next = spliceTokens(ast, 2, 2 + "Alpha Page".length, [], resolveClassName, resolveMentionName);
    expect(next).toEqual([{ type: "text", text: "abcd", marks: ["bold"] }]);
  });
});

describe("mark commands", () => {
  const AST = [
    { type: "text", text: "hello " },
    { type: "mention", targetNodeId: NODE_A },
    { type: "text", text: " world" },
  ];

  it("applyMarkToRange splits covered runs and leaves rich tokens untouched", () => {
    const next = applyMarkToRange(AST, 0, 5, "bold", resolveClassName, resolveMentionName);
    expect(next).toEqual([
      { type: "text", text: "hello", marks: ["bold"] },
      { type: "text", text: " " },
      { type: "mention", targetNodeId: NODE_A },
      { type: "text", text: " world" },
    ]);
  });

  it("removeMarkFromRange restores the run shape the apply started from", () => {
    const applied = applyMarkToRange(AST, 1, 4, "bold", resolveClassName, resolveMentionName);
    const removed = removeMarkFromRange(applied, 1, 4, "bold", resolveClassName, resolveMentionName);
    expect(removed).toEqual(AST);
  });

  it("marksOnRange reports the marks EVERY covered text run carries", () => {
    const ast = [
      { type: "text", text: "ab", marks: ["bold", "italic"] },
      { type: "text", text: "cd", marks: ["bold"] },
    ];
    expect([...marksOnRange(ast, 0, 4)]).toEqual(["bold"]);
    expect([...marksOnRange(ast, 0, 2)].sort()).toEqual(["bold", "italic"]);
    expect([...marksOnRange(ast, 0, 0)]).toEqual([]);
  });

  it("marks canonicalize to the MARKS declaration order", () => {
    const next = applyMarkToRange([{ type: "text", text: "x", marks: ["strike"] }], 0, 1, "bold");
    expect(next).toEqual([{ type: "text", text: "x", marks: ["bold", "strike"] }]);
  });
});

describe("candidateSpans (record-don't-resolve)", () => {
  it("records nearest-first mention targets on every typed_link", () => {
    const ast = [
      { type: "mention", targetNodeId: NODE_A },
      { type: "text", text: " some prose " },
      { type: "mention", targetNodeId: NODE_B },
      { type: "text", text: "marked", marks: [{ type: "verb", verb: "v", metadata: {} }] },
    ];
    const spans = computeCandidateSpans(ast);
    // NODE_B's mention is nearer the typed_link's start than NODE_A's.
    expect(spans.get(3)).toEqual([NODE_B, NODE_A]);
  });

  it("withCandidateSpans stamps the metadata and is stable on re-application", () => {
    const ast = [
      { type: "mention", targetNodeId: NODE_A },
      { type: "text", text: "marked", marks: [{ type: "verb", verb: "v", metadata: {} }] },
    ];
    const stamped = withCandidateSpans(ast);
    const token = stamped[1] as unknown as { marks: Array<{ metadata: { candidateSpans: string[] } }> };
    expect(token.marks[0]!.metadata.candidateSpans).toEqual([NODE_A]);
    // Second pass: already current — the input reference comes back.
    expect(withCandidateSpans(stamped)).toBe(stamped);
  });

  it("verb marks with no mentions record an explicit empty list", () => {
    const ast = [{ type: "text", text: "marked", marks: [{ type: "verb", verb: "v", metadata: {} }] }];
    const stamped = withCandidateSpans(ast);
    const token = stamped[0] as unknown as { marks: Array<{ metadata: { candidateSpans: string[] } }> };
    expect(token.marks[0]!.metadata.candidateSpans).toEqual([]);
  });
});
