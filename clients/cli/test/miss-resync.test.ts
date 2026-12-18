// Unit specs for the read-miss contract of the local-first CLI: a miss on
// `object get` / `object children` is NOT blind — it runs ONE confirmation
// sync and re-reads before concluding absence, and the 404 it finally throws
// carries the evidence (local node count + sync cursor, plus `stale: true`
// when the session is serving a best-effort store whose bootstrap sync
// failed). Seeded graph state rides the fake relay's envelope log (see
// fake-relay.ts); sessions are opened directly via openLocalWorkspace (the
// fetch seam) for the mid-session arrivals a single CLI run cannot stage.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { Clock, newEnvelope, type Envelope } from "@notees/protocol";

import { run, type CliIo } from "../src/cli.js";
import { CliError, EXIT } from "../src/exit-codes.js";
import { openLocalWorkspace, type LocalWorkspace } from "../src/local-workspace.js";
import { DEFAULT_WORKSPACE_ID } from "../src/uuid.js";

import { FakeRelay } from "./fake-relay.js";

class Capture implements CliIo {
  stdoutText = "";
  stderrText = "";
  isTty = false;
  stdin?: NodeJS.ReadableStream | undefined;
  stdout = {
    write: (chunk: string) => {
      this.stdoutText += chunk;
    },
  };
  stderr = {
    write: (chunk: string) => {
      this.stderrText += chunk;
    },
  };
}

const MISSING_ID = "99999999-9999-7999-8999-999999999999";
const LATE_PAGE_ID = "11111111-1111-7111-8111-111111111111";
const LATE_CHILD_ID = "22222222-2222-7222-8222-222222222222";
const BASE = "http://notees-mock.test";

const relay = new FakeRelay();
let stateDir = "";

const clock = new Clock("miss-resync-test");
/** A stamped envelope for the fake relay's log (the seed path). */
function stamp(opType: string, payload: Record<string, unknown>, affected: string[] = []): Envelope {
  return newEnvelope({
    workspaceId: DEFAULT_WORKSPACE_ID,
    actorId: "99999999-8888-4777-8666-555555555555",
    deviceId: "miss-resync-test",
    hlc: clock.now(),
    affectedNodeIds: affected,
    opType,
    payload,
  });
}

/** Open a session against the fake relay through the fetch seam. */
function openSession(
  storeDir: string,
  extra: Partial<Omit<Parameters<typeof openLocalWorkspace>[0], "server" | "apiKey" | "workspaceId" | "storeDir" | "fetchImpl">> = {},
): Promise<LocalWorkspace> {
  return openLocalWorkspace({
    server: BASE,
    apiKey: "test-key",
    workspaceId: DEFAULT_WORKSPACE_ID,
    storeDir,
    fetchImpl: relay.fetch,
    ...extra,
  });
}

beforeAll(() => {
  stateDir = mkdtempSync(join(tmpdir(), "notees-cli-miss-test-"));
  process.env.NOTEES_STATE_FILE = join(stateDir, "state.json");
  process.env.NOTEES_CONFIG_FILE = join(stateDir, "config.json");
  for (const name of ["NOTEES_SERVER", "NOTEES_WORKSPACE", "NOTEES_API_KEY", "NOTEES_EMAIL", "NOTEES_PASSWORD"]) {
    delete process.env[name];
  }
  vi.stubGlobal("fetch", relay.fetch);
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(stateDir, { recursive: true, force: true });
  delete process.env.NOTEES_STATE_FILE;
  delete process.env.NOTEES_CONFIG_FILE;
});

beforeEach(() => {
  relay.reset();
  // The CLI's derived store is durable across runs — a fresh store per spec.
  rmSync(join(stateDir, "stores"), { recursive: true, force: true });
});

afterEach(() => {
  relay.responders = [];
});

/** Drive the CLI against the fake relay with an explicit server + key. */
async function runCli(io: Capture, ...args: string[]): Promise<number> {
  return run(["--server", BASE, "--key", "test-key", ...args], io);
}

describe("object get/children miss contract", () => {
  it("a confirmed miss 404s with the store evidence in the error details", async () => {
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "get", MISSING_ID);
    expect(code).toBe(EXIT.domain);
    const error = JSON.parse(io.stdoutText).error as {
      type: string;
      message: string;
      exitCode: number;
      details: { status: number; localNodes: number; cursorSeq: number; stale?: boolean };
    };
    expect(error.type).toBe("domain");
    expect(error.exitCode).toBe(EXIT.domain);
    expect(error.details.status).toBe(404);
    // The evidence that distinguishes a genuine absence: the store carries
    // the seeded system classes and its cursor reached the log head.
    expect(error.details.localNodes).toBeGreaterThan(0);
    expect(error.details.cursorSeq).toBeGreaterThanOrEqual(0);
    expect(error.details.stale).toBeUndefined();
    expect(error.message).toContain(`object ${MISSING_ID} does not exist`);
    expect(error.message).toContain("local store:");
    expect(error.message).toContain("cursor seq");
  });

  it("`object children` on a missing parent reports the same evidence", async () => {
    const io = new Capture();
    const code = await runCli(io, "--json", "object", "children", MISSING_ID);
    expect(code).toBe(EXIT.domain);
    const error = JSON.parse(io.stdoutText).error as { details: { status: number } };
    expect(error.details.status).toBe(404);
  });

  it("a mid-session arrival (another client wrote after this session's bootstrap) is found by the confirmation sync", async () => {
    const session = await openSession(join(stateDir, "stores"));
    try {
      // Another client lands a page + child AFTER this session's bootstrap sync.
      await relay.append(
        stamp(
          "object.create",
          { objectId: LATE_PAGE_ID, isEmbedded: false, classIds: [], contentAst: [{ type: "text", text: "late arrival" }] },
          [LATE_PAGE_ID],
        ),
        stamp(
          "object.create",
          { objectId: LATE_CHILD_ID, parentId: LATE_PAGE_ID, isEmbedded: true, classIds: [], contentAst: [{ type: "text", text: "late child" }] },
          [LATE_CHILD_ID],
        ),
      );

      // The plain local read still misses (no retry) — the fresh read is the
      // contract under test.
      expect(() => session.getObject(LATE_PAGE_ID)).toThrowError(/does not exist/);
      const body = await session.getObjectFresh(LATE_PAGE_ID);
      expect((body.object as { name: string }).name).toBe("late arrival");
      const children = await session.getChildrenFresh(LATE_PAGE_ID);
      expect((children.children as Array<{ id: string }>).map((child) => child.id)).toEqual([LATE_CHILD_ID]);
    } finally {
      session.close();
    }
  });

  it("a miss whose confirmation sync fails says absence is unproven, not that the object is gone", async () => {
    const session = await openSession(join(stateDir, "stores"));
    try {
      // The relay stops answering catch-up AFTER the bootstrap: the fresh read
      // misses, the confirmation sync fails, and the 404 must carry the sync
      // error instead of a clean "does not exist".
      relay.responders.push({
        method: "POST",
        pattern: /\/api\/relay\/v2\/catch-up$/,
        status: 500,
        body: () => ({ error: { code: "relay_down", message: "catch-up unavailable" } }),
      });
      const error = await session.getObjectFresh(MISSING_ID).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(CliError);
      const cliError = error as InstanceType<typeof CliError>;
      expect(cliError.exitCode).toBe(EXIT.domain);
      expect(cliError.message).toContain(`object ${MISSING_ID} does not exist`);
      expect(cliError.message).toContain("absence is unproven");
      expect(cliError.message).toContain("catch-up unavailable");
    } finally {
      session.close();
    }
  });

  it("a best-effort store (failed bootstrap sync, `notees serve` offline-first) flags its 404s as possibly-stale", async () => {
    // First open: a healthy sync creates + seeds the store file.
    const first = await openSession(join(stateDir, "stores"));
    first.close();
    // Then the relay goes down for catch-up; the best-effort open serves the
    // last synced store instead of dying.
    relay.responders.push({
      method: "POST",
      pattern: /\/api\/relay\/v2\/catch-up$/,
      status: 500,
      body: () => ({ error: { code: "relay_down", message: "catch-up unavailable" } }),
    });
    const warnings: string[] = [];
    const session = await openSession(join(stateDir, "stores"), {
      bestEffortSync: true,
      onWarning: (message) => warnings.push(message),
    });
    try {
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("serving the last synced store");
      const error = await session.getObjectFresh(MISSING_ID).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(CliError);
      const cliError = error as InstanceType<typeof CliError>;
      expect(cliError.message).toContain("may be stale");
      expect((cliError.details as { stale?: boolean }).stale).toBe(true);
    } finally {
      session.close();
    }
  });
});
