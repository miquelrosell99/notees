/**
 * sweep-reference-ghosts-keyed.mts end-to-end, the keyed V4 sweep: a REAL
 * server holds a SEALED workspace (a genuine wrap under the account master
 * key, every envelope encrypted with encryptEnvelope) whose log carries the
 * 2026-11-02 prune incident shape; a torn-free offline copy of the relay is
 * swept by the operator script through the CLI's keyed session exactly as the
 * runbook documents.
 *
 * The regression this pins: repair-log-conformance.mts's V4 arm is correct
 * but server-side blind — its content-class refusal against a keyed
 * workspace is law (sealed payloads hide the very node ids the structural
 * judgment reads). The keyed sibling must (a) see through the seal — the dry
 * run plans EXACTLY the ghosts by decrypting the offline copy with the
 * workspace key resolved through CLI custody, (b) keep the legitimacy arms
 * unflagged (later-created repair-append + trashed targets), (c) split the
 * poison honestly (quarantined-locally vs applies-cleanly-against-the-void),
 * (d) refuse the operator credential naming user custody, (e) --apply
 * converge: epoch bump + survivor envelopes BYTE-IDENTICAL (deletion is
 * encryption-agnostic) + a fresh keyed scan finding zero ghosts, and (f) the
 * rehydrate: a fresh CLI store syncing a server rebuilt on the rewritten log
 * quarantines ZERO envelopes — the production verify contract.
 *
 * ASYNC spawn is load-bearing: the server under test listens IN THIS PROCESS,
 * and a synchronous execFileSync would block the event loop and deadlock the
 * spawned script's HTTP calls against a server that can never answer.
 */

import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  encryptEnvelope,
  generateWorkspaceKey,
  newEnvelope,
  unwrapMasterKey,
  wrapWorkspaceKey,
  type Envelope,
  type KdfRecord,
} from "@notees/protocol";

import {
  TEST_API_KEY,
  closeTestServer,
  ingest,
  makeConfig,
  makeTestServer,
  type TestServer,
} from "./helpers";
import { buildServer, type BuiltServer } from "../src/index.js";
import { RelayStorage } from "../src/relay-storage.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TSX = join(REPO_ROOT, "apps", "server", "node_modules", ".bin", "tsx");
const SCRIPT = "../../scripts/sweep-reference-ghosts-keyed.mts";

const EMAIL = "sweep-keyed@example.com";
const PASSWORD = "sweep-keyed-password-1";

// Real nodes (created in the log).
const R = "6d9f3c00-1000-4000-8000-000000000001"; // the carrier node
const T1 = "6d9f3c00-1000-4000-8000-000000000002"; // soft-trashed target
const L1 = "6d9f3c00-1000-4000-8000-000000000003"; // the later-created repair-append node

// Ghosts — ids no create anywhere authors.
const G_UPDATE = "7eae4d00-1000-4000-8000-000000000001"; // object.update target
const G_REF = "7eae4d00-1000-4000-8000-000000000002"; // property.set {nodeId} value
const G_COLL = "7eae4d00-1000-4000-8000-000000000003"; // collection.member.add collectionId

const SCHEMA_REF = "8fbf5e00-1000-4000-8000-000000000001"; // object-typed (node refs)

const SEALED_COUNT = 10;

const execFileAsync = promisify(execFile);

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

let server: TestServer | null = null;
let rebuilt: BuiltServer | null = null;
let base = "";
let workspaceId = "";
let userKey = "";
let sweepDir = "";
let stateDir = "";
let statePath = "";

async function runSweep(args: string[], targetBase: string): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      TSX,
      [SCRIPT, "--data-dir", sweepDir, "--server", targetBase, ...args],
      {
        cwd: join(REPO_ROOT, "apps", "server"),
        encoding: "utf8",
        timeout: 120_000,
        env: { ...process.env, NOTEES_EMAIL: EMAIL, NOTEES_PASSWORD: PASSWORD },
      },
    );
    return { status: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return {
      status: typeof failed.code === "number" ? failed.code : 1,
      stdout: failed.stdout ?? "",
      stderr: failed.stderr ?? "",
    };
  }
}

function sweepArgs(extra: string[]): string[] {
  return [
    "--workspace",
    workspaceId,
    "--key",
    userKey,
    "--state-path",
    statePath,
    "--profile",
    "default",
    ...extra,
  ];
}

function envelopeCountOf(dir: string): number {
  const relay = new RelayStorage(join(dir, "relay.db"), join(dir, "snapshots"));
  try {
    return relay.envelopeCount(workspaceId);
  } finally {
    relay.close();
  }
}

function payloadsOf(dir: string): Map<string, string> {
  const db = new Database(join(dir, "relay.db"), { readonly: true, fileMustExist: true });
  try {
    return new Map(
      (
        db
          .prepare("SELECT id, payload FROM envelope WHERE workspace_id = ?")
          .all(workspaceId) as Array<{ id: string; payload: string }>
      ).map((row) => [row.id, row.payload]),
    );
  } finally {
    db.close();
  }
}

let clock = 1_700_000_000_000;

async function seedSealed(workspaceKey: Parameters<typeof encryptEnvelope>[0]): Promise<void> {
  const stamp = (opType: string, payload: Record<string, unknown>): Promise<Envelope> =>
    encryptEnvelope(
      workspaceKey,
      newEnvelope({
        workspaceId,
        actorId: "99999999-8888-4777-8666-555555555555",
        deviceId: "sweep-fixture",
        client: "test",
        hlc: { physical: (clock += 10), logical: 0 },
        affectedNodeIds: [],
        opType,
        payload,
      }),
    );

  const envelopes: Envelope[] = [];
  // The carrier + the object-typed schema.
  envelopes.push(
    await stamp("object.create", {
      objectId: R,
      isEmbedded: false,
      contentAst: [{ type: "text", text: "carrier" }],
    }),
  );
  envelopes.push(await stamp("propertySchema.create", { propertySchemaId: SCHEMA_REF, name: "ref", type: "object" }));
  // Poison (a): throws on fresh replay → quarantined locally.
  envelopes.push(await stamp("object.update", { objectId: G_UPDATE, color: "sky" }));
  // Poison (b): the quarantined property.set {nodeId} ghost (NotFoundError).
  envelopes.push(
    await stamp("property.set", { objectId: R, propertySchemaId: SCHEMA_REF, value: { nodeId: G_REF } }),
  );
  // Poison (c): applies CLEANLY against the void (no existence check) — the
  // structural scan alone catches it; the quarantine table never sees it.
  envelopes.push(await stamp("collection.member.add", { collectionId: G_COLL, objectId: R }));
  // Legitimacy: the repair-append case — the ref lands BEFORE the create.
  envelopes.push(await stamp("external_ref.set", { ref: "probe:later:1", nodeId: L1 }));
  envelopes.push(
    await stamp("object.create", {
      objectId: L1,
      isEmbedded: false,
      contentAst: [{ type: "text", text: "appended later" }],
    }),
  );
  // Legitimacy: trashed target — the create exists, trash is a state.
  envelopes.push(
    await stamp("object.create", {
      objectId: T1,
      isEmbedded: false,
      contentAst: [{ type: "text", text: "soft target" }],
    }),
  );
  envelopes.push(await stamp("object.delete", { objectId: T1 }));
  envelopes.push(
    await stamp("property.set", { objectId: R, propertySchemaId: SCHEMA_REF, value: { nodeId: T1 } }),
  );

  const response = await ingest(server!, envelopes);
  expect(response.statusCode).toBe(200);
  expect((response.json() as { savedIds: string[] }).savedIds).toHaveLength(SEALED_COUNT);
}

beforeAll(async () => {
  server = await makeTestServer({ requireKeyed: false });
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (server.app.server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;

  const setup = await server.app.inject({
    method: "POST",
    url: "/api/setup",
    payload: { email: EMAIL, password: PASSWORD },
  });
  expect(setup.statusCode).toBe(201);
  const { token, kdf } = setup.json() as { token: string; kdf: KdfRecord };
  const headers = { "content-type": "application/json", "x-api-key": token };

  // The genuine custody chain (verify-e2ee-wire's idiom): unwrap the account
  // master from the setup kdf, mint a workspace key, wrap it under the master.
  const master = await unwrapMasterKey(PASSWORD, kdf);
  const workspaceKey = await generateWorkspaceKey();
  const wrappedKey = await wrapWorkspaceKey(master, workspaceKey);

  const created = await server.app.inject({
    method: "POST",
    url: "/api/workspaces",
    headers,
    payload: { name: "ghosts", wrappedKey },
  });
  expect(created.statusCode).toBe(201);
  workspaceId = (created.json() as { id: string }).id;

  await seedSealed(workspaceKey);

  // The user credential (notees auth login's idiom): a minted user API key —
  // the operator key can never read the workspace key (403 by design).
  const minted = await server.app.inject({
    method: "POST",
    url: "/api/api-keys",
    headers,
    payload: { name: "sweep-keyed-test" },
  });
  expect(minted.statusCode).toBe(201);
  userKey = (minted.json() as { token: string }).token;

  // The offline copy: better-sqlite3's backup API (torn-free while the
  // server runs) into a separate dir — the ONLY db the sweep ever writes.
  sweepDir = mkdtempSync(join(tmpdir(), "notees-sweep-keyed-copy-"));
  const src = new Database(join(server.dataDir, "relay.db"), { readonly: true, fileMustExist: true });
  await src.backup(join(sweepDir, "relay.db"));
  src.close();
  mkdirSync(join(sweepDir, "snapshots"));

  stateDir = mkdtempSync(join(tmpdir(), "notees-sweep-keyed-state-"));
  statePath = join(stateDir, "state.json");
}, 120_000);

afterAll(async () => {
  if (rebuilt !== null) await rebuilt.app.close();
  if (server !== null) await closeTestServer(server);
  rmSync(sweepDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("sweep-reference-ghosts-keyed (script)", () => {
  it("the operator credential is refused naming user custody — before any claim", async () => {
    const result = await runSweep(
      ["--workspace", workspaceId, "--key", TEST_API_KEY, "--state-path", statePath],
      base,
    );
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toMatch(/user custody/);
    expect(result.stdout).not.toContain("VERIFY-PASS");
  });

  it("dry run plans exactly the three ghosts through the seal — split honest, legitimacy unflagged, writes nothing", async () => {
    const result = await runSweep(sweepArgs([]), base);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("[sync]"); // the keyed CLI session really synced
    // The headline: three ghosts, two quarantined locally, one clean-applying.
    expect(result.stdout).toContain("3 reference-ghost envelope(s)");
    expect(result.stdout).toContain("(2 quarantined locally, 1 apply cleanly against the void)");
    expect(result.stdout).toContain(`local quarantine table (fresh keyed sync): 2 row(s)`);
    // One V4 line per ghost, each naming its dangling id.
    expect(result.stdout.match(/V4 drop envelope \(reference-ghost\)/g)?.length).toBe(3);
    for (const ghost of [G_UPDATE, G_REF, G_COLL]) {
      expect(result.stdout).toContain(`V4 drop envelope (reference-ghost) -> ${ghost}`);
    }
    // The legitimacy arms are never flagged.
    expect(result.stdout).not.toContain(`-> ${L1}`);
    expect(result.stdout).not.toContain(`-> ${T1}`);
    // The Path-B trailer: the apply rewrites the OFFLINE copy only.
    expect(result.stdout).toContain("DRY RUN: 3 envelope(s) sweepable");
    expect(result.stdout).toContain("OFFLINE");
    // Dry runs write nothing.
    expect(envelopeCountOf(sweepDir)).toBe(SEALED_COUNT);
  });

  it("--apply converges: epoch bump, BYTE-identical survivors, fresh keyed scan finds zero ghosts", async () => {
    const survivorsBefore = payloadsOf(sweepDir);

    const result = await runSweep(sweepArgs(["--apply", "--force"]), base);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("backup:");
    expect(result.stdout).toContain("restore_epoch -> 1");
    expect(result.stdout).toContain("survivors byte-identical: 7 envelope(s) untouched");
    expect(result.stdout).toContain("VERIFY-PASS");

    expect(envelopeCountOf(sweepDir)).toBe(SEALED_COUNT - 3);
    const relay = new RelayStorage(join(sweepDir, "relay.db"), join(sweepDir, "snapshots"));
    expect(relay.restoreEpoch(workspaceId)).toBe(1);
    relay.close();

    // Independent survivor byte-check: every non-ghost payload is exactly the
    // sealed bytes it was (deletion is encryption-agnostic).
    const after = payloadsOf(sweepDir);
    expect(after.size).toBe(survivorsBefore.size - 3);
    for (const [id, bytes] of after) {
      expect(survivorsBefore.get(id)).toBe(bytes);
    }
  });

  it("rehydrate: a fresh CLI store syncing a server rebuilt on the rewritten log quarantines ZERO", async () => {
    // Swap the served log for the rewritten copy (the production swap shape).
    await server!.app.close();
    rebuilt = await buildServer(makeConfig(sweepDir), { logger: false });
    await rebuilt.app.listen({ port: 0, host: "127.0.0.1" });
    const port = (rebuilt.app.server.address() as AddressInfo).port;
    const rebuiltBase = `http://127.0.0.1:${port}`;

    // Wipe the CLI's derived store (keep the state file — the cached master
    // key is custody, not projection): the next open re-syncs from scratch.
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(join(stateDir, "stores", `${workspaceId}.db${suffix}`), { force: true });
    }

    const result = await runSweep(sweepArgs([]), rebuiltBase);
    expect(result.status).toBe(0);
    // The repaired log replays with zero quarantine — the incident class is gone.
    expect(result.stdout).toContain("local quarantine table (fresh keyed sync): 0 row(s)");
    expect(result.stdout).toContain("log is clean — nothing to sweep");
  }, 120_000);
});
