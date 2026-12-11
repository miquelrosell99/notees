/**
 * graph-prefs tests — the versioned device-local prefs store:
 *
 * the pre-versioning marker-key bags (the gravity/semantic
 *    default-flip markers) migrate exactly once into the `{version, prefs}`
 *    envelope — idempotent, and a genuine re-enable survives;
 *  - a marker-era bag (markers present) keeps its recorded choices;
 *  - an envelope from a NEWER build fails closed: defaults in memory, and
 *    the view NEVER writes back over it (the persist gate, wired through
 *    GraphView's debounced save);
 *  - corrupt values fall back per key with one non-blocking diagnostic;
 *  - an unreadable or non-object bag falls back to defaults and self-heals.
 *
 * Everything rides localStorage only — no op, no sync surface.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import initSqlJs, { type SqlJsStatic } from "sql.js";
import { render, screen } from "@testing-library/react";

import { MemoryRelay, MemoryTransport } from "@notees/sync";

import { WorkspaceClient } from "../src/core/workspace-client/index.js";
import { writeDeviceSetting } from "../src/features/settings/deviceSettings.js";
import { GraphView } from "../src/features/collection/graph/GraphView.js";
import { DEFAULT_GRAPH_SETTINGS } from "../src/features/collection/graph/filter.js";
import { SEED_INBOX_ID } from "./seeded";
import {
  PREFS_VERSION,
  defaultPrefs,
  loadPrefs,
  type GraphPrefs,
} from "../src/features/collection/graph/prefs.js";

const KEY = "notees.settings.graphPrefs.full";

function seedBag(value: unknown): void {
  window.localStorage.setItem(KEY, JSON.stringify(value));
}

function readBag(): unknown {
  return JSON.parse(window.localStorage.getItem(KEY)!);
}

describe("loadPrefs — the versioned envelope", () => {
  it("migrates a legacy marker-key bag exactly once; idempotent; a genuine re-enable survives", () => {
    // Pre-marker bag: gravity + semantic were the defaults when it was
    // written — the owner never chose them.
    seedBag({ centralGravityOn: true, showOrphans: false });
    const first = loadPrefs("full");
    expect(first.persist).toBe(true);
    expect(first.prefs.centralGravityOn).toBe(false); // retired old default
    expect(first.prefs.families.semantic).toBe(false); // retired old default
    expect(first.prefs.showOrphans).toBe(false); // a real choice, honored

    // The debounced save lands the envelope (the view's write path).
    const { paused: _paused, ...persisted } = first.prefs;
    writeDeviceSetting("graphPrefs.full", { version: PREFS_VERSION, prefs: persisted });

    // Re-load: the versioned arm — the marker retirement never re-runs.
    const second = loadPrefs("full");
    expect(second.persist).toBe(true);
    expect(second.prefs).toEqual(first.prefs);

    // A genuine re-enable stored in the envelope survives every later load.
    writeDeviceSetting("graphPrefs.full", {
      version: PREFS_VERSION,
      prefs: {
        ...persisted,
        centralGravityOn: true,
        families: { ...persisted.families, semantic: true },
      },
    });
    const third = loadPrefs("full");
    expect(third.prefs.centralGravityOn).toBe(true);
    expect(third.prefs.families.semantic).toBe(true);
  });

  it("a marker-era bag (markers present) keeps its recorded choices through the upgrade", () => {
    seedBag({
      centralGravityOn: true,
      gravityDefaultMigrated: true,
      families: { semantic: true },
      semanticDefaultMigrated: true,
    });
    const load = loadPrefs("full");
    expect(load.prefs.centralGravityOn).toBe(true);
    expect(load.prefs.families.semantic).toBe(true);
  });

  it("a current-version envelope round-trips its values", () => {
    const bag: Partial<GraphPrefs> = {
      showClasses: false,
      journalDay: true,
      semanticTopK: 9,
      preset: "compact",
      layoutMode: "circle",
      nodeSize: "mass",
      linkDirection: "in",
      baseNodeRadius: 12,
      clusterSeparation: 30,
      railOpen: true,
    };
    seedBag({ version: PREFS_VERSION, prefs: bag });
    const load = loadPrefs("full");
    expect(load.persist).toBe(true);
    expect(load.prefs).toEqual({ ...defaultPrefs(), ...bag });
  });

  it("an envelope from a NEWER build fails closed: defaults, and the load is marked do-not-persist", () => {
    seedBag({ version: PREFS_VERSION + 98, prefs: { showOrphans: false, preset: "compact" } });
    const load = loadPrefs("full");
    expect(load.persist).toBe(false);
    expect(load.prefs.showOrphans).toBe(true);
    expect(load.prefs.preset).toBe("balanced");
  });

  it("corrupt values fall back per key and report one non-blocking diagnostic", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      seedBag({
        version: PREFS_VERSION,
        prefs: {
          semanticTopK: "six",
          preset: "bogus",
          families: "yes",
          baseNodeRadius: Number.NaN,
          railOpen: true,
          showOrphans: false,
        },
      });
      const load = loadPrefs("full");
      // The corrupt keys fall back to their defaults…
      expect(load.prefs.semanticTopK).toBe(DEFAULT_GRAPH_SETTINGS.semanticTopK);
      expect(load.prefs.preset).toBe(defaultPrefs().preset);
      expect(load.prefs.families).toEqual(DEFAULT_GRAPH_SETTINGS.families);
      expect(load.prefs.baseNodeRadius).toBe(defaultPrefs().baseNodeRadius);
      // …the valid keys are honored…
      expect(load.prefs.railOpen).toBe(true);
      expect(load.prefs.showOrphans).toBe(false);
      // …and the diagnostic names what was ignored, once.
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]![0]);
      expect(message).toContain("semanticTopK");
      expect(message).toContain("preset");
      expect(message).toContain("families");
      expect(message).toContain("baseNodeRadius");
    } finally {
      warn.mockRestore();
    }
  });

  it("an unreadable or non-object bag falls back to defaults and stays persistable (self-heal)", () => {
    window.localStorage.setItem(KEY, "not json{{{");
    expect(loadPrefs("full")).toEqual({ prefs: defaultPrefs(), persist: true });

    seedBag(42);
    expect(loadPrefs("full")).toEqual({ prefs: defaultPrefs(), persist: true });

    seedBag([1, 2, 3]);
    expect(loadPrefs("full")).toEqual({ prefs: defaultPrefs(), persist: true });
  });

  it("no stored bag loads the defaults, persistable", () => {
    expect(loadPrefs("full")).toEqual({ prefs: defaultPrefs(), persist: true });
  });
});

// ─── The fail-closed wiring (the view never overwrites a newer build's bag) ──

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";

let sqlModule: SqlJsStatic;

beforeAll(async () => {
  sqlModule = await initSqlJs();
});

const clients: WorkspaceClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()!.close();
});

async function seedClient(): Promise<WorkspaceClient> {
  const client = await WorkspaceClient.create({
    transport: new MemoryTransport(new MemoryRelay()),
    actorId: ACTOR,
    sqlJs: sqlModule,
  });
  clients.push(client);
  await client.bootstrapWorkspace(WS);
  return client;
}

describe("the persist gate", () => {
  it("a future-version bag survives the mounted view untouched — fail closed, never overwritten", async () => {
    const futureBag = JSON.stringify({
      version: PREFS_VERSION + 98,
      prefs: { showOrphans: false, aFutureKey: "a newer build owns this" },
    });
    window.localStorage.setItem(KEY, futureBag);
    const client = await seedClient();
    // The seeded roster would graph despite orphans-off — trash the inbox
    // and hide classes/system pages (the bag's prefs own the visibility) so
    // the empty surface steps in. The bag keeps its future version.
    await client.deleteObject(SEED_INBOX_ID, { permanent: true });
    const future = JSON.parse(futureBag) as { version: number; prefs: Record<string, unknown> };
    const hiddenBag = JSON.stringify({
      version: future.version,
      prefs: { ...future.prefs, showClasses: false, showSystemPages: false },
    });
    window.localStorage.setItem(KEY, hiddenBag);
    render(<GraphView client={client} />);
    // The future version is fail-CLOSED: the view ignores the bag's prefs
    // (the full seeded graph renders) and must never overwrite it. The
    // graph merely has to mount.
    await screen.findByText(/nodes · .* edges/);
    // Well past the 400ms debounced save: the gate must have suppressed
    // every write — the stored bag is byte-identical.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(window.localStorage.getItem(KEY)).toBe(hiddenBag);
  });

  it("a legacy bag is re-persisted as the versioned envelope by the mounted view", async () => {
    window.localStorage.setItem(
      KEY,
      JSON.stringify({ centralGravityOn: true, showOrphans: false, showClasses: false, showSystemPages: false }),
    );
    const client = await seedClient();
    // Trash the seeded inbox: the hidden roster + orphans-off leave an
    // empty graph.
    await client.deleteObject(SEED_INBOX_ID, { permanent: true });
    render(<GraphView client={client} />);
    // The raw topology stays seeded (the locked classes cannot
    // be deleted) — the filters-hidden surface is the honest empty state.
    await screen.findByText("All nodes hidden by filters");
    await vi.waitFor(() => {
      const persisted = readBag() as { version?: number; prefs?: Partial<GraphPrefs> };
      expect(persisted.version).toBe(PREFS_VERSION);
      expect(persisted.prefs?.centralGravityOn).toBe(false); // migrated once
      expect(persisted.prefs?.showOrphans).toBe(false); // honored
      expect(
        (persisted.prefs as Record<string, unknown> | undefined)?.["gravityDefaultMigrated"],
      ).toBeUndefined(); // the marker keys retire with the envelope
    });
  });
});
