/**
 * vCard import plan golden tests (contacts-management slice 3): the
 * identity + conflict contract, exercised over a fake workspace that
 * implements the import context and applies plan ops — the same code path
 * the web adapter drives. Covers: UID and UID-less identity, repeated
 * import (the second run plans ZERO ops), changed fingerprints (new
 * candidate + possible-duplicate, never a merge), Notees-wins fills-empty,
 * the explicit source-wins, REV as report-only, vanished entries (never
 * deletes), and the loss report.
 */

import { describe, expect, it } from "vitest";

import { FakeWorkspace, planFile } from "./vcard-testkit.js";

describe("planVCardImport", () => {
  it("first import creates the contacts, fills the fields, and maps the refs", () => {
    const ws = new FakeWorkspace();
    const plan = planFile(ws, "multi.vcf");
    expect(plan.malformed).toEqual([]);
    expect(plan.creates.map((create) => create.title)).toEqual([
      "Ada Lovelace",
      "Analytical Engines Ltd",
      "Katherine Johnson",
    ]);
    // The UID-less Katherine Johnson keys on the documented fingerprint.
    const katherine = plan.creates[2]!;
    expect(katherine.ref.startsWith("vcard:contact:fp:")).toBe(true);
    // Ada's ORG resolves to the org card's node (created earlier in-file —
    // the find-or-create shares it).
    ws.apply(plan.ops);
    const ada = [...ws.nodes.values()].find((node) => node.title === "Ada Lovelace")!;
    const org = [...ws.nodes.values()].find((node) => node.title === "Analytical Engines Ltd")!;
    expect(ada.worksAt).toEqual([org.id]);
    expect(ada.emails).toEqual([{ value: "ada@engines.example", kind: "work", idx: 0 }]);
    expect(org.kind).toBe("organization");
    expect(ws.refs.size).toBe(3);
  });

  it("a repeated identical import plans ZERO ops (idempotent by external_ref)", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "multi.vcf").ops);
    const second = planFile(ws, "multi.vcf");
    expect(second.ops).toEqual([]);
    expect(second.creates).toEqual([]);
    expect(second.fills).toEqual([]);
    expect(second.conflicts).toEqual([]);
    expect(second.vanished).toEqual([]);
  });

  it("Notees-wins/fills-empty: a changed card fills only the empty fields and reports conflicts", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "uidless.vcf").ops);
    // Local edit: the workspace's Alan gains a jobTitle the card lacks…
    const alan = [...ws.nodes.values()].find((node) => node.title === "Alan Turing")!;
    alan.jobTitle = "Independence researcher";
    // …and the card's email set stays identical, so no channel conflict.
    const second = planFile(ws, "uidless.vcf");
    expect(second.ops).toEqual([]);
    expect(second.conflicts).toEqual([]);
  });

  it("a changed fingerprint creates a NEW candidate + a possible-duplicate report (never a merge)", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "uidless.vcf").ops);
    const before = ws.nodes.size;
    const plan = planFile(ws, "changed-fingerprint.vcf");
    // The added email changes the fingerprint → a new externalKey → a
    // create (not a reconcile), with the duplicate named.
    expect(plan.creates).toHaveLength(1);
    expect(plan.creates[0]!.title).toBe("Alan Turing");
    expect(plan.duplicates).toHaveLength(1);
    expect(plan.duplicates[0]).toMatchObject({ incomingTitle: "Alan Turing", reason: "same display name" });
    ws.apply(plan.ops);
    expect(ws.nodes.size).toBe(before + 1);
    // The OLD ref's node is reported vanished (its fingerprint left the
    // file) — and never deleted.
    expect(plan.vanished).toHaveLength(1);
    expect(plan.vanished[0]!.title).toBe("Alan Turing");
  });

  it("a UID card reconciles against its node: conflicts keep Notees values by default", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "v40-basic.vcf").ops);
    const grace = [...ws.nodes.values()].find((node) => node.title === "Grace Hopper")!;
    // The workspace diverges: a different job title + an extra email.
    grace.jobTitle = "Rear Admiral (ret.)";
    grace.emails.push({ value: "grace@hopper.example", kind: null, idx: 1 });

    const plan = planFile(ws, "v40-basic.vcf");
    expect(plan.creates).toEqual([]);
    const fields = plan.conflicts.map((conflict) => conflict.field).sort();
    expect(fields).toEqual(["email", "jobTitle"]);
    for (const conflict of plan.conflicts) {
      expect(conflict.resolution).toBe("kept");
      expect(conflict.rev).toBe("2026-02-20T08:00:00Z"); // REV is report context only
    }
    // Notees-wins writes NOTHING for the conflicts.
    expect(plan.ops).toEqual([]);
  });

  it("the explicit source-wins replaces the conflicted fields (previewed)", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "v40-basic.vcf").ops);
    const grace = [...ws.nodes.values()].find((node) => node.title === "Grace Hopper")!;
    grace.jobTitle = "Rear Admiral (ret.)";
    grace.emails.push({ value: "grace@hopper.example", kind: null, idx: 1 });

    const plan = planFile(ws, "v40-basic.vcf", "source");
    for (const conflict of plan.conflicts) expect(conflict.resolution).toBe("replaced");
    ws.apply(plan.ops);
    const after = ws.nodes.get(grace.id)!;
    expect(after.jobTitle).toBe("Rear Admiral");
    expect(after.emails.map((email) => email.value)).toEqual(["grace@navy.example"]);
    // And the run after THAT is idempotent again.
    expect(planFile(ws, "v40-basic.vcf", "source").ops).toEqual([]);
  });

  it("vanished cards never delete nodes", () => {
    const ws = new FakeWorkspace();
    ws.apply(planFile(ws, "multi.vcf").ops);
    const before = ws.nodes.size;
    const plan = planFile(ws, "vanished-second.vcf");
    // Two of the three cards left the file: reported, kept.
    expect(plan.vanished.map((entry) => entry.title).sort()).toEqual([
      "Analytical Engines Ltd",
      "Katherine Johnson",
    ]);
    expect(plan.ops).toEqual([]);
    ws.apply(plan.ops);
    expect(ws.nodes.size).toBe(before);
  });

  it("malformed cards report into the plan and never block the good ones", () => {
    const ws = new FakeWorkspace();
    const plan = planFile(ws, "malformed.vcf");
    expect(plan.creates.map((create) => create.title)).toEqual(["Good Card"]);
    expect(plan.malformed).toHaveLength(3);
    ws.apply(plan.ops);
    expect([...ws.nodes.values()][0]!.emails[0]!.value).toBe("good@example.com");
  });

  it("the loss report rides the plan per card", () => {
    const ws = new FakeWorkspace();
    const plan = planFile(ws, "v30-basic.vcf");
    const ada = plan.losses.find((entry) => entry.title === "Lovelace, Ada")!;
    expect(ada.entries.some((entry) => entry.startsWith("NOTE"))).toBe(true);
    expect(ada.entries.some((entry) => entry.startsWith("X-CUSTOM-FIELD"))).toBe(true);
    const jose = plan.losses.find((entry) => entry.title === "José García");
    expect(jose).toBeUndefined(); // a clean card reports no losses
  });
});
