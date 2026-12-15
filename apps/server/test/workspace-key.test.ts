/**
 * workspace_key storage tests: the E2EE custody row (one opaque wrapped-key
 * string per workspace). The server never sees the master key or any
 * unwrapped workspace key — this table is the whole custody surface.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AuthStorage } from "../src/auth.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function openStorage(): AuthStorage {
  const dir = mkdtempSync(join(tmpdir(), "notees-workspace-key-"));
  dirs.push(dir);
  return new AuthStorage(join(dir, "relay.db"));
}

describe("workspace_key storage", () => {
  const USER_A = "0192a000-0000-7000-8000-0000000000a1";
  const USER_B = "0192a000-0000-7000-8000-0000000000b1";

  it("put/get round-trips the wrapped key and the creator's epoch-0 member wrap", () => {
    const auth = openStorage();
    auth.createUser({ id: USER_A, email: "a@example.com", passwordHash: "x" });
    auth.createWorkspace({ id: "0192a000-0000-7000-8000-000000000001" });
    auth.addMember("0192a000-0000-7000-8000-000000000001", USER_A, "owner");
    expect(auth.getWorkspaceKey("0192a000-0000-7000-8000-000000000001")).toBeUndefined();
    auth.putWorkspaceKey("0192a000-0000-7000-8000-000000000001", USER_A, "b64u-wrapped-key-material");
    expect(auth.getWorkspaceKey("0192a000-0000-7000-8000-000000000001")).toBe(
      "b64u-wrapped-key-material",
    );
    expect(auth.getMemberKeys("0192a000-0000-7000-8000-000000000001", USER_A)).toEqual([
      { epoch: 0, wrappedKey: "b64u-wrapped-key-material" },
    ]);
  });

  it("first write wins per (workspace, user, epoch); rotation advances the latest member key", () => {
    const auth = openStorage();
    auth.createUser({ id: USER_A, email: "a@example.com", passwordHash: "x" });
    auth.createUser({ id: USER_B, email: "b@example.com", passwordHash: "x" });
    auth.createWorkspace({ id: "ws-1" });
    auth.addMember("ws-1", USER_A, "owner");
    auth.putWorkspaceKey("ws-1", USER_A, "wrapped-v1");
    auth.putWorkspaceKey("ws-1", USER_A, "wrapped-v2");
    expect(auth.getWorkspaceKey("ws-1")).toBe("wrapped-v1");
    auth.addMemberWithKeys("ws-1", USER_B, "member", [{ epoch: 0, wrappedKey: "wrapped-b-epoch0" }]);
    auth.rotateWorkspaceKeys("ws-1", 1, [
      { userId: USER_A, wrappedKey: "wrapped-a-epoch1" },
      { userId: USER_B, wrappedKey: "wrapped-b-epoch1" },
    ]);
    expect(auth.getActiveKeyEpoch("ws-1")).toBe(1);
    expect(auth.getLatestMemberKey("ws-1", USER_A)).toEqual({ epoch: 1, wrappedKey: "wrapped-a-epoch1" });
    expect(auth.getMemberKeys("ws-1", USER_B)).toHaveLength(2);
  });

  it("rows are keyed per workspace and persist across reopen", () => {
    const auth = openStorage();
    auth.createUser({ id: USER_A, email: "a@example.com", passwordHash: "x" });
    auth.putWorkspaceKey("ws-1", USER_A, "wrapped-a");
    auth.putWorkspaceKey("ws-2", USER_A, "wrapped-b");
    const dir = dirs[dirs.length - 1]!;
    const reopened = new AuthStorage(join(dir, "relay.db"));
    expect(reopened.getWorkspaceKey("ws-1")).toBe("wrapped-a");
    expect(reopened.getWorkspaceKey("ws-2")).toBe("wrapped-b");
    expect(reopened.getWorkspaceKey("ws-unknown")).toBeUndefined();
  });
});
