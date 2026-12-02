import { describe, expect, it } from "vitest";
import {
  buildSystemSeedEnvelopes,
  DEFAULT_CLASS_ICON,
  DEFAULT_PAGE_ICON,
  defaultIconFor,
  deriveDisplayName,
  DISPLAY_NAME_MAX,
  DisplayTemplateError,
  fullTitleOf,
  isClassNode,
  isRuleContent,
  isTextOnlyContent,
  parseDisplayTemplate,
  plainTextExcerpt,
  rendersAsInlineBlock,
  rendersWithDocumentChrome,
  SEEDED_SYSTEM_CLASSES,
  SYSTEM_CLASS_DESCRIPTIONS,
  SYSTEM_CLASS_DISPLAY_NAMES,
  SYSTEM_CLASS_DISPLAY_TEMPLATES,
  SYSTEM_CLASS_EXTENDS,
  SYSTEM_CLASS_ICONS,
  SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK,
  SYSTEM_CLASS_UUIDS,
  SYSTEM_EXTRA_CLASS_BINDINGS,
  SYSTEM_PAGE_UUIDS,
  SYSTEM_PROPERTY_DISPLAY_NAMES,
  SYSTEM_PROPERTY_SPECS,
  SYSTEM_PROPERTY_UUIDS,
  SYSTEM_SOURCE_CLASS_BINDINGS,
  systemClassAncestors,
  stringifyContentAst,
  validateDisplayTemplate,
  type SystemPropertyName,
} from "../src/index.js";
import type { ContentAst, Envelope } from "@notees/protocol";

describe("system seeds (ported)", () => {
  it("has unique class UUIDs and icons for every class", () => {
    const names = Object.keys(SYSTEM_CLASS_UUIDS);
    const ids = Object.values(SYSTEM_CLASS_UUIDS);
    expect(new Set(ids).size).toBe(ids.length);
    for (const name of names) {
      expect(SYSTEM_CLASS_ICONS).toHaveProperty(name);
    }
  });

  it("every system class UUID lives in the reserved …-0001-… block", () => {
    for (const id of Object.values(SYSTEM_CLASS_UUIDS)) {
      expect(id).toMatch(/^00000000-0000-0000-0001-/);
    }
  });

  it("every property UUID lives in the reserved …-0000-…/…-0003-…/…-0004-…/…-0005-…/…-0006-… blocks", () => {
    for (const id of Object.values(SYSTEM_PROPERTY_UUIDS)) {
      expect(id).toMatch(/^00000000-0000-0000-0000-|^00000000-0000-0000-0003-|^00000000-0000-0000-0004-|^00000000-0000-0000-0005-|^00000000-0000-0000-0006-/);
    }
  });

  it("seeded classes and extends parents are all real system classes", () => {
    for (const name of SEEDED_SYSTEM_CLASSES) {
      expect(SYSTEM_CLASS_UUIDS).toHaveProperty(name);
    }
    for (const parents of Object.values(SYSTEM_CLASS_EXTENDS)) {
      for (const parent of parents ?? []) {
        expect(SYSTEM_CLASS_UUIDS).toHaveProperty(parent);
      }
    }
  });

  it("property specs bind to real classes (when bound — PG10 made bindTo optional for the global alias); options carry unique ids", () => {
    for (const [name, spec] of Object.entries(SYSTEM_PROPERTY_SPECS)) {
      // PG10 (2026-10-04): bindTo-less specs seed the schema at global scope
      // with no class binding (the alias property — "page" is not a class).
      // The multi-class bind (2026-11-06, `repeat`): bindTo may name a class
      // LIST — the schema's scope is the union, one binding row per class.
      if (spec.bindTo !== undefined) {
        const boundClasses = Array.isArray(spec.bindTo) ? spec.bindTo : [spec.bindTo];
        for (const boundClass of boundClasses) {
          expect(SYSTEM_CLASS_UUIDS).toHaveProperty(boundClass);
        }
      }
      expect(SYSTEM_PROPERTY_UUIDS).toHaveProperty(name);
      if (spec.options) {
        expect(new Set(spec.options.map((o) => o.id)).size).toBe(spec.options.length);
      }
    }
    for (const binding of SYSTEM_EXTRA_CLASS_BINDINGS) {
      expect(SYSTEM_PROPERTY_UUIDS).toHaveProperty(binding.property);
      expect(SYSTEM_CLASS_UUIDS).toHaveProperty(binding.bindTo);
    }
  });

  it("the seed-scope audit flips: url is global; citekey stays local; the task family is global; attachments is global since the file-drop slice", async () => {
    const { TASK_FAMILY_SEED } = await import("../src/index.js");
    // The url spec is bound (the source binding row lands —
    // url is a default source-family property, not web_page-only) but
    // explicitly global — a url is generically reusable. The dedicated `url`
    // property type is RETIRED (2026-10-28): the spec seeds `type: "text"`
    // (the uuid …0000-000000000024 unchanged; live logs converge by
    // scripts/migrate-url-type-to-text.mts).
    expect(SYSTEM_PROPERTY_SPECS.url).toMatchObject({ type: "text", bindTo: "source", global: true });
    // web_page keeps its class-local url row through the extra-bindings
    // manifest (own-first resolution keeps naming web_page).
    expect(SYSTEM_EXTRA_CLASS_BINDINGS).toContainEqual({ property: "url", bindTo: "web_page" });
    // citekey is the counter-precedent: explicitly ruled local to source +
    // extensions — no `global` flag.
    expect(SYSTEM_PROPERTY_SPECS.citekey).toMatchObject({ bindTo: "source" });
    expect(SYSTEM_PROPERTY_SPECS.citekey?.global).toBeUndefined();
    // The task family (TASK_FAMILY_SEED, authored by the applier ensure +
    // the web self-heal) is global by ruling — the manifest seeds no scope.
    expect(TASK_FAMILY_SEED.map((entry) => entry.property)).toContain("taskStatus");
    // `project` joins the global list (2026-10-28): the task→project
    // membership relation is generically reusable — only the BINDING ROW on
    // `task` is task-local (the url→source precedent).
    expect(SYSTEM_PROPERTY_SPECS.project).toMatchObject({ bindTo: "task", global: true });
    // `attachments` joins the global list (2026-12-02, the file-drop slice —
    // amends the 2026-10-20 local ruling): dropping a file on ANY node
    // attaches it; the source binding row stays (the url→source precedent).
    expect(SYSTEM_PROPERTY_SPECS.attachments).toMatchObject({
      type: "asset",
      multi: true,
      bindTo: "source",
      global: true,
    });
    // Every OTHER bound spec stays local (family-identity fields: the source
    // bibliographic family, the meeting identity pair, eventDate,
    // birthdayPerson, the person split, the asset/highlight fields).
    const flipped = new Set<SystemPropertyName>(["url", "project", "attachments"]);
    for (const [name, spec] of Object.entries(SYSTEM_PROPERTY_SPECS)) {
      if (spec === undefined || spec.bindTo === undefined) continue;
      if (flipped.has(name as SystemPropertyName)) continue;
      expect(spec.global, `spec ${name} must stay local (no global flag)`).toBeUndefined();
    }
  });

  it("seed pin sets (declared 2026-10-27): the exact pinned roster, positively and negatively", async () => {
    const { TASK_FAMILY_SEED } = await import("../src/index.js");
    // The DECLARED pin sets — pinned properties render FIRST in class
    // property lists (alphabetical within each tier). The declaration must
    // not silently drift: this test is the gate, and
    // scripts/migrate-seed-pins.mts derives its target set from these same
    // manifests.
    const pinnedSpecs = new Set<SystemPropertyName>([
      // The source base family (the SPECS-loop binding rows on `source`).
      // AMENDED 2026-11-02: pmid joins the base family (the resolver's PMID
      // support — a PubMed identifier is a first-class base identifier like
      // doi); live workspaces converge by scripts/migrate-pmid-property.mts.
      // AMENDED 2026-11-02 (full Zotero alignment, same pass): pmcid pins
      // alongside pmid the same way.
      "authors",
      "citekey",
      "doi",
      "linkedAuthors",
      "pmcid",
      "pmid",
      "publicationDate",
      "url",
      // The meeting family (location; agenda stays unpinned — the withdrawn
      // meetingDate took its pin with it 2026-10-30).
      "location",
      // The contacts family (contacts-management slice 1): the agent base's
      // at-a-glance channels pin; address/website/jobTitle/worksAt stay
      // unpinned. Live workspaces converge by
      // scripts/migrate-contact-properties.mts.
      "email",
      "phone",
    ]);
    const pinnedTaskFamily = new Set<SystemPropertyName>([
      // AMENDED 2026-11-24 (the priority-surfacing slice): taskPriority joins
      // the pinned tier; live workspaces converge by re-running
      // scripts/migrate-seed-pins.mts (its targets derive from the manifest).
      "taskStatus",
      "taskScheduled",
      "taskDeadline",
      "taskPriority",
    ]);
    // SPECS: exactly the declared set carries pinned — every other spec
    // (isbn/publisher/editors/attachments, eventDate/birthdayPerson, agenda,
    // the bind:false pool, …) stays unpinned.
    const declared = new Set([...pinnedSpecs, ...pinnedTaskFamily]);
    for (const [name, spec] of Object.entries(SYSTEM_PROPERTY_SPECS)) {
      if (spec === undefined || spec.bindTo === undefined || spec.bind === false) continue;
      expect(
        spec.pinned === true,
        `spec ${name} pinned drift (declared: ${declared.has(name as SystemPropertyName)})`,
      ).toBe(declared.has(name as SystemPropertyName));
    }
    // TASK_FAMILY_SEED: the four task heads pinned, the rest unpinned.
    for (const entry of TASK_FAMILY_SEED) {
      expect(
        entry.pinned === true,
        `task-family ${entry.property} pinned drift`,
      ).toBe(pinnedTaskFamily.has(entry.property));
    }
    // The extra rows never pin (url→web_page + eventDate→birthday stay
    // unpinned — only the source base's url row carries the pin).
    for (const extra of SYSTEM_EXTRA_CLASS_BINDINGS) {
      expect(extra.pinned).toBeUndefined();
    }
    // The 39 type-class source bindings never pin (bare names today — a ref
    // shape exists for the flag; the declaration keeps every row unpinned).
    for (const refs of Object.values(SYSTEM_SOURCE_CLASS_BINDINGS)) {
      for (const ref of refs) {
        expect(typeof ref === "string" || ref.pinned !== true).toBe(true);
      }
    }
  });

  it("seed node-row preview sets (declared 2026-11-08): the exact showInNodeRows roster, positively and negatively", async () => {
    const { TASK_FAMILY_SEED } = await import("../src/index.js");
    // The DECLARED node-row preview sets — a flagged binding's value renders
    // in the node's row. The declaration must not silently drift: this test
    // is the gate, and the effective read derives the family-wide preview
    // extends-aware (the base rows never repeat per class).
    const previewSpecs = new Set<SystemPropertyName>([
      // The source base family (the SPECS-loop binding rows on `source`) —
      // every source type-class inherits the flag through the extends chain.
      "authors",
      "publicationDate",
      // The meeting family's location; the event family's eventDate
      // (meeting/trip inherit through extends — no per-subclass rows).
      "location",
      "eventDate",
      // The contacts family (contacts-management slice 1): the agent base's
      // email/phone preview in the node's row (person/organization inherit
      // through the extends chain); the rest of the roster stays panel-only.
      "email",
      "phone",
    ]);
    const previewTaskFamily = new Set<SystemPropertyName>([
      "taskStatus",
      "taskDeadline",
    ]);
    // SPECS: exactly the declared set carries showInNodeRows — every other
    // spec stays without the preview.
    const declared = new Set([...previewSpecs, ...previewTaskFamily]);
    for (const [name, spec] of Object.entries(SYSTEM_PROPERTY_SPECS)) {
      if (spec === undefined || spec.bindTo === undefined || spec.bind === false) continue;
      expect(
        spec.showInNodeRows === true,
        `spec ${name} preview drift (declared: ${declared.has(name as SystemPropertyName)})`,
      ).toBe(declared.has(name as SystemPropertyName));
    }
    // TASK_FAMILY_SEED: the two task heads preview, the rest stay panel-only.
    for (const entry of TASK_FAMILY_SEED) {
      expect(
        entry.showInNodeRows === true,
        `task-family ${entry.property} preview drift`,
      ).toBe(previewTaskFamily.has(entry.property));
    }
    // The extra rows: eventDate→birthday carries the flag (a birthday's
    // date reads in the row); url→web_page stays without it.
    expect(SYSTEM_EXTRA_CLASS_BINDINGS).toContainEqual({
      property: "eventDate",
      bindTo: "birthday",
      showInNodeRows: true,
    });
    expect(SYSTEM_EXTRA_CLASS_BINDINGS).toContainEqual({ property: "url", bindTo: "web_page" });
    // The type-class source bindings never carry the flag (bare names
    // today — a ref shape exists; the declaration keeps every row plain).
    for (const refs of Object.values(SYSTEM_SOURCE_CLASS_BINDINGS)) {
      for (const ref of refs) {
        expect(typeof ref === "string" || ref.showInNodeRows !== true).toBe(true);
      }
    }
    // The seed envelopes emit the flag ONLY on the declared rows.
    const envelopes = buildSystemSeedEnvelopes(
      (opType, payload, affectedNodeIds) =>
        ({ opType, payload, affectedNodeIds: affectedNodeIds ?? [] }) as unknown as Envelope,
    );
    const flagged = envelopes.filter(
      (envelope) =>
        envelope.opType === "class.property.set" &&
        (envelope.payload as { showInNodeRows?: boolean }).showInNodeRows === true,
    );
    const flaggedKeys = flagged
      .map(
        (envelope) =>
          `${(envelope.payload as { classId: string }).classId}:${(envelope.payload as { propertySchemaId: string }).propertySchemaId}`,
      )
      .sort();
    expect(flaggedKeys).toEqual(
      [
        `${SYSTEM_CLASS_UUIDS.source}:${SYSTEM_PROPERTY_UUIDS.authors}`,
        `${SYSTEM_CLASS_UUIDS.source}:${SYSTEM_PROPERTY_UUIDS.publicationDate}`,
        `${SYSTEM_CLASS_UUIDS.meeting}:${SYSTEM_PROPERTY_UUIDS.location}`,
        `${SYSTEM_CLASS_UUIDS.event}:${SYSTEM_PROPERTY_UUIDS.eventDate}`,
        `${SYSTEM_CLASS_UUIDS.birthday}:${SYSTEM_PROPERTY_UUIDS.eventDate}`,
        `${SYSTEM_CLASS_UUIDS.agent}:${SYSTEM_PROPERTY_UUIDS.email}`,
        `${SYSTEM_CLASS_UUIDS.agent}:${SYSTEM_PROPERTY_UUIDS.phone}`,
      ].sort(),
    );
  });

  it("contacts family roster (contacts-management slice 1): the exact …0005- block, shapes, and bindings", () => {
    // The fixed UUIDs — stable identity, never renumbered (the …0005-
    // contacts block between the …0004- card family and the …0006-
    // bibliographic pool).
    expect(SYSTEM_PROPERTY_UUIDS.email).toBe("00000000-0000-0000-0005-000000000001");
    expect(SYSTEM_PROPERTY_UUIDS.phone).toBe("00000000-0000-0000-0005-000000000002");
    expect(SYSTEM_PROPERTY_UUIDS.address).toBe("00000000-0000-0000-0005-000000000003");
    expect(SYSTEM_PROPERTY_UUIDS.website).toBe("00000000-0000-0000-0005-000000000004");
    expect(SYSTEM_PROPERTY_UUIDS.jobTitle).toBe("00000000-0000-0000-0005-000000000005");
    expect(SYSTEM_PROPERTY_UUIDS.worksAt).toBe("00000000-0000-0000-0005-000000000006");
    // The channel roster binds the agent BASE (person/organization inherit
    // through the extends chain); the person-only pair binds person.
    expect(SYSTEM_PROPERTY_SPECS.email).toEqual({
      type: "text",
      multi: true,
      bindTo: "agent",
      pinned: true,
      showInNodeRows: true,
    });
    expect(SYSTEM_PROPERTY_SPECS.phone).toEqual({
      type: "text",
      multi: true,
      bindTo: "agent",
      pinned: true,
      showInNodeRows: true,
    });
    expect(SYSTEM_PROPERTY_SPECS.address).toEqual({ type: "text", multi: true, bindTo: "agent" });
    expect(SYSTEM_PROPERTY_SPECS.website).toEqual({ type: "text", bindTo: "agent" });
    expect(SYSTEM_PROPERTY_SPECS.jobTitle).toEqual({ type: "text", bindTo: "person" });
    // worksAt: the person→organization employment relation — object-typed
    // multi refs filtered to organizations (extends-aware validation).
    expect(SYSTEM_PROPERTY_SPECS.worksAt).toEqual({
      type: "object",
      multi: true,
      bindTo: "person",
      targetClassFilter: ["organization"],
    });
    // Family-identity locality (the 2026-10-20 seed-scope audit): no
    // contacts spec is global — the given/family split precedent.
    for (const name of ["email", "phone", "address", "website", "jobTitle", "worksAt"] as const) {
      expect(SYSTEM_PROPERTY_SPECS[name]?.global, `spec ${name} must stay local`).toBeUndefined();
    }
    // Display names (sentence case; "Email" the property never collides
    // with the seeded `email` SOURCE class — different namespaces).
    expect(SYSTEM_PROPERTY_DISPLAY_NAMES.email).toBe("Email");
    expect(SYSTEM_PROPERTY_DISPLAY_NAMES.phone).toBe("Phone");
    expect(SYSTEM_PROPERTY_DISPLAY_NAMES.address).toBe("Address");
    expect(SYSTEM_PROPERTY_DISPLAY_NAMES.website).toBe("Website");
    expect(SYSTEM_PROPERTY_DISPLAY_NAMES.jobTitle).toBe("Job title");
    expect(SYSTEM_PROPERTY_DISPLAY_NAMES.worksAt).toBe("Works at");
  });

  it("never reuses withdrawn ids (locator …0018; linkedAuthors …0025; meetingDate …0003-…0007; cover class …0042; the `class` meta class …0001)", () => {
    const allIds = [
      ...Object.values(SYSTEM_CLASS_UUIDS),
      ...Object.values(SYSTEM_PROPERTY_UUIDS),
      ...Object.values(SYSTEM_PAGE_UUIDS),
    ];
    expect(allIds).not.toContain("00000000-0000-0000-0000-000000000018");
    expect(allIds).not.toContain("00000000-0000-0000-0000-000000000025");
    // The meetingDate property withdrew 2026-10-30 (the meeting class
    // inherits eventDate through the extends chain); the migration converges
    // live logs. Never reuse.
    expect(allIds).not.toContain("00000000-0000-0000-0003-000000000007");
    // (source-library roster): the `paper` class id is
    // withdrawn too — same trailing block, the class …-0001-… slot. Nodes
    // migrate to journal_article; never reuse.
    expect(allIds).not.toContain("00000000-0000-0000-0001-000000000025");
    //: the cover system class duplicated the cover
    // property — covers are plain asset-classed nodes. Minted and withdrawn
    // the same day; never reuse.
    expect(allIds).not.toContain("00000000-0000-0000-0001-000000000042");
    //: the seeded `class` meta class is retired —
    // its members become real classes (the class.create conversion
    // capability) and nothing seeds or hosts on it anymore. Never reuse.
    expect(allIds).not.toContain("00000000-0000-0000-0001-000000000001");
    //: the scratchpad page is withdrawn — not
    // wanted. No longer seeded (SYSTEM_PAGE_UUIDS carries inbox only); the
    // id lives on as LEGACY_SCRATCHPAD_PAGE_ID for the zip exclusion, never
    // to be re-seeded.
    expect(allIds).not.toContain("00000000-0000-0000-0002-000000000001");
    expect(SYSTEM_PAGE_UUIDS).not.toHaveProperty("scratchpad");
  });

  it("source-library roster: article/weblink/movie rekey to journal_article/web_page/film; paper (…0025) withdrawn", async () => {
    // The rekeys KEEP their fixed UUIDs (the id block is never renamed)…
    expect(SYSTEM_CLASS_UUIDS.journal_article).toBe("00000000-0000-0000-0001-000000000026");
    expect(SYSTEM_CLASS_UUIDS.web_page).toBe("00000000-0000-0000-0001-000000000034");
    expect(SYSTEM_CLASS_UUIDS.film).toBe("00000000-0000-0000-0001-000000000035");
    for (const name of ["journal_article", "web_page", "film"] as const) {
      expect(SYSTEM_CLASS_ICONS[name]).toMatch(/^mdi/);
      expect(SYSTEM_CLASS_EXTENDS[name]).toEqual(["source"]);
      expect(SEEDED_SYSTEM_CLASSES).toContain(name);
    }
    expect(SYSTEM_CLASS_DISPLAY_NAMES.journal_article).toBe("Journal article");
    expect(SYSTEM_CLASS_DISPLAY_NAMES.web_page).toBe("Web page");
    expect(SYSTEM_CLASS_DISPLAY_NAMES.film).toBe("Film");
    // paper is withdrawn from EVERY manifest (Zotero has no "paper" type —
    // nodes migrate to journal_article); the …0025 slot is never reused.
    expect(SYSTEM_CLASS_UUIDS).not.toHaveProperty("paper");
    expect(SYSTEM_CLASS_ICONS).not.toHaveProperty("paper");
    expect(SYSTEM_CLASS_DISPLAY_NAMES).not.toHaveProperty("paper");
    expect(SYSTEM_CLASS_DESCRIPTIONS).not.toHaveProperty("paper");
    expect(SYSTEM_CLASS_EXTENDS).not.toHaveProperty("paper");
    expect(SEEDED_SYSTEM_CLASSES).not.toContain("paper");
    expect(SYSTEM_CLASS_UUIDS).not.toHaveProperty("article");
    expect(SYSTEM_CLASS_UUIDS).not.toHaveProperty("weblink");
    expect(SYSTEM_CLASS_UUIDS).not.toHaveProperty("movie");
    // …and the …0025 slot carries the withdrawal comment in the seeds source
    // (the established shorthand — the full UUID never appears again).
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const source = readFileSync(fileURLToPath(new URL("../src/seeds.ts", import.meta.url)), "utf8");
    const slot = source.indexOf("…0025 WITHDRAWN 2026-10-23");
    expect(slot).toBeGreaterThan(-1);
    expect(source.slice(slot, slot + 400)).toContain("journal_article");
    expect(source.slice(slot, slot + 400)).toContain("never reuse");
  });

  it("source-library roster: 30 new source type-classes (…0048–…0065), the long tail archived by default", async () => {
    const { SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES } = await import("../src/index.js");
    // Fixed UUIDs assigned alphabetically by key over the …0048–…0065 block
    // (the roster slots are hex — the TASK_STATUS_OPTION_UUIDS precedent).
    const NEW_SOURCE_CLASSES: Record<string, string> = {
      artwork: "00000000-0000-0000-0001-000000000048",
      audio_recording: "00000000-0000-0000-0001-000000000049",
      bill: "00000000-0000-0000-0001-00000000004a",
      blog_post: "00000000-0000-0000-0001-00000000004b",
      book_section: "00000000-0000-0000-0001-00000000004c",
      computer_program: "00000000-0000-0000-0001-00000000004d",
      conference_paper: "00000000-0000-0000-0001-00000000004e",
      dataset: "00000000-0000-0000-0001-00000000004f",
      dictionary_entry: "00000000-0000-0000-0001-000000000050",
      email: "00000000-0000-0000-0001-000000000051",
      encyclopedia_article: "00000000-0000-0000-0001-000000000052",
      forum_post: "00000000-0000-0000-0001-000000000053",
      hearing: "00000000-0000-0000-0001-000000000054",
      instant_message: "00000000-0000-0000-0001-000000000055",
      interview: "00000000-0000-0000-0001-000000000056",
      letter: "00000000-0000-0000-0001-000000000057",
      magazine_article: "00000000-0000-0000-0001-000000000058",
      manuscript: "00000000-0000-0000-0001-000000000059",
      map: "00000000-0000-0000-0001-00000000005a",
      newspaper_article: "00000000-0000-0000-0001-00000000005b",
      patent: "00000000-0000-0000-0001-00000000005c",
      podcast: "00000000-0000-0000-0001-00000000005d",
      preprint: "00000000-0000-0000-0001-00000000005e",
      presentation: "00000000-0000-0000-0001-00000000005f",
      radio_broadcast: "00000000-0000-0000-0001-000000000060",
      report: "00000000-0000-0000-0001-000000000061",
      standard: "00000000-0000-0000-0001-000000000062",
      statute: "00000000-0000-0000-0001-000000000063",
      tv_broadcast: "00000000-0000-0000-0001-000000000064",
      video_recording: "00000000-0000-0000-0001-000000000065",
    };
    expect(Object.keys(NEW_SOURCE_CLASSES).sort()).toEqual(Object.keys(NEW_SOURCE_CLASSES));
    for (const [name, id] of Object.entries(NEW_SOURCE_CLASSES)) {
      expect(SYSTEM_CLASS_UUIDS[name as keyof typeof SYSTEM_CLASS_UUIDS]).toBe(id);
      expect(SYSTEM_CLASS_ICONS[name as keyof typeof SYSTEM_CLASS_ICONS]).toMatch(/^mdi/);
      expect(SYSTEM_CLASS_DISPLAY_NAMES[name as keyof typeof SYSTEM_CLASS_DISPLAY_NAMES]).toBeDefined();
      expect(SYSTEM_CLASS_DESCRIPTIONS[name as keyof typeof SYSTEM_CLASS_DESCRIPTIONS]).toBeDefined();
      expect(SYSTEM_CLASS_EXTENDS[name as keyof typeof SYSTEM_CLASS_EXTENDS]).toEqual(["source"]);
      expect(SEEDED_SYSTEM_CLASSES).toContain(name);
    }
    // Display names: Title Case with spaces (the journal_article/web_page style).
    expect(SYSTEM_CLASS_DISPLAY_NAMES.book_section).toBe("Book section");
    expect(SYSTEM_CLASS_DISPLAY_NAMES.conference_paper).toBe("Conference paper");
    expect(SYSTEM_CLASS_DISPLAY_NAMES.tv_broadcast).toBe("TV broadcast");
    // The conference trio does disambiguating work (conference itself stays
    // as seeded — it is not one of the 30).
    expect(SYSTEM_CLASS_DESCRIPTIONS.conference_paper).toBe("A paper published in conference proceedings.");
    expect(SYSTEM_CLASS_DESCRIPTIONS.presentation).toBe("A talk, lecture, or set of slides.");
    // Archived-by-default long tail: the brief's list verbatim — EIGHTEEN
    // names (the brief prose says 17; its list is the authority, see the
    // slice report). Sorted-equality pins both content and order.
    const ARCHIVED = [
      "artwork",
      "bill",
      "blog_post",
      "computer_program",
      "dataset",
      "dictionary_entry",
      "email",
      "encyclopedia_article",
      "forum_post",
      "hearing",
      "instant_message",
      "interview",
      "letter",
      "manuscript",
      "map",
      "patent",
      "radio_broadcast",
      "statute",
    ] as const;
    expect(ARCHIVED.length).toBe(18);
    expect(SYSTEM_ARCHIVED_BY_DEFAULT_CLASSES).toEqual([...ARCHIVED].sort());
    // Every enabled-by-default newcomer stays OUT of the archived list
    // (30 newcomers − 18 archived = 12 enabled).
    const enabledNew = Object.keys(NEW_SOURCE_CLASSES).filter(
      (name) => !(ARCHIVED as readonly string[]).includes(name),
    );
    expect(enabledNew.sort()).toEqual([
      "audio_recording",
      "book_section",
      "conference_paper",
      "magazine_article",
      "newspaper_article",
      "podcast",
      "preprint",
      "presentation",
      "report",
      "standard",
      "tv_broadcast",
      "video_recording",
    ]);
  });

  it("citations revision (2026-09-27, amended 2026-10-23): source family + authorship seeds", () => {
    // New source subclasses: fixed ids in the next block, icons, extends, seeded.
    expect(SYSTEM_CLASS_UUIDS.song).toBe("00000000-0000-0000-0001-000000000036");
    expect(SYSTEM_CLASS_UUIDS.tv_series).toBe("00000000-0000-0000-0001-000000000037");
    expect(SYSTEM_CLASS_UUIDS.conference).toBe("00000000-0000-0000-0001-000000000038");
    for (const name of ["song", "tv_series", "conference"] as const) {
      expect(SYSTEM_CLASS_ICONS[name]).toMatch(/^mdi/);
      expect(SYSTEM_CLASS_EXTENDS[name]).toEqual(["source"]);
      expect(SEEDED_SYSTEM_CLASSES).toContain(name);
    }
    // 2026-10-23 amendment (source-library slice 1, task 4): `authors` is
    // RETYPED object→text, multi — free-text author strings on the source
    // family; the node-typed experiment is REINSTATED as `linkedAuthors`
    // (…0006-…0001 — new block, the burned …0025 stays burned). Live values
    // migrate via scripts/migrate-authors-to-text.mts (task 8).
    expect(SYSTEM_PROPERTY_UUIDS.authors).toBe("00000000-0000-0000-0000-000000000012");
    // The seed pin sets slice (2026-10-27) pins the source base family:
    // authors (and citekey/doi/publicationDate/url, asserted in the pin-set
    // declaration test) ride `pinned: true`. The node-row previews slice
    // (2026-11-08) flags authors for the row (publicationDate too — the
    // preview roster is gated by the declaration test).
    expect(SYSTEM_PROPERTY_SPECS.authors).toEqual({
      type: "text",
      multi: true,
      bindTo: "source",
      pinned: true,
      showInNodeRows: true,
    });
    expect(SYSTEM_PROPERTY_UUIDS.linkedAuthors).toBe("00000000-0000-0000-0006-000000000001");
    expect(SYSTEM_PROPERTY_SPECS.linkedAuthors).toEqual({
      type: "object",
      multi: true,
      bindTo: "source",
      targetClassFilter: ["agent"],
      pinned: true,
    });
  });

  it("bibliographic property pool (source-library slice 1 task 4): one reusable schema per Zotero field, …0006- block, alphabetical by key", () => {
    // The reused Zotero field pool — ONE schema per field, every entry bound
    // to the family base (`bindTo: "source"`; task 5 carries the per-type
    // binding table). Slots …0006-…0001/…0002 are pinned by the controller
    // (linkedAuthors reinstatement, editors); the rest continue the block
    // ALPHABETICALLY BY KEY for determinism (the …0048 roster precedent).
    // The array below IS the manifest order — a new field appends at the end
    // of the block with the next suffix. Specs: text single-value unless the
    // row says otherwise; accessDate is datetime (day precision is the schema
    // default). Deliberately absent: the case-type orphans (caseName, court,
    // docketNumber, reporter, reporterVolume, firstPage, dateDecided — `case`
    // has no class) and the already-seeded fields (isbn/doi/
    // publicationDate/publisher/url/citekey — never duplicated).
    // RULING 2026-10-24 (owner): only the SHARED BASE binds at source —
    // linkedAuthors/editors in this block (authors/isbn/doi/publicationDate/
    // publisher/citekey/url/attachments ride the …0000- block) — every
    // type-specific field is `bind: false`: the schema seeds scoped [source]
    // (eligibility rides the extends chain) but NO binding row lands on the
    // base; the per-class SYSTEM_SOURCE_CLASS_BINDINGS rows carry visibility.
    const text = { type: "text", bindTo: "source", bind: false } as const;
    type PoolRow = readonly [key: string, uuidSuffix: string, spec: object, display: string];
    const pool: readonly PoolRow[] = [
      ["linkedAuthors", "000000000001", { type: "object", multi: true, bindTo: "source", targetClassFilter: ["agent"], pinned: true }, "Linked authors"],
      ["editors", "000000000002", { type: "text", multi: true, bindTo: "source" }, "Editors"],
      ["abstract", "000000000003", text, "Abstract"],
      ["accessDate", "000000000004", { type: "datetime", bindTo: "source", bind: false }, "Accessed"],
      ["applicationNumber", "000000000005", text, "Application number"],
      ["archive", "000000000006", text, "Archive"],
      ["archiveLocation", "000000000007", text, "Archive location"],
      ["artworkMedium", "000000000008", text, "Artwork medium"],
      ["artworkSize", "000000000009", text, "Artwork size"],
      ["assignee", "00000000000a", text, "Assignee"],
      ["blogTitle", "00000000000b", text, "Blog title"],
      ["bookTitle", "00000000000c", text, "Book title"],
      ["callNumber", "00000000000d", text, "Call number"],
      ["code", "00000000000e", text, "Code"],
      ["codeNumber", "00000000000f", text, "Code number"],
      ["codePages", "000000000010", text, "Code pages"],
      ["codeVolume", "000000000011", text, "Code volume"],
      ["committee", "000000000012", text, "Committee"],
      ["company", "000000000013", text, "Company"],
      ["dateEnacted", "000000000014", text, "Date enacted"],
      ["distributor", "000000000015", text, "Distributor"],
      ["documentNumber", "000000000016", text, "Document number"],
      ["edition", "000000000017", text, "Edition"],
      ["episodeNumber", "000000000018", text, "Episode number"],
      ["eventPlace", "000000000019", text, "Event place"],
      ["extra", "00000000001a", text, "Extra"],
      ["filingDate", "00000000001b", text, "Filing date"],
      ["format", "00000000001c", text, "Format"],
      ["forumTitle", "00000000001d", text, "Forum title"],
      ["genre", "00000000001e", text, "Genre"],
      ["history", "00000000001f", text, "History"],
      ["identifier", "000000000020", text, "Identifier"],
      ["institution", "000000000021", text, "Institution"],
      ["interviewMedium", "000000000022", text, "Interview medium"],
      ["issn", "000000000023", text, "ISSN"],
      ["issue", "000000000024", text, "Issue"],
      ["issueDate", "000000000025", text, "Issue date"],
      ["issuingAuthority", "000000000026", text, "Issuing authority"],
      ["label", "000000000027", text, "Label"],
      ["language", "000000000028", text, "Language"],
      ["legalStatus", "000000000029", text, "Legal status"],
      ["legislativeBody", "00000000002a", text, "Legislative body"],
      ["letterType", "00000000002b", text, "Letter type"],
      ["medium", "00000000002c", text, "Medium"],
      ["meetingName", "00000000002d", text, "Meeting name"],
      ["nameOfAct", "00000000002e", text, "Name of act"],
      ["network", "00000000002f", text, "Network"],
      ["numPages", "000000000030", text, "Number of pages"],
      ["number", "000000000031", text, "Number"],
      ["numberOfVolumes", "000000000032", text, "Number of volumes"],
      ["pages", "000000000033", text, "Pages"],
      ["patentNumber", "000000000034", text, "Patent number"],
      ["place", "000000000035", text, "Place"],
      ["postType", "000000000036", text, "Post type"],
      ["priorityDate", "000000000037", text, "Priority date"],
      ["priorityNumbers", "000000000038", text, "Priority numbers"],
      ["proceedingsTitle", "000000000039", text, "Proceedings title"],
      ["programTitle", "00000000003a", text, "Program title"],
      ["programmingLanguage", "00000000003b", text, "Programming language"],
      ["publicLawNumber", "00000000003c", text, "Public law number"],
      ["publicationTitle", "00000000003d", text, "Publication title"],
      ["references", "00000000003e", text, "References"],
      ["reportNumber", "00000000003f", text, "Report number"],
      ["reportType", "000000000040", text, "Report type"],
      ["repository", "000000000041", text, "Repository"],
      ["repositoryLocation", "000000000042", text, "Repository location"],
      ["rights", "000000000043", text, "Rights"],
      ["runningTime", "000000000044", text, "Running time"],
      ["scale", "000000000045", text, "Scale"],
      ["section", "000000000046", text, "Section"],
      ["series", "000000000047", text, "Series"],
      ["seriesNumber", "000000000048", text, "Series number"],
      ["seriesTitle", "000000000049", text, "Series title"],
      ["session", "00000000004a", text, "Session"],
      ["shortTitle", "00000000004b", text, "Short title"],
      ["status", "00000000004c", text, "Standard status"],
      ["studio", "00000000004d", text, "Studio"],
      ["system", "00000000004e", text, "System"],
      ["thesisType", "00000000004f", text, "Thesis type"],
      ["university", "000000000050", text, "University"],
      ["versionNumber", "000000000051", text, "Version"],
      ["volume", "000000000052", text, "Volume"],
      ["websiteTitle", "000000000053", text, "Website title"],
      ["websiteType", "000000000054", text, "Website type"],
      ["workType", "000000000055", text, "Type"],
      // Late addition (2026-11-02, the resolver's PMID support): pmid is a
      // BASE-family identifier like doi — real binding row on source + PINNED,
      // NOT a bind:false pool field. It APPENDS at the next free slot (…056):
      // the alphabetical fill order placed …033–…055 and the UUIDs are stable
      // identity, never renumbered. Live workspaces converge by
      // scripts/migrate-pmid-property.mts.
      ["pmid", "000000000056", { type: "text", bindTo: "source", pinned: true }, "PMID"],
      // Tail block (2026-11-02, full Zotero field alignment): the 31 remaining
      // Zotero fields append at …057–…075, after pmid — the UUIDs are stable
      // identity, never renumbered. pmcid mirrors pmid exactly (base family,
      // pinned); every other row is a bind:false pool field whose per-class
      // binding rows ride SYSTEM_SOURCE_CLASS_BINDINGS. Live workspaces
      // converge by scripts/migrate-zotero-full-alignment.mts.
      ["pmcid", "000000000057", { type: "text", bindTo: "source", pinned: true }, "PMCID"],
      ["journalAbbreviation", "000000000058", text, "Journal abbreviation"],
      ["seriesText", "000000000059", text, "Series text"],
      ["libraryCatalog", "00000000005a", text, "Library catalog"],
      ["originalDate", "00000000005b", text, "Original date"],
      ["originalPublisher", "00000000005c", text, "Original publisher"],
      ["originalPlace", "00000000005d", text, "Original place"],
      ["conferenceName", "00000000005e", text, "Conference name"],
      ["presentationType", "00000000005f", text, "Presentation type"],
      ["sessionTitle", "000000000060", text, "Session title"],
      ["dictionaryTitle", "000000000061", text, "Dictionary title"],
      ["encyclopediaTitle", "000000000062", text, "Encyclopedia title"],
      ["manuscriptType", "000000000063", text, "Manuscript type"],
      ["mapType", "000000000064", text, "Map type"],
      ["organization", "000000000065", text, "Organization"],
      ["billNumber", "000000000066", text, "Bill number"],
      ["subject", "000000000067", text, "Subject"],
      ["country", "000000000068", text, "Country"],
      ["audioFileType", "000000000069", text, "Audio file type"],
      ["archiveID", "00000000006a", text, "Archive ID"],
      ["partNumber", "00000000006b", text, "Part number"],
      ["partTitle", "00000000006c", text, "Part title"],
      ["audioRecordingFormat", "00000000006d", text, "Audio recording format"],
      ["videoRecordingFormat", "00000000006e", text, "Video recording format"],
      ["caseName", "00000000006f", text, "Case name"],
      ["court", "000000000070", text, "Court"],
      ["docketNumber", "000000000071", text, "Docket number"],
      ["reporter", "000000000072", text, "Reporter"],
      ["reporterVolume", "000000000073", text, "Reporter volume"],
      ["firstPage", "000000000074", text, "First page"],
      ["dateDecided", "000000000075", text, "Date decided"],
    ];
    // The manifest order is the alphabetical order (beyond the two pinned
    // slots) — the suffix assignment stays deterministic forever. The late
    // additions (pmid …056; the 31-row Zotero tail block …057–…075) append at
    // the tail and stand outside the alphabetical check.
    const ALPHABET_EXEMPT: ReadonlySet<string> = new Set([
      "pmid",
      "pmcid",
      "journalAbbreviation",
      "seriesText",
      "libraryCatalog",
      "originalDate",
      "originalPublisher",
      "originalPlace",
      "conferenceName",
      "presentationType",
      "sessionTitle",
      "dictionaryTitle",
      "encyclopediaTitle",
      "manuscriptType",
      "mapType",
      "organization",
      "billNumber",
      "subject",
      "country",
      "audioFileType",
      "archiveID",
      "partNumber",
      "partTitle",
      "audioRecordingFormat",
      "videoRecordingFormat",
      "caseName",
      "court",
      "docketNumber",
      "reporter",
      "reporterVolume",
      "firstPage",
      "dateDecided",
    ]);
    const keys = pool.map(([key]) => key);
    const alphabeticalKeys = keys.slice(2).filter((key) => !ALPHABET_EXEMPT.has(key));
    expect(alphabeticalKeys).toEqual([...alphabeticalKeys].sort());
    const suffixes = pool.map(([, suffix]) => parseInt(suffix, 16));
    expect(suffixes.slice(1)).toEqual(suffixes.slice(0, -1).map((n) => n + 1));
    for (const [key, suffix, spec, display] of pool) {
      expect(SYSTEM_PROPERTY_UUIDS).toHaveProperty(key);
      expect(SYSTEM_PROPERTY_UUIDS[key as SystemPropertyName]).toBe(
        `00000000-0000-0000-0006-${suffix}`,
      );
      expect(SYSTEM_PROPERTY_SPECS[key as SystemPropertyName]).toEqual(spec);
      expect(SYSTEM_PROPERTY_DISPLAY_NAMES[key as SystemPropertyName]).toBe(display);
    }
    // The pool is exactly this big — no undocumented extras in the …0006- block.
    const poolIds = new Set(pool.map(([, suffix]) => `00000000-0000-0000-0006-${suffix}`));
    const blockEntries = Object.values(SYSTEM_PROPERTY_UUIDS).filter((id) =>
      id.startsWith("00000000-0000-0000-0006-"),
    );
    expect(blockEntries.length).toBe(pool.length);
    expect(new Set(blockEntries)).toEqual(poolIds);
  });

  it("source binds only the shared base: every …0006- non-base pool property is bind:false scoped [source]; the base family keeps its source binding", () => {
    const base = new Set<SystemPropertyName>([
      "authors", "linkedAuthors", "editors", "doi", "isbn", "publicationDate",
      "publisher", "citekey", "url", "attachments",
      // pmid joins the base family 2026-11-02 (the resolver's PMID support) —
      // a real binding row on source, binding defaults true. pmcid joins the
      // same day (full Zotero alignment) — a PubMed Central identifier is a
      // first-class base identifier like pmid/doi, pinned the same way.
      "pmid",
      "pmcid",
    ]);
    // The …0006- block: linkedAuthors/editors/pmid/pmcid (base, bind defaults
    // true) are the ONLY exceptions — every other entry is bind:false + bindTo
    // source + local scope (no global flag).
    for (const [name, spec] of Object.entries(SYSTEM_PROPERTY_SPECS)) {
      if (spec === undefined) continue;
      const id = SYSTEM_PROPERTY_UUIDS[name as SystemPropertyName];
      if (!id.startsWith("00000000-0000-0000-0006-")) continue;
      if (base.has(name as SystemPropertyName)) {
        expect(spec.bind, `${name} is base — binding must default to true`).not.toBe(false);
      } else {
        expect(spec.bind, `${name} must carry bind: false`).toBe(false);
        expect(spec.bindTo, `${name} stays scoped to source`).toBe("source");
        expect(spec.global, `${name} stays local`).toBeUndefined();
      }
    }
    // The shared base still binds at source (default true — no bind flag)…
    for (const name of base) {
      expect(SYSTEM_PROPERTY_SPECS[name]?.bind, `${name} binds at source`).not.toBe(false);
      expect(SYSTEM_PROPERTY_SPECS[name]?.bindTo, `${name} stays scoped to source`).toBe("source");
    }
    // …and the base in the …0006- block is exactly linkedAuthors + editors
    // + pmid + pmcid (both joined 2026-11-02).
    const blockBase = (Object.keys(SYSTEM_PROPERTY_UUIDS) as SystemPropertyName[]).filter(
      (name) =>
        SYSTEM_PROPERTY_UUIDS[name].startsWith("00000000-0000-0000-0006-") &&
        base.has(name),
    );
    expect(blockBase.sort()).toEqual(["editors", "linkedAuthors", "pmcid", "pmid"]);
  });

  it("templates seed (T2): has-template reserved, seeded at GLOBAL scope (M47 — no class-class host), targets the template class", () => {
    // Next free id in the general block (…0018 withdrawn, …0025 withdrawn —
    // never reused); the domain-wide block rule above pins the prefix.
    expect(SYSTEM_PROPERTY_UUIDS.hasTemplate).toBe("00000000-0000-0000-0000-000000000026");
    // D1: the relation lives on the class node, multi, targeting templates.
    // M47 (2026-10-07): no bindTo — the retired `class` meta class used to
    // host the binding; the schema is global-scope, values authored on class
    // nodes (the aliasOf precedent). The template filter stays.
    expect(SYSTEM_PROPERTY_SPECS.hasTemplate).toEqual({
      type: "object",
      multi: true,
      targetClassFilter: ["template"],
    });
    // The seeded class manifest no longer carries the `class` meta class.
    expect(SEEDED_SYSTEM_CLASSES).not.toContain("class");
    expect(SYSTEM_CLASS_UUIDS).not.toHaveProperty("class");
  });

  it("templates provenance seed (T3, D1 amendment 2026-10-03): generated-from is instance-side, never class-bound", () => {
    expect(SYSTEM_PROPERTY_UUIDS.generatedFrom).toBe("00000000-0000-0000-0000-000000000027");
    // Instance metadata: no SYSTEM_PROPERTY_SPECS entry (a spec would seed a
    // class binding — the amendment forbids one); the web client authors the
    // schema idempotently (ensureGeneratedFromProperty).
    expect(SYSTEM_PROPERTY_SPECS).not.toHaveProperty("generatedFrom");
    for (const binding of SYSTEM_EXTRA_CLASS_BINDINGS) {
      expect(binding.property).not.toBe("generatedFrom");
    }
  });

  it("node aliases (issue #7): aliasOf is the next general-block id, single-value node-typed, global, coexisting with the text alias", () => {
    // …0029 continues the general block after the text alias (…0028);
    // the domain-wide block/prefix rules above pin the shape.
    expect(SYSTEM_PROPERTY_UUIDS.aliasOf).toBe("00000000-0000-0000-0000-000000000029");
    // Single-value node-typed: NO multi, NO bindTo, NO targetClassFilter —
    // both the carrier and the target are "pages", and page is a render
    // state, not a class, so no binding/filter can express it (client-side
    // enforcement; SCHEMA.md "Node aliases").
    expect(SYSTEM_PROPERTY_SPECS.aliasOf).toEqual({ type: "object" });
    expect(SYSTEM_PROPERTY_DISPLAY_NAMES.aliasOf).toBe("Alias of");
    for (const binding of SYSTEM_EXTRA_CLASS_BINDINGS) {
      expect(binding.property).not.toBe("aliasOf");
    }
    // Coexistence with the text alias — both stay seeded.
    expect(SYSTEM_PROPERTY_UUIDS.alias).toBe("00000000-0000-0000-0000-000000000028");
    expect(SYSTEM_PROPERTY_SPECS.alias).toEqual({ type: "text", multi: true });
  });

  it("meeting/event family seeds (owner reshape directive 2026-10-04: plain seeds — zero wire cost)", () => {
    // The reserved class ids (append-only rule): meeting …039
    // (first slice), then `event` …040 — the calendar family root seeded by
    // the owner's reshape directive.
    expect(SYSTEM_CLASS_UUIDS.meeting).toBe("00000000-0000-0000-0001-000000000039");
    expect(SYSTEM_CLASS_UUIDS.event).toBe("00000000-0000-0000-0001-000000000040");
    expect(SYSTEM_CLASS_ICONS.meeting).toMatch(/^mdi/);
    expect(SYSTEM_CLASS_ICONS.event).toMatch(/^mdi/);
    expect(SEEDED_SYSTEM_CLASSES).toContain("meeting");
    expect(SEEDED_SYSTEM_CLASSES).toContain("event");
    // The reshape: meeting IS-A event via the seeded extends edge.
    expect(SYSTEM_CLASS_EXTENDS.meeting).toEqual(["event"]);
    expect(SYSTEM_CLASS_EXTENDS.event).toBeUndefined();
    // The families continue the workflow-properties block (task family
    // …001–…006; meeting …008–…009 — …007 (meetingDate) withdrew 2026-10-30;
    // event …010 — the pinned block rule above covers …0003-…).
    expect(SYSTEM_PROPERTY_UUIDS).not.toHaveProperty("meetingDate");
    expect(SYSTEM_PROPERTY_SPECS).not.toHaveProperty("meetingDate");
    expect(SYSTEM_PROPERTY_UUIDS.location).toBe("00000000-0000-0000-0003-000000000008");
    expect(SYSTEM_PROPERTY_UUIDS.agenda).toBe("00000000-0000-0000-0003-000000000009");
    expect(SYSTEM_PROPERTY_UUIDS.eventDate).toBe("00000000-0000-0000-0003-000000000010");
    // Amended time-of-day law (2026-10-09): the date bindings are
    // datetime-typed — a value may carry a wall-clock time beside the
    // day-node anchor; full-day (no `time`) stays the default.
    // Seed pin sets slice (2026-10-27, amended by the meetingDate retirement):
    // location pins, agenda stays unpinned (the full declared roster is
    // gated by the pin-set test). Node-row previews slice (2026-11-08):
    // location + eventDate carry the row preview (meeting/trip inherit the
    // date's flag through extends — the preview roster is gated by the
    // declaration test).
    expect(SYSTEM_PROPERTY_SPECS.location).toEqual({ type: "text", bindTo: "meeting", pinned: true, showInNodeRows: true });
    expect(SYSTEM_PROPERTY_SPECS.agenda).toEqual({ type: "text", bindTo: "meeting" });
    expect(SYSTEM_PROPERTY_SPECS.eventDate).toEqual({ type: "datetime", bindTo: "event", showInNodeRows: true });
  });

  it("birthday family seeds (birthday extends event, for persons)", () => {
    // The next reserved class id after event …040; person-typed family, NO
    // birthdayDate (the date rides eventDate through the extends chain).
    expect(SYSTEM_CLASS_UUIDS.birthday).toBe("00000000-0000-0000-0001-000000000041");
    expect(SYSTEM_CLASS_ICONS.birthday).toMatch(/^mdi/);
    expect(SEEDED_SYSTEM_CLASSES).toContain("birthday");
    expect(SYSTEM_CLASS_EXTENDS.birthday).toEqual(["event"]);
    // The family's only own property: the person the birthday is for —
    // object-typed, filter rooted at person (extends-aware validation accepts
    // person + person subclasses; an organization is NOT a birthday target).
    expect(SYSTEM_PROPERTY_UUIDS.birthdayPerson).toBe("00000000-0000-0000-0003-000000000011");
    expect(SYSTEM_PROPERTY_SPECS.birthdayPerson).toEqual({
      type: "object",
      bindTo: "birthday",
      targetClassFilter: ["person"],
    });
    expect(SYSTEM_PROPERTY_UUIDS).not.toHaveProperty("birthdayDate");
    expect(SYSTEM_PROPERTY_SPECS).not.toHaveProperty("birthdayDate");
    // The chip-eligibility row: eventDate re-bound on birthday (mirrors the
    // seed; there must be exactly one such extra binding). The row carries
    // the node-row preview flag (2026-11-08 — a birthday's date reads in
    // the row).
    const extra = SYSTEM_EXTRA_CLASS_BINDINGS.filter(
      (binding) => binding.property === "eventDate" && binding.bindTo === "birthday",
    );
    expect(extra).toEqual([{ property: "eventDate", bindTo: "birthday", showInNodeRows: true }]);
  });

  it("project property seed (2026-10-28): the task→project membership relation — global scope, task binding, multi object filter, hideWhenEmpty, unpinned", () => {
    // The next genuinely-free slot in the workflow-properties block: …001–…006
    // task family, …007–…009 meeting, …010 eventDate, …011 birthdayPerson —
    // no withdrawal markers in this block (…0018/…0025 burned ids live in the
    // …0000- block and stay burned, never reused).
    expect(SYSTEM_PROPERTY_UUIDS.project).toBe("00000000-0000-0000-0003-000000000012");
    // The spec: object-typed ({nodeId} refs), MULTI, filter ["project"],
    // global scope with the class-local binding row on `task` (the
    // url→source precedent), hideWhenEmpty, NO pin (the 2026-10-27 pin
    // ruling declares the roster — project lands in no declared pin set).
    expect(SYSTEM_PROPERTY_SPECS.project).toEqual({
      type: "object",
      multi: true,
      bindTo: "task",
      global: true,
      targetClassFilter: ["project"],
      hideWhenEmpty: true,
    });
    expect(SYSTEM_PROPERTY_DISPLAY_NAMES.project).toBe("Project");
    // The filter names a real seeded system class.
    expect(SEEDED_SYSTEM_CLASSES).toContain("project");
    // Uniqueness against the whole seed block: no id collision anywhere in
    // the property namespace (the burned ids stay burned — the map never
    // reuses a slot).
    const ids = Object.values(SYSTEM_PROPERTY_UUIDS);
    expect(new Set(ids).size).toBe(ids.length);
    // The withdrawn markers never reappear.
    expect(ids).not.toContain("00000000-0000-0000-0000-000000000018");
    expect(ids).not.toContain("00000000-0000-0000-0000-000000000025");
  });

  it("repeat property seed (2026-11-06): the dedicated recurrence property — text RRULE schema, union scope over event+task, one binding row per class", () => {
    // The next genuinely-free slot in the workflow-properties block after
    // project (…012): …013. The superseded taskRecurrence placeholder
    // (…0003-…0006) stays in the UUID map WITHDRAWN — seed ids are never
    // removed or reused (the WITHDRAWN comment itself is review-checked).
    expect(SYSTEM_PROPERTY_UUIDS.repeat).toBe("00000000-0000-0000-0003-000000000013");
    expect(SYSTEM_PROPERTY_UUIDS.taskRecurrence).toBe("00000000-0000-0000-0003-000000000006");
    // The spec: single-value text carrying the RR5 RRULE (the bindTo union —
    // scope is the event+task class list, not one class).
    expect(SYSTEM_PROPERTY_SPECS.repeat).toEqual({ type: "text", bindTo: ["event", "task"] });
    expect(SYSTEM_PROPERTY_DISPLAY_NAMES.repeat).toBe("Repeat");
    // The withdrawn placeholder never had a SPECS entry and stays without one
    // (it is authored through TASK_FAMILY_SEED's applier ensure instead).
    expect(SYSTEM_PROPERTY_SPECS).not.toHaveProperty("taskRecurrence");
    // Uniqueness against the whole seed block.
    const ids = Object.values(SYSTEM_PROPERTY_UUIDS);
    expect(new Set(ids).size).toBe(ids.length);

    // The seed envelopes: one propertySchema.create scoped EXACTLY to
    // [event, task] + one class.property.set binding row per bound class.
    const envelopes = buildSystemSeedEnvelopes(
      (opType, payload, affectedNodeIds) =>
        ({ opType, payload, affectedNodeIds: affectedNodeIds ?? [] }) as unknown as Envelope,
    );
    const create = envelopes.find(
      (envelope) =>
        envelope.opType === "propertySchema.create" &&
        (envelope.payload as { propertySchemaId: string }).propertySchemaId ===
          SYSTEM_PROPERTY_UUIDS.repeat,
    );
    expect(create).toBeDefined();
    expect(create!.payload).toEqual({
      propertySchemaId: SYSTEM_PROPERTY_UUIDS.repeat,
      name: "Repeat",
      type: "text",
      multi: false,
      scopeClassIds: [SYSTEM_CLASS_UUIDS.event, SYSTEM_CLASS_UUIDS.task],
    });
    const bindings = envelopes.filter(
      (envelope) =>
        envelope.opType === "class.property.set" &&
        (envelope.payload as { propertySchemaId: string }).propertySchemaId ===
          SYSTEM_PROPERTY_UUIDS.repeat,
    );
    // One row per bound class, in spec order, bare payloads (no pin — repeat
    // lands in no declared pin set).
    expect(bindings.map((binding) => (binding.payload as { classId: string }).classId)).toEqual([
      SYSTEM_CLASS_UUIDS.event,
      SYSTEM_CLASS_UUIDS.task,
    ]);
    for (const binding of bindings) {
      expect(binding.payload).toEqual({
        classId: (binding.payload as { classId: string }).classId,
        propertySchemaId: SYSTEM_PROPERTY_UUIDS.repeat,
      });
    }
  });

  it("parentlessRole block seed pins the flagged roster verbatim", () => {
    // Every flagged class is a seeded class; meeting/birthday are deliberately
    // ABSENT — they inherit the demote through `event` via SYSTEM_CLASS_EXTENDS
    // (the effective flag derives at read time; one-way demote).
    expect([...SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK].sort()).toEqual(
      [
        "asset",
        "card",
        "cloze",
        "code",
        "comment",
        "definition",
        "event",
        "highlight",
        "idea",
        "query",
        "table",
        "task",
        "template",
        "quote",
      ].sort(),
    );
    for (const name of SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK) {
      expect(SEEDED_SYSTEM_CLASSES).toContain(name);
    }
    expect(SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK.has("meeting")).toBe(false);
    expect(SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK.has("birthday")).toBe(false);
    expect(SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK.has("source")).toBe(false);
    expect(SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK.has("note")).toBe(false);
    expect(SYSTEM_CLASS_PARENTLESS_ROLE_BLOCK.has("whiteboard")).toBe(false);
    expect(SYSTEM_CLASS_EXTENDS.meeting).toEqual(["event"]);
    expect(SYSTEM_CLASS_EXTENDS.birthday).toEqual(["event"]);
  });

  it("displayTemplate seed manifest pins the template roster verbatim", () => {
    // `source` ships the citekey-centric header template; the seven
    // media-type classes opt OUT explicitly ("" — their designed chrome
    // shows cover art instead). Every other roster class is ABSENT — it
    // inherits the base's template through SYSTEM_CLASS_EXTENDS (the
    // effective template derives at read time; extends-aware).
    expect(SYSTEM_CLASS_DISPLAY_TEMPLATES).toEqual({
      source: "@{{citekey}}",
      film: "",
      tv_broadcast: "",
      audio_recording: "",
      radio_broadcast: "",
      podcast: "",
      video_recording: "",
      book: "",
    });
    for (const name of Object.keys(SYSTEM_CLASS_DISPLAY_TEMPLATES)) {
      expect(SEEDED_SYSTEM_CLASSES).toContain(name);
    }
    // Sibling source-family members inherit — they must NOT pin.
    expect(SYSTEM_CLASS_DISPLAY_TEMPLATES).not.toHaveProperty("journal_article");
    expect(SYSTEM_CLASS_DISPLAY_TEMPLATES).not.toHaveProperty("song");
    expect(SYSTEM_CLASS_DISPLAY_TEMPLATES).not.toHaveProperty("web_page");
  });

  it("cover is not bound to source anywhere in the seed manifest (a cover makes no sense on sources)", () => {
    for (const binding of SYSTEM_EXTRA_CLASS_BINDINGS) {
      expect(binding.property === "cover" && binding.bindTo === "source").toBe(false);
    }
  });

  it("system display names: normal wording for every system class and property", async () => {
    // Completeness: exactly one display name per seed key — the manifest
    // must never lag a new seed.
    expect(Object.keys(SYSTEM_CLASS_DISPLAY_NAMES).sort()).toEqual(
      Object.keys(SYSTEM_CLASS_UUIDS).sort(),
    );
    expect(Object.keys(SYSTEM_PROPERTY_DISPLAY_NAMES).sort()).toEqual(
      Object.keys(SYSTEM_PROPERTY_UUIDS).sort(),
    );
    const classNames = Object.values(SYSTEM_CLASS_DISPLAY_NAMES);
    const propertyNames = Object.values(SYSTEM_PROPERTY_DISPLAY_NAMES);
    // Display names are unique (no two seeds collapse into one label).
    expect(new Set(classNames).size).toBe(classNames.length);
    expect(new Set(propertyNames).size).toBe(propertyNames.length);
    for (const label of [...classNames, ...propertyNames]) {
      expect(label.length).toBeGreaterThan(0);
      // Normal wording: no camelCase runs, no snake_case, no kebab-case.
      expect(label).not.toMatch(/[a-z][A-Z]/);
      expect(label).not.toMatch(/[_-]/);
    }
    // The owner's canonical examples.
    expect(SYSTEM_CLASS_DISPLAY_NAMES.tv_series).toBe("TV series");
    expect(SYSTEM_PROPERTY_DISPLAY_NAMES.publicationDate).toBe("Publication date");
    // The task-family entries mirror the applier-side TASK_FAMILY_SEED names.
    const { TASK_FAMILY_SEED } = await import("../src/index.js");
    for (const entry of TASK_FAMILY_SEED) {
      expect(SYSTEM_PROPERTY_DISPLAY_NAMES[entry.property]).toBe(entry.name);
    }
  });

  it("systemClassAncestors encodes the Features-tab gating semantics (event-family reshape + birthday)", () => {
    // Disabling event disables meeting WITH it (child sees the ancestor)…
    expect(systemClassAncestors("meeting").has("event")).toBe(true);
    // …and birthday disables with event the same way (sibling child)…
    expect(systemClassAncestors("birthday").has("event")).toBe(true);
    // …while disabling a child alone leaves event live (no reverse edge), and
    // the children don't gate each other.
    expect(systemClassAncestors("event").size).toBe(0);
    expect(systemClassAncestors("meeting").has("birthday")).toBe(false);
    expect(systemClassAncestors("birthday").has("meeting")).toBe(false);
    // Multi-hop + sibling families unaffected.
    expect(systemClassAncestors("book").has("source")).toBe(true);
    expect(systemClassAncestors("meeting").has("source")).toBe(false);
    expect(systemClassAncestors("meeting").has("task")).toBe(false);
    expect(systemClassAncestors("task").size).toBe(0);
    // The web page IS a source: web_page inherits the ancestor (the sources
    // toggle cascades to it); source does not see the child.
    expect(systemClassAncestors("web_page").has("source")).toBe(true);
    expect(systemClassAncestors("source").has("web_page")).toBe(false);
    // Persons stay always-on: the birthday family's person-typed filter does
    // NOT make person part of the event hierarchy (no person gating).
    expect(systemClassAncestors("person").has("event")).toBe(false);
    expect(systemClassAncestors("birthday").has("person")).toBe(false);
  });
});

describe("displayTemplate placeholder parsing and validation", () => {
  it("parseDisplayTemplate extracts placeholder schema names, trimmed", () => {
    expect(parseDisplayTemplate("@{{citekey}}")).toEqual(["citekey"]);
    expect(parseDisplayTemplate("{{authors}} ({{year}})")).toEqual(["authors", "year"]);
    expect(parseDisplayTemplate("no placeholders here")).toEqual([]);
    // Whitespace inside the braces is tolerated (trimmed to the name).
    expect(parseDisplayTemplate("{{ citekey }}\t{{authors}}")).toEqual(["citekey", "authors"]);
  });

  it("validateDisplayTemplate passes when every placeholder is an available schema name", () => {
    const available = new Set(["citekey", "authors", "year"]);
    expect(() => validateDisplayTemplate("@{{citekey}}", available)).not.toThrow();
    expect(() => validateDisplayTemplate("{{authors}} ({{year}})", available)).not.toThrow();
    expect(() => validateDisplayTemplate("plain text, no placeholders", available)).not.toThrow();
  });

  it("validateDisplayTemplate folds the placeholder before the set lookup (case-insensitive)", () => {
    // The caller passes the available names folded (lowercase); a placeholder
    // in any casing resolves — the render seam's dual-key contract.
    const available = new Set(["citekey", "publicationdate", "authors"]);
    expect(() => validateDisplayTemplate("@{{Citekey}}", available)).not.toThrow();
    expect(() => validateDisplayTemplate("{{publicationDate}}", available)).not.toThrow();
    expect(() => validateDisplayTemplate("{{DOI}}", new Set(["doi"]))).not.toThrow();
    // Still rejects an unknown name in ANY casing.
    expect(() => validateDisplayTemplate("{{Nope}}", available)).toThrow(DisplayTemplateError);
  });

  it("validateDisplayTemplate throws DisplayTemplateError listing unknown placeholders", () => {
    const available = new Set(["citekey"]);
    expect(() => validateDisplayTemplate("@{{citeke}}", available)).toThrow(DisplayTemplateError);
    expect(() => validateDisplayTemplate("{{authors}} ({{year}})", available)).toThrow(
      /authors.*year/,
    );
    // The manifest's own template always validates against the source family.
    expect(() =>
      validateDisplayTemplate("@{{citekey}}", new Set(["citekey", "authors"])),
    ).not.toThrow();
  });

  it("validateDisplayTemplate throws on empty placeholders", () => {
    expect(() => validateDisplayTemplate("{{}}", new Set(["citekey"]))).toThrow(DisplayTemplateError);
    expect(() => validateDisplayTemplate("{{  }}", new Set(["citekey"]))).toThrow(
      DisplayTemplateError,
    );
  });

  it("validateDisplayTemplate throws on a non-string template", () => {
    expect(() =>
      validateDisplayTemplate(null as unknown as string, new Set(["citekey"])),
    ).toThrow(DisplayTemplateError);
    expect(() =>
      validateDisplayTemplate(42 as unknown as string, new Set(["citekey"])),
    ).toThrow(DisplayTemplateError);
  });
});

describe("SYSTEM_SOURCE_CLASS_BINDINGS (source-library slice 1, task 5; skip list emptied 2026-11-02)", () => {
  // The FULL expected per-class binding table — mechanically derived from
  // `zotero/zotero-schema`'s itemTypes field lists (the task-snapshot JSON):
  // every Zotero field maps to its pool key (abstractNote→abstract,
  // type→workType, ISSN→issn), minus `title` (title-is-content), `citationKey`,
  // and the source-base family riding SYSTEM_PROPERTY_SPECS bindTo (authors/
  // linkedAuthors/editors/doi/isbn/publicationDate/publisher/citekey/url/
  // attachments/pmid/pmcid) — after the 2026-11-02 full-alignment slice
  // NOTHING else is skipped: the 31 pool properties added in that slice bind
  // every remaining Zotero field, the legal-case set (caseName/court/
  // docketNumber/reporter/reporterVolume/firstPage/dateDecided) riding
  // `document`, Zotero's `case` fallback. This object IS the spec's data — a
  // Zotero schema update forces a conscious decision here. Judgment calls
  // (kept classes without an exact Zotero counterpart): song ← audioRecording,
  // tv_series ← tvBroadcast, conference ← the conferencePaper + presentation
  // union.
  const expected: Record<string, readonly string[]> = {
    artwork: ["abstract", "accessDate", "archive", "archiveLocation", "artworkMedium", "artworkSize", "callNumber", "eventPlace", "extra", "language", "libraryCatalog", "rights", "shortTitle"],
    audio_recording: ["abstract", "accessDate", "archive", "archiveLocation", "audioRecordingFormat", "callNumber", "extra", "label", "language", "libraryCatalog", "numberOfVolumes", "place", "rights", "runningTime", "seriesTitle", "shortTitle", "volume"],
    bill: ["abstract", "accessDate", "billNumber", "code", "codePages", "codeVolume", "extra", "history", "language", "legislativeBody", "rights", "section", "session", "shortTitle"],
    blog_post: ["abstract", "accessDate", "blogTitle", "extra", "issn", "language", "rights", "shortTitle", "websiteType"],
    book: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "edition", "extra", "format", "issn", "language", "libraryCatalog", "numPages", "numberOfVolumes", "originalDate", "originalPlace", "originalPublisher", "place", "rights", "series", "seriesNumber", "shortTitle", "volume"],
    book_section: ["abstract", "accessDate", "archive", "archiveLocation", "bookTitle", "callNumber", "edition", "extra", "format", "issn", "language", "libraryCatalog", "numberOfVolumes", "originalDate", "originalPlace", "originalPublisher", "pages", "place", "rights", "series", "seriesNumber", "shortTitle", "volume"],
    computer_program: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "company", "extra", "libraryCatalog", "place", "programmingLanguage", "rights", "seriesTitle", "shortTitle", "system", "versionNumber"],
    conference: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "conferenceName", "eventPlace", "extra", "issn", "issue", "language", "libraryCatalog", "meetingName", "numberOfVolumes", "pages", "place", "presentationType", "proceedingsTitle", "rights", "series", "seriesNumber", "sessionTitle", "shortTitle", "volume"],
    conference_paper: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "conferenceName", "eventPlace", "extra", "issn", "issue", "language", "libraryCatalog", "numberOfVolumes", "pages", "place", "proceedingsTitle", "rights", "series", "seriesNumber", "shortTitle", "volume"],
    dataset: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "extra", "format", "identifier", "language", "libraryCatalog", "repository", "repositoryLocation", "rights", "shortTitle", "versionNumber", "workType"],
    dictionary_entry: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "dictionaryTitle", "edition", "extra", "language", "libraryCatalog", "numberOfVolumes", "pages", "place", "rights", "series", "seriesNumber", "shortTitle", "volume"],
    document: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "caseName", "court", "dateDecided", "docketNumber", "extra", "firstPage", "language", "libraryCatalog", "place", "reporter", "reporterVolume", "rights", "shortTitle", "workType"],
    email: ["abstract", "accessDate", "extra", "language", "rights", "shortTitle", "subject"],
    encyclopedia_article: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "edition", "encyclopediaTitle", "extra", "language", "libraryCatalog", "numberOfVolumes", "pages", "place", "rights", "series", "seriesNumber", "shortTitle", "volume"],
    film: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "distributor", "extra", "genre", "language", "libraryCatalog", "place", "rights", "runningTime", "shortTitle", "videoRecordingFormat"],
    forum_post: ["abstract", "accessDate", "extra", "forumTitle", "language", "postType", "rights", "shortTitle"],
    hearing: ["abstract", "accessDate", "committee", "documentNumber", "extra", "history", "language", "legislativeBody", "numberOfVolumes", "pages", "place", "rights", "session", "shortTitle"],
    instant_message: ["abstract", "accessDate", "extra", "language", "rights", "shortTitle"],
    interview: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "extra", "interviewMedium", "language", "libraryCatalog", "place", "rights", "shortTitle"],
    journal_article: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "extra", "issn", "issue", "journalAbbreviation", "language", "libraryCatalog", "pages", "partNumber", "partTitle", "place", "publicationTitle", "rights", "section", "series", "seriesText", "seriesTitle", "shortTitle", "volume"],
    letter: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "eventPlace", "extra", "language", "letterType", "libraryCatalog", "rights", "shortTitle"],
    magazine_article: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "extra", "issn", "issue", "language", "libraryCatalog", "pages", "place", "publicationTitle", "rights", "shortTitle", "volume"],
    manuscript: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "extra", "institution", "language", "libraryCatalog", "manuscriptType", "numPages", "number", "place", "rights", "shortTitle"],
    map: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "edition", "extra", "language", "libraryCatalog", "mapType", "place", "rights", "scale", "seriesTitle", "shortTitle"],
    newspaper_article: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "edition", "extra", "issn", "issue", "language", "libraryCatalog", "pages", "place", "publicationTitle", "rights", "section", "shortTitle", "volume"],
    patent: ["abstract", "accessDate", "applicationNumber", "assignee", "country", "extra", "filingDate", "issueDate", "issuingAuthority", "language", "legalStatus", "pages", "patentNumber", "place", "priorityDate", "priorityNumbers", "references", "rights", "shortTitle"],
    podcast: ["abstract", "accessDate", "audioFileType", "episodeNumber", "extra", "language", "place", "rights", "runningTime", "seriesTitle", "shortTitle"],
    preprint: ["abstract", "accessDate", "archive", "archiveID", "archiveLocation", "callNumber", "extra", "genre", "language", "libraryCatalog", "place", "repository", "rights", "series", "seriesNumber", "shortTitle"],
    presentation: ["abstract", "accessDate", "extra", "language", "meetingName", "place", "presentationType", "rights", "series", "sessionTitle", "shortTitle"],
    radio_broadcast: ["abstract", "accessDate", "archive", "archiveLocation", "audioRecordingFormat", "callNumber", "episodeNumber", "extra", "language", "libraryCatalog", "network", "place", "programTitle", "rights", "runningTime", "shortTitle"],
    report: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "extra", "institution", "issn", "language", "libraryCatalog", "pages", "place", "reportNumber", "reportType", "rights", "seriesNumber", "seriesTitle", "shortTitle"],
    song: ["abstract", "accessDate", "archive", "archiveLocation", "audioRecordingFormat", "callNumber", "extra", "label", "language", "libraryCatalog", "numberOfVolumes", "place", "rights", "runningTime", "seriesTitle", "shortTitle", "volume"],
    standard: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "committee", "edition", "extra", "language", "libraryCatalog", "numPages", "number", "organization", "partNumber", "partTitle", "place", "rights", "shortTitle", "status", "versionNumber", "workType"],
    statute: ["abstract", "accessDate", "code", "codeNumber", "dateEnacted", "extra", "history", "language", "nameOfAct", "pages", "publicLawNumber", "rights", "section", "session", "shortTitle"],
    thesis: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "extra", "issn", "language", "libraryCatalog", "numPages", "place", "rights", "series", "seriesNumber", "shortTitle", "thesisType", "university"],
    tv_broadcast: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "episodeNumber", "extra", "language", "libraryCatalog", "network", "place", "programTitle", "rights", "runningTime", "shortTitle", "videoRecordingFormat"],
    tv_series: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "episodeNumber", "extra", "language", "libraryCatalog", "network", "place", "programTitle", "rights", "runningTime", "shortTitle", "videoRecordingFormat"],
    video_recording: ["abstract", "accessDate", "archive", "archiveLocation", "callNumber", "extra", "language", "libraryCatalog", "numberOfVolumes", "place", "rights", "runningTime", "seriesTitle", "shortTitle", "studio", "videoRecordingFormat", "volume"],
    web_page: ["abstract", "accessDate", "extra", "language", "place", "rights", "shortTitle", "websiteTitle", "websiteType"],
  };

  it("pins the full 39-class table verbatim (key set included)", () => {
    expect(SYSTEM_SOURCE_CLASS_BINDINGS).toEqual(expected);
    expect(Object.keys(SYSTEM_SOURCE_CLASS_BINDINGS)).toHaveLength(39);
  });

  it("every listed property is a real SystemPropertyName; the source base is never repeated; per-class lists are sorted", () => {
    const base = new Set([
      "authors", "linkedAuthors", "editors", "doi", "isbn", "publicationDate",
      "publisher", "citekey", "url", "attachments",
    ]);
    for (const [cls, fields] of Object.entries(expected)) {
      expect(SYSTEM_CLASS_UUIDS, `${cls} must be a real system class`).toHaveProperty(cls);
      expect(fields, `${cls} list must be sorted`).toEqual([...fields].sort());
      for (const f of fields) {
        expect(SYSTEM_PROPERTY_UUIDS, `${cls}.${f} must be a real SystemPropertyName`).toHaveProperty(f);
        expect(base.has(f), `${cls} must not repeat the source base (${f})`).toBe(false);
      }
    }
  });

  it("no class lists a field its Zotero type does not have (EVERY class, raw schema v45 field lists)", () => {
    // Raw `itemTypes[].fields` lists for ALL 37 citable Zotero types +
    // `case`, copied verbatim from `zotero/zotero-schema` v45 (the
    // derivation snapshot; the 12 previous hand-copied spot lists matched
    // v45 exactly). Full coverage — not a spot sample — so a binding can
    // never reference a field its Zotero type lacks (renames applied at
    // the check, so abstract/workType/issn look up abstractNote/type/ISSN).
    const rawZoteroFields: Record<string, readonly string[]> = {
      artwork: ["title", "abstractNote", "artworkMedium", "artworkSize", "date", "eventPlace", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      audioRecording: ["title", "abstractNote", "audioRecordingFormat", "seriesTitle", "volume", "numberOfVolumes", "label", "place", "date", "runningTime", "ISBN", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      bill: ["title", "abstractNote", "billNumber", "code", "codeVolume", "section", "codePages", "legislativeBody", "session", "history", "date", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
      blogPost: ["title", "abstractNote", "blogTitle", "websiteType", "date", "DOI", "citationKey", "url", "accessDate", "ISSN", "shortTitle", "language", "rights", "extra"],
      book: ["title", "abstractNote", "series", "seriesNumber", "volume", "numberOfVolumes", "edition", "date", "publisher", "place", "originalDate", "originalPublisher", "originalPlace", "format", "numPages", "ISBN", "DOI", "citationKey", "url", "accessDate", "ISSN", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      bookSection: ["title", "abstractNote", "bookTitle", "series", "seriesNumber", "volume", "numberOfVolumes", "edition", "date", "publisher", "place", "originalDate", "originalPublisher", "originalPlace", "format", "pages", "ISBN", "DOI", "citationKey", "url", "accessDate", "ISSN", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      // Zotero's legal-case type — no Notees class; its fields ride the
      // `document` fallback (full-alignment slice, 2026-11-02). v45 case
      // carries no `title` (caseName is the title).
      case: ["caseName", "abstractNote", "court", "dateDecided", "docketNumber", "reporter", "reporterVolume", "firstPage", "history", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
      computerProgram: ["title", "abstractNote", "seriesTitle", "versionNumber", "date", "system", "company", "place", "programmingLanguage", "rights", "citationKey", "url", "accessDate", "DOI", "ISBN", "archive", "archiveLocation", "libraryCatalog", "callNumber", "shortTitle", "extra"],
      conferencePaper: ["title", "abstractNote", "proceedingsTitle", "conferenceName", "publisher", "place", "date", "eventPlace", "volume", "issue", "numberOfVolumes", "pages", "series", "seriesNumber", "DOI", "ISBN", "citationKey", "url", "accessDate", "ISSN", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      dataset: ["title", "abstractNote", "identifier", "type", "versionNumber", "date", "repository", "repositoryLocation", "format", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      dictionaryEntry: ["title", "abstractNote", "dictionaryTitle", "series", "seriesNumber", "volume", "numberOfVolumes", "edition", "date", "publisher", "place", "pages", "ISBN", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      document: ["title", "abstractNote", "type", "date", "publisher", "place", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      email: ["subject", "abstractNote", "date", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
      encyclopediaArticle: ["title", "abstractNote", "encyclopediaTitle", "series", "seriesNumber", "volume", "numberOfVolumes", "edition", "date", "publisher", "place", "pages", "ISBN", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      film: ["title", "abstractNote", "distributor", "place", "date", "genre", "videoRecordingFormat", "runningTime", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      forumPost: ["title", "abstractNote", "forumTitle", "postType", "date", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
      hearing: ["title", "abstractNote", "committee", "publisher", "numberOfVolumes", "documentNumber", "pages", "legislativeBody", "session", "history", "date", "place", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
      instantMessage: ["title", "abstractNote", "date", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
      interview: ["title", "abstractNote", "interviewMedium", "date", "publisher", "place", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      journalArticle: ["title", "abstractNote", "publicationTitle", "publisher", "place", "date", "volume", "issue", "section", "partNumber", "partTitle", "pages", "series", "seriesTitle", "seriesText", "journalAbbreviation", "DOI", "citationKey", "url", "accessDate", "PMID", "PMCID", "ISSN", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      letter: ["title", "abstractNote", "letterType", "date", "eventPlace", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      magazineArticle: ["title", "abstractNote", "publicationTitle", "publisher", "place", "date", "volume", "issue", "pages", "ISSN", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      manuscript: ["title", "abstractNote", "manuscriptType", "institution", "place", "date", "numPages", "number", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      map: ["title", "abstractNote", "mapType", "scale", "seriesTitle", "edition", "publisher", "place", "date", "DOI", "ISBN", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      newspaperArticle: ["title", "abstractNote", "publicationTitle", "publisher", "place", "date", "volume", "issue", "edition", "section", "pages", "ISSN", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      patent: ["title", "abstractNote", "place", "country", "assignee", "issuingAuthority", "patentNumber", "filingDate", "pages", "applicationNumber", "priorityNumbers", "issueDate", "priorityDate", "references", "legalStatus", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
      podcast: ["title", "abstractNote", "seriesTitle", "episodeNumber", "audioFileType", "date", "publisher", "place", "runningTime", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
      preprint: ["title", "abstractNote", "genre", "repository", "archiveID", "place", "date", "series", "seriesNumber", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      presentation: ["title", "abstractNote", "presentationType", "date", "meetingName", "place", "series", "sessionTitle", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
      radioBroadcast: ["title", "abstractNote", "programTitle", "episodeNumber", "audioRecordingFormat", "network", "place", "date", "runningTime", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      report: ["title", "abstractNote", "reportNumber", "reportType", "institution", "place", "date", "seriesTitle", "seriesNumber", "pages", "DOI", "ISBN", "citationKey", "url", "accessDate", "ISSN", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      standard: ["title", "abstractNote", "organization", "committee", "type", "number", "versionNumber", "edition", "status", "date", "publisher", "place", "partNumber", "partTitle", "ISBN", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "numPages", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      statute: ["nameOfAct", "abstractNote", "code", "codeNumber", "publicLawNumber", "dateEnacted", "pages", "section", "session", "history", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
      thesis: ["title", "abstractNote", "thesisType", "university", "place", "date", "series", "seriesNumber", "numPages", "DOI", "ISBN", "citationKey", "url", "accessDate", "ISSN", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      tvBroadcast: ["title", "abstractNote", "programTitle", "episodeNumber", "videoRecordingFormat", "network", "place", "date", "runningTime", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      videoRecording: ["title", "abstractNote", "videoRecordingFormat", "seriesTitle", "volume", "numberOfVolumes", "studio", "place", "date", "runningTime", "ISBN", "DOI", "citationKey", "url", "accessDate", "archive", "archiveLocation", "shortTitle", "language", "libraryCatalog", "callNumber", "rights", "extra"],
      webpage: ["title", "abstractNote", "websiteTitle", "websiteType", "date", "publisher", "place", "DOI", "citationKey", "url", "accessDate", "shortTitle", "language", "rights", "extra"],
    };
    const RENAMED: Record<string, string> = { abstract: "abstractNote", workType: "type", issn: "ISSN" };
    // EVERY class → the Zotero type(s) backing it (1:1 via
    // ZOTERO_ITEM_TYPE_TO_CLASS; the judgment-call kept classes map onto
    // their counterparts: song ← audioRecording, tv_series ← tvBroadcast,
    // conference ← the conferencePaper + presentation union, and
    // document additionally carries `case`'s legal fields).
    const SPOT: Record<string, readonly string[]> = {
      audio_recording: ["audioRecording"],
      artwork: ["artwork"],
      bill: ["bill"],
      blog_post: ["blogPost"],
      book: ["book"],
      book_section: ["bookSection"],
      computer_program: ["computerProgram"],
      conference: ["conferencePaper", "presentation"],
      conference_paper: ["conferencePaper"],
      dataset: ["dataset"],
      dictionary_entry: ["dictionaryEntry"],
      document: ["document", "case"],
      email: ["email"],
      encyclopedia_article: ["encyclopediaArticle"],
      film: ["film"],
      forum_post: ["forumPost"],
      hearing: ["hearing"],
      instant_message: ["instantMessage"],
      interview: ["interview"],
      journal_article: ["journalArticle"],
      letter: ["letter"],
      magazine_article: ["magazineArticle"],
      manuscript: ["manuscript"],
      map: ["map"],
      newspaper_article: ["newspaperArticle"],
      patent: ["patent"],
      podcast: ["podcast"],
      preprint: ["preprint"],
      presentation: ["presentation"],
      radio_broadcast: ["radioBroadcast"],
      report: ["report"],
      song: ["audioRecording"],
      standard: ["standard"],
      statute: ["statute"],
      thesis: ["thesis"],
      tv_broadcast: ["tvBroadcast"],
      tv_series: ["tvBroadcast"],
      video_recording: ["videoRecording"],
      web_page: ["webpage"],
    };
    expect(Object.keys(SPOT).sort()).toEqual(Object.keys(expected).sort());
    for (const [cls, types] of Object.entries(SPOT)) {
      const raw = new Set(types.flatMap((t) => rawZoteroFields[t]));
      for (const f of expected[cls]!) {
        expect(raw.has(RENAMED[f] ?? f), `${cls}.${f} must exist on its Zotero type(s)`).toBe(true);
      }
    }
  });
});

describe("deriveDisplayName", () => {
  // A parentless non-class node: document chrome, title-is-content.
  const page = { id: "p1", isClass: false, isEmbedded: false, parentId: null };

  it("content title is trimmed and truncated to the display budget", () => {
    expect(
      deriveDisplayName({ ...page, contentAst: [{ type: "text", text: "  The Republic  " }] }),
    ).toBe("The Republic");
    expect(
      deriveDisplayName({ ...page, contentAst: [{ type: "text", text: "x".repeat(200) }] }),
    ).toHaveLength(80);
  });

  it("fullTitleOf returns the complete title (no display budget); deriveDisplayName stays capped", () => {
    // node links and mention chips read the whole title —
    // dense chrome keeps the capped display name.
    const long = "y".repeat(200);
    expect(fullTitleOf({ ...page, contentAst: [{ type: "text", text: long }] })).toBe(long);
    expect(
      deriveDisplayName({ ...page, contentAst: [{ type: "text", text: long }] }),
    ).toBe(long.slice(0, DISPLAY_NAME_MAX));
    // Exactly-at-budget content is identical through both reads.
    const exact = "z".repeat(DISPLAY_NAME_MAX);
    expect(fullTitleOf({ ...page, contentAst: [{ type: "text", text: exact }] })).toBe(exact);
    expect(deriveDisplayName({ ...page, contentAst: [{ type: "text", text: exact }] })).toBe(exact);
  });

  it("fullTitleOf keeps the date-node formatting branch intact", () => {
    const dayClass = "00000000-0000-0000-0001-000000000005";
    expect(
      fullTitleOf({
        id: "d1",
        classIds: [dayClass],
        contentAst: [{ type: "text", text: "20290627" }],
      }),
    ).toBe("2029/06/27");
    expect(
      fullTitleOf({
        id: "d2",
        classIds: ["00000000-0000-0000-0001-000000000003"],
        contentAst: [{ type: "text", text: "20290000" }],
      }),
    ).toBe("2029");
  });

  it("flattens markdown link/image titles to their visible text (title-is-content)", () => {
    // The display-name derivation strips markdown link/image syntax to its
    // text (owner papercut — a web source titled `[label](url)` showed the
    // raw bracket syntax in the hub's Title column). Plain text is
    // untouched; the flatten rides the conservative link grammar
    // (non-linkable hrefs stay literal).
    expect(
      deriveDisplayName({
        ...page,
        contentAst: [{ type: "text", text: "[¡Imprime en 3D](https://makerworld.com/models/1)" }],
      }),
    ).toBe("¡Imprime en 3D");
    expect(
      fullTitleOf({
        ...page,
        contentAst: [{ type: "text", text: "![A chart](https://example.com/c.png) notes" }],
      }),
    ).toBe("A chart notes");
    expect(
      deriveDisplayName({
        ...page,
        contentAst: [{ type: "text", text: "Notes [draft] with (parens)" }],
      }),
    ).toBe("Notes [draft] with (parens)");
    expect(
      deriveDisplayName({
        ...page,
        contentAst: [{ type: "text", text: "[x](javascript:alert)" }],
      }),
    ).toBe("[x](javascript:alert)");
  });

  it("falls back to the content excerpt for unnamed blocks", () => {
    const ast: ContentAst = [
      { type: "text", text: "Kuhn argues that paradigms" },
      { type: "typed_link", verb: "cites", text: "cites" },
      // A label-less mention excerpts to nothing without a resolver (the
      // no-stored-link-text ruling — the wire carries no text to flatten).
      { type: "mention", targetNodeId: "0192a000-0000-7000-8000-000000000011" },
    ];
    expect(
      deriveDisplayName({ id: "b1", isClass: false, isEmbedded: true, parentId: "p1", contentAst: ast }),
    ).toBe("Kuhn argues that paradigms cites");
    // The caller's resolver supplies the target's current name.
    expect(
      deriveDisplayName(
        { id: "b1", isClass: false, isEmbedded: true, parentId: "p1", contentAst: ast },
        undefined,
        (targetId) => (targetId.endsWith("0011") ? "Structure" : null),
      ),
    ).toBe("Kuhn argues that paradigms cites Structure");
  });

  it("prefers mention customLabel, resolves via the caller, recurses quotes, skips structural tokens", () => {
    const ast: ContentAst = [
      { type: "quote", children: [{ type: "text", text: "quoted line" }] },
      { type: "mention", targetNodeId: "0192a000-0000-7000-8000-000000000011", customLabel: "the Republic" },
      { type: "embed_ref", nodeId: "0192a000-0000-7000-8000-000000000099" },
      { type: "whiteboard", layout: {} },
    ];
    expect(plainTextExcerpt(ast)).toBe("quoted line the Republic");
    // The customLabel wins over the resolver; a bare mention resolves.
    expect(
      plainTextExcerpt(
        [
          { type: "mention", targetNodeId: "0192a000-0000-7000-8000-000000000011", customLabel: "the Republic" },
          { type: "mention", targetNodeId: "0192a000-0000-7000-8000-000000000022" },
        ],
        undefined,
        (targetId) => (targetId.endsWith("0022") ? "current name" : null),
      ),
    ).toBe("the Republic current name");
  });

  it("returns empty string when there is nothing to derive (caller falls back to id)", () => {
    expect(
      deriveDisplayName({ id: "b2", isClass: false, isEmbedded: true, parentId: "p1", contentAst: [] }),
    ).toBe("");
    expect(deriveDisplayName({ ...page })).toBe("");
  });

  it("class chips contribute their one-off displayText (name-only titles resolve client-side)", () => {
    // The chip's LABEL is the class's current name — graph state this pure
    // helper cannot resolve. A chip carrying its own wording contributes it;
    // a bare chip excerpts to "" unless the caller passes a resolver.
    expect(
      plainTextExcerpt([
        { type: "text", text: "via" },
        { type: "class_link", classId: "0192a000-0000-7000-8000-0000000000c1", displayText: "the source" },
      ]),
    ).toBe("via the source");
    expect(
      deriveDisplayName({
        id: "b3",
        isClass: false,
        isEmbedded: true,
        parentId: "p1",
        contentAst: [{ type: "class_link", classId: "0192a000-0000-7000-8000-0000000000c1" }],
      }),
    ).toBe("");
  });

  it("class chips resolve through an optional caller-supplied resolver", () => {
    const resolve = (classId: string): string | null =>
      classId.endsWith("c1") ? "contract" : null;
    expect(
      plainTextExcerpt(
        [
          { type: "class_link", classId: "0192a000-0000-7000-8000-0000000000c1" },
          { type: "text", text: "entre GMI" },
          { type: "class_link", classId: "0192a000-0000-7000-8000-00000000dead" },
        ],
        resolve,
      ),
    ).toBe("contract entre GMI");
    expect(
      deriveDisplayName(
        {
          id: "b4",
          isClass: false,
          isEmbedded: true,
          parentId: "p1",
          contentAst: [{ type: "class_link", classId: "0192a000-0000-7000-8000-0000000000c1" }],
        },
        resolve,
      ),
    ).toBe("contract");
    // One-off displayText still wins over the resolved name.
    expect(
      plainTextExcerpt(
        [{ type: "class_link", classId: "0192a000-0000-7000-8000-0000000000c1", displayText: "the source" }],
        resolve,
      ),
    ).toBe("the source");
  });

  it("headings recurse like quotes: the excerpt flattens them and stringify does NOT survive them", () => {
    const headingAst: ContentAst = [
      {
        type: "heading",
        children: [
          { type: "text", text: "The argument" },
          { type: "hard_break" },
          { type: "text", text: "restated" },
        ],
      },
    ];
    expect(plainTextExcerpt(headingAst)).toBe("The argument restated");
    // A block→page promotion flattens the heading to plain text (heading is
    // structure, not a survivor like whiteboard/query/code_block).
    expect(stringifyContentAst(headingAst)).toEqual([{ type: "text", text: "The argument restated" }]);
    expect(isTextOnlyContent(headingAst)).toBe(false);
  });
});

describe("isRuleContent — the display-time horizontal-rule derivation", () => {
  it("accepts exactly one plain text run equal to ---", () => {
    expect(isRuleContent([{ type: "text", text: "---" }])).toBe(true);
    // The wire grammar's explicit "no marks" is still no marks.
    expect(isRuleContent([{ type: "text", text: "---", marks: [] }])).toBe(true);
  });

  it("rejects near misses — no whitespace tolerance, no partial matches", () => {
    expect(isRuleContent([{ type: "text", text: "--" }])).toBe(false);
    expect(isRuleContent([{ type: "text", text: "----" }])).toBe(false);
    expect(isRuleContent([{ type: "text", text: "--- x" }])).toBe(false);
    expect(isRuleContent([{ type: "text", text: "x ---" }])).toBe(false);
    expect(isRuleContent([{ type: "text", text: " ---" }])).toBe(false);
    expect(isRuleContent([{ type: "text", text: "---\n" }])).toBe(false);
    expect(isRuleContent([{ type: "text", text: "" }])).toBe(false);
  });

  it("rejects marks, extra tokens, and empty content", () => {
    expect(isRuleContent([{ type: "text", text: "---", marks: ["code"] }])).toBe(false);
    expect(
      isRuleContent([
        { type: "text", text: "above" },
        { type: "text", text: "---" },
      ]),
    ).toBe(false);
    expect(
      isRuleContent([
        {
          type: "quote",
          children: [{ type: "text", text: "---" }],
        } as ContentAst[number],
      ]),
    ).toBe(false);
    expect(isRuleContent([])).toBe(false);
    expect(isRuleContent(null)).toBe(false);
    expect(isRuleContent(undefined)).toBe(false);
    expect(isRuleContent("---")).toBe(false);
    expect(isRuleContent([{ type: "hr" }])).toBe(false);
  });
});

describe("render-state cascade predicates (Revision 11)", () => {
  it("isClassNode reads the identity bit (store 0/1 rows included)", () => {
    expect(isClassNode({ isClass: true })).toBe(true);
    expect(isClassNode({ isClass: 1 })).toBe(true);
    expect(isClassNode({ isClass: false })).toBe(false);
    expect(isClassNode({})).toBe(false);
  });

  it("rendersWithDocumentChrome: classes never; parentless always; parented by the bit", () => {
    expect(rendersWithDocumentChrome({ isClass: true, parentId: null })).toBe(false);
    expect(rendersWithDocumentChrome({ isClass: true, parentId: "p" })).toBe(false);
    // Parentless: document chrome regardless of the bit (second branch).
    expect(rendersWithDocumentChrome({ isClass: false, parentId: null })).toBe(true);
    expect(rendersWithDocumentChrome({ isClass: false, parentId: null, isEmbedded: true })).toBe(true);
    // Parented: the bit decides (third branch) — parent omitted = trusted
    // write-time invariant.
    expect(rendersWithDocumentChrome({ isClass: false, parentId: "p", isEmbedded: false })).toBe(true);
    expect(rendersWithDocumentChrome({ isClass: false, parentId: "p", isEmbedded: true })).toBe(false);
  });

  it("rendersWithDocumentChrome: the parent-page condition", () => {
    const bitSet = { isClass: false, parentId: "p", isEmbedded: false } as const;
    // Bit set but the parent is a block → inert, no document chrome.
    expect(rendersWithDocumentChrome(bitSet, { isClass: false, parentId: "gp", isEmbedded: true })).toBe(
      false,
    );
    // Bit set but the parent is a class → inert (a class is not a page).
    expect(rendersWithDocumentChrome(bitSet, { isClass: true, parentId: null })).toBe(false);
    // Bit set under a page parent (parentless or bit-set) → document chrome.
    expect(rendersWithDocumentChrome(bitSet, { isClass: false, parentId: null })).toBe(true);
    expect(
      rendersWithDocumentChrome(bitSet, { isClass: false, parentId: "gp", isEmbedded: false }),
    ).toBe(true);
    // A null/omitted parent means "not at hand": the bit is trusted.
    expect(rendersWithDocumentChrome(bitSet, null)).toBe(true);
  });

  it("rendersAsInlineBlock: only parented non-class nodes with the bit unset", () => {
    expect(rendersAsInlineBlock({ isClass: false, parentId: "p", isEmbedded: true })).toBe(true);
    expect(rendersAsInlineBlock({ isClass: false, parentId: "p" })).toBe(true);
    expect(rendersAsInlineBlock({ isClass: false, parentId: "p", isEmbedded: false })).toBe(false);
    // Parentless nodes are documents, never inline blocks.
    expect(rendersAsInlineBlock({ isClass: false, parentId: null })).toBe(false);
    // Classes render ClassView — never inline blocks.
    expect(rendersAsInlineBlock({ isClass: true, parentId: "p" })).toBe(false);
  });

  it("rendersAsInlineBlock: the bit set under a non-page parent renders inline", () => {
    const bitSet = { isClass: false, parentId: "p", isEmbedded: false } as const;
    const blockParent = { isClass: false, parentId: "gp", isEmbedded: true };
    expect(rendersAsInlineBlock(bitSet, blockParent)).toBe(true);
    expect(rendersAsInlineBlock(bitSet, { isClass: true, parentId: null })).toBe(true);
    expect(rendersAsInlineBlock(bitSet, { isClass: false, parentId: null })).toBe(false);
  });

  it("parentlessRole: a flagged class's parentless members render Block-role", () => {
    const FLAGGED = "task-class";
    const PLAIN = "project-class";
    // The resolver stands in for the extends-aware effective walk (own flag OR
    // any ancestor's) — the domain predicate takes it as an argument.
    const isParentlessBlockClass = (classId: string) => classId === FLAGGED;

    // Parentless + flagged class → no document chrome, Block role.
    const standaloneTask = { isClass: false, parentId: null, classIds: [FLAGGED] };
    expect(rendersWithDocumentChrome(standaloneTask, null, isParentlessBlockClass)).toBe(false);
    expect(rendersAsInlineBlock(standaloneTask, null, isParentlessBlockClass)).toBe(true);

    // Parentless + unflagged (or multi-class with ANY flagged) — one-way demote.
    expect(
      rendersWithDocumentChrome({ isClass: false, parentId: null, classIds: [PLAIN] }, null, isParentlessBlockClass),
    ).toBe(true);
    expect(
      rendersWithDocumentChrome(
        { isClass: false, parentId: null, classIds: [PLAIN, FLAGGED] },
        null,
        isParentlessBlockClass,
      ),
    ).toBe(false);

    // No resolver / no classIds = "no class context at hand": the pre-flag
    // behavior (document chrome), so parentless callers without class access
    // are unchanged.
    expect(rendersWithDocumentChrome({ isClass: false, parentId: null, classIds: [FLAGGED] })).toBe(true);
    expect(rendersWithDocumentChrome({ isClass: false, parentId: null }, null, isParentlessBlockClass)).toBe(true);

    // The flag is read ONLY in the parentless branch: a parented flagged node
    // follows the embedding bit exactly (an explicit standalone claim under a
    // page-role parent still wins — law 1).
    const parentPage = { isClass: false, parentId: null };
    expect(
      rendersWithDocumentChrome(
        { isClass: false, parentId: "p", isEmbedded: false, classIds: [FLAGGED] },
        parentPage,
        isParentlessBlockClass,
      ),
    ).toBe(true);
    expect(
      rendersWithDocumentChrome(
        { isClass: false, parentId: "p", isEmbedded: true, classIds: [FLAGGED] },
        parentPage,
        isParentlessBlockClass,
      ),
    ).toBe(false);
    // Classes never leave ClassView.
    expect(rendersWithDocumentChrome({ isClass: true, parentId: null }, null, isParentlessBlockClass)).toBe(false);
  });
});

describe("defaultIconFor (display-time icon defaults)", () => {
  it("class nodes get the class glyph", () => {
    expect(defaultIconFor({ isClass: true, parentId: null, isEmbedded: true })).toBe(
      DEFAULT_CLASS_ICON,
    );
  });

  it("parentless nodes get the page glyph (second cascade branch)", () => {
    expect(defaultIconFor({ isClass: false, parentId: null, isEmbedded: true })).toBe(
      DEFAULT_PAGE_ICON,
    );
  });

  it("parented main-presenting nodes get the page glyph (third cascade branch)", () => {
    expect(defaultIconFor({ isClass: false, parentId: "p", isEmbedded: false })).toBe(
      DEFAULT_PAGE_ICON,
    );
  });

  it("inline blocks get none — their chrome is the bullet dot", () => {
    expect(defaultIconFor({ isClass: false, parentId: "p", isEmbedded: true })).toBeNull();
  });

  it("defaults are MDI kebab names (the web Icon resolver form)", () => {
    expect(DEFAULT_CLASS_ICON).toMatch(/^mdi-[a-z0-9-]+$/);
    expect(DEFAULT_PAGE_ICON).toMatch(/^mdi-[a-z0-9-]+$/);
  });
});

describe("date node display names", () => {
  const YEAR = "00000000-0000-0000-0001-000000000003";
  const MONTH = "00000000-0000-0000-0001-000000000004";
  const DAY = "00000000-0000-0000-0001-000000000005";

  it("formats raw date content labels per the slash-separated setting shape", () => {
    const base = { id: "n", isClass: false, isEmbedded: false, parentId: null };
    const text = (t: string) => ({ type: "text" as const, text: t });
    expect(deriveDisplayName({ ...base, contentAst: [text("20290000")], classIds: [YEAR] })).toBe("2029");
    expect(deriveDisplayName({ ...base, contentAst: [text("20290600")], classIds: [MONTH] })).toBe("2029/06");
    expect(deriveDisplayName({ ...base, contentAst: [text("20290627")], classIds: [DAY] })).toBe("2029/06/27");
  });

  it("treats a uuid-stored name as unnamed (legacy untitled pages)", () => {
    const base = { id: "n", isClass: false, isEmbedded: false, parentId: null };
    expect(
      deriveDisplayName({
        ...base,
        name: "67ceb334-2e21-40e8-99ad-d6a069f497ef",
        contentAst: [{ type: "text", text: "Real title in content" }],
      }),
    ).toBe("Real title in content");
  });

  it("leaves non-date content untouched", () => {
    const base = { id: "n", isClass: false, isEmbedded: false, parentId: null };
    const text = (t: string) => ({ type: "text" as const, text: t });
    expect(deriveDisplayName({ ...base, contentAst: [text("Not a date")], classIds: [DAY] })).toBe(
      "Not a date",
    );
  });

  it("an 8-digit title without a date class stays literal", () => {
    const base = { id: "n", isClass: false, isEmbedded: false, parentId: null };
    const text = (t: string) => ({ type: "text" as const, text: t });
    expect(deriveDisplayName({ ...base, contentAst: [text("20290627")] })).toBe("20290627");
    expect(fullTitleOf({ ...base, contentAst: [text("20290627")] })).toBe("20290627");
  });

  it("a deterministic date id formats from the id even without classes", () => {
    expect(
      fullTitleOf({ id: "00000000-0000-0000-00dd-202906270000", contentAst: [] }),
    ).toBe("2029/06/27");
    expect(
      deriveDisplayName({ id: "00000000-0000-0000-00aa-202906000000", contentAst: [] }),
    ).toBe("2029/06");
  });
});

describe("workspace feature map", () => {
  it("the five core families map to their seeded base classes", async () => {
    const { WORKSPACE_FEATURE_MAP, managedClassIds, featureForManagedClass } = await import(
      "../src/index.js"
    );
    expect(WORKSPACE_FEATURE_MAP.tasks.baseClass).toBe("task");
    expect(WORKSPACE_FEATURE_MAP.events.baseClass).toBe("event");
    expect(WORKSPACE_FEATURE_MAP.meetings.baseClass).toBe("meeting");
    expect(WORKSPACE_FEATURE_MAP.sources.baseClass).toBe("source");
    expect(WORKSPACE_FEATURE_MAP.persons.baseClass).toBe("person");
    for (const spec of Object.values(WORKSPACE_FEATURE_MAP)) {
      expect(spec.powers.length).toBeGreaterThan(10);
      expect(SYSTEM_CLASS_UUIDS).toHaveProperty(spec.baseClass);
    }
    // F4 routing resolves the five BASE ids and nothing else.
    expect(featureForManagedClass(SYSTEM_CLASS_UUIDS.task)).toBe("tasks");
    expect(featureForManagedClass(SYSTEM_CLASS_UUIDS.event)).toBe("events");
    expect(featureForManagedClass(SYSTEM_CLASS_UUIDS.meeting)).toBe("meetings");
    expect(featureForManagedClass(SYSTEM_CLASS_UUIDS.source)).toBe("sources");
    expect(featureForManagedClass(SYSTEM_CLASS_UUIDS.person)).toBe("persons");
    // Family children do NOT route (plain delete semantics stay).
    expect(featureForManagedClass(SYSTEM_CLASS_UUIDS.book)).toBeNull();
    expect(featureForManagedClass(SYSTEM_CLASS_UUIDS.birthday)).toBeNull();
    expect(managedClassIds("tasks")).toEqual([SYSTEM_CLASS_UUIDS.task]);
  });

  it("the family set cascades through extends-children (events → meeting + birthday + trip; sources → the 40-strong family incl. web_page — paper withdrawn, 30-strong 2026-10-23 roster)", async () => {
    const { familyClassNames, managedClassIds } = await import("../src/index.js");
    expect(familyClassNames("events")).toEqual(["event", "birthday", "meeting", "trip"]);
    expect(familyClassNames("meetings")).toEqual(["meeting"]);
    expect(familyClassNames("sources")).toEqual([
      "source",
      "artwork",
      "audio_recording",
      "bill",
      "blog_post",
      "book",
      "book_section",
      "computer_program",
      "conference",
      "conference_paper",
      "dataset",
      "dictionary_entry",
      "document",
      "email",
      "encyclopedia_article",
      "film",
      "forum_post",
      "hearing",
      "instant_message",
      "interview",
      "journal_article",
      "letter",
      "magazine_article",
      "manuscript",
      "map",
      "newspaper_article",
      "patent",
      "podcast",
      "preprint",
      "presentation",
      "radio_broadcast",
      "report",
      "song",
      "standard",
      "statute",
      "thesis",
      "tv_broadcast",
      "tv_series",
      "video_recording",
      "web_page",
    ]);
    expect(familyClassNames("persons")).toEqual(["person"]);
    expect(managedClassIds("events")).toHaveLength(4);
    expect(managedClassIds("sources")).toHaveLength(40);
  });

  it("chrome gating: own feature + managed ancestors (meeting ← meetings AND events; birthday ← events only)", async () => {
    const { gatingFeaturesForClass } = await import("../src/index.js");
    expect(gatingFeaturesForClass("task")).toEqual(["tasks"]);
    expect(gatingFeaturesForClass("meeting")).toEqual(["meetings", "events"]);
    expect(gatingFeaturesForClass("birthday")).toEqual(["events"]);
    expect(gatingFeaturesForClass("event")).toEqual(["events"]);
    expect(gatingFeaturesForClass("book")).toEqual(["sources"]);
    expect(gatingFeaturesForClass("conference")).toEqual(["sources"]);
    // The web page rides the sources toggle through its source ancestor.
    expect(gatingFeaturesForClass("web_page")).toEqual(["sources"]);
    expect(gatingFeaturesForClass("person")).toEqual(["persons"]);
    // Always-on / unmanaged classes gate on nothing.
    expect(gatingFeaturesForClass("day")).toEqual([]);
    expect(gatingFeaturesForClass("agent")).toEqual([]);
    expect(gatingFeaturesForClass("organization")).toEqual([]);
    expect(gatingFeaturesForClass("collection")).toEqual([]);
    expect(gatingFeaturesForClass("whiteboard")).toEqual([]);
  });

  it("F1: always-on classes are never managed; the base system + the dropped features' classes stay always-on", async () => {
    const {
      ALWAYS_ON_SYSTEM_CLASSES,
      WORKSPACE_FEATURE_MAP,
      isAlwaysOnSystemClass,
    } = await import("../src/index.js");
    const bases = new Set(Object.values(WORKSPACE_FEATURE_MAP).map((spec) => spec.baseClass));
    for (const name of ALWAYS_ON_SYSTEM_CLASSES) {
      expect(bases.has(name as never), `always-on ${name} must not be a family base`).toBe(false);
      expect(isAlwaysOnSystemClass(name)).toBe(true);
    }
    // Journals + assets stay always-on base system; the dropped features'
    // classes (highlight/collection/agent/organization) are plain
    // vocabulary now. web_page LEFT the list — it extends source and rides
    // the sources toggle with the family.
    for (const name of [
      "year",
      "month",
      "day",
      "asset",
      "highlight",
      "collection",
      "agent",
      "organization",
    ] as const) {
      expect(ALWAYS_ON_SYSTEM_CLASSES).toContain(name);
    }
    expect(ALWAYS_ON_SYSTEM_CLASSES).not.toContain("web_page");
    // whiteboard (class/token duality) stays always-on; the family bases don't.
    expect(ALWAYS_ON_SYSTEM_CLASSES).toContain("whiteboard");
    for (const name of ["task", "event", "meeting", "source", "person", "book", "birthday"] as const) {
      expect(ALWAYS_ON_SYSTEM_CLASSES).not.toContain(name);
    }
  });

  it("task-family seed-ensure manifest: six schemas at fixed ids with deterministic option ids", async () => {
    const {
      TASK_FAMILY_SEED,
      TASK_STATUS_OPTION_UUIDS,
      TASK_PRIORITY_OPTION_UUIDS,
    } = await import("../src/index.js");
    expect(TASK_FAMILY_SEED.map((entry) => entry.property)).toEqual([
      "taskStatus",
      "taskScheduled",
      "taskDeadline",
      "taskPriority",
      "taskClosedDate",
      "taskRecurrence",
    ]);
    const optionIds = [
      ...Object.values(TASK_STATUS_OPTION_UUIDS),
      ...Object.values(TASK_PRIORITY_OPTION_UUIDS),
    ];
    expect(new Set(optionIds).size).toBe(optionIds.length);
    for (const id of optionIds) {
      expect(id).toMatch(/^00000000-0000-0000-0004-/);
    }
    for (const entry of TASK_FAMILY_SEED) {
      expect(SYSTEM_PROPERTY_UUIDS).toHaveProperty(entry.property);
      // Binding rows carry no order (sequence retired 2026-10-21).
      expect(entry).not.toHaveProperty("sequence");
    }
    // Status/priority option labels match the original option vocabulary.
    expect(TASK_FAMILY_SEED[0]!.options!.map((o) => o.label)).toEqual([
      "Backlog",
      "Pending",
      "Doing",
      "Reviewing",
      "Done",
      "Cancelled",
    ]);
    expect(TASK_FAMILY_SEED[3]!.options!.map((o) => o.label)).toEqual([
      "Low",
      "Medium",
      "High",
      "Urgent",
    ]);
  });
});

describe("promotion survivors", () => {
  it("code_block survives stringifyContentAst; hr flattens away", async () => {
    const { stringifyContentAst, isTextOnlyContent } = await import("../src/index.js");
    const ast = [
      { type: "text" as const, text: "intro" },
      { type: "code_block" as const, language: "python", text: "print('hi')" },
      { type: "hr" as const },
      { type: "text" as const, text: "outro" },
    ];
    const flattened = stringifyContentAst(ast);
    expect(flattened).toEqual([
      { type: "text", text: "intro outro" },
      { type: "code_block", language: "python", text: "print('hi')" },
    ]);
    expect(isTextOnlyContent(flattened)).toBe(true);
    // A code-only stream keeps the code block and no text run.
    expect(
      stringifyContentAst([{ type: "code_block" as const, text: "x = 1" }]),
    ).toEqual([{ type: "code_block", text: "x = 1" }]);
  });
});
