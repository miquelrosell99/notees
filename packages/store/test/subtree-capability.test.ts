import { afterEach, describe, expect, it } from "vitest";
import { newEnvelope, type Envelope } from "@notees/protocol";

import {
  getSubtreeCapability,
  resolveSubtreeKeyId,
  Store,
  SubtreeScopeError,
} from "../src/index.js";
import { betterSqlite3Backend } from "../src/adapters/better-sqlite3.js";

const WS = "0192a000-0000-7000-8000-000000000001";
const ACTOR = "0192a000-0000-7000-8000-000000000002";
const PAGE = "0192a000-0000-7000-8000-000000000a01";
const CHILD = "0192a000-0000-7000-8000-000000000a02";
const OUTSIDE = "0192a000-0000-7000-8000-000000000b01";
const KEY_ID = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

let clock = 1_700_000_100_000;
function env(
  opType: string,
  payload: Record<string, unknown>,
  affected: string[] = [],
  keyId?: string,
): Envelope {
  clock += 1;
  return newEnvelope({
    workspaceId: WS,
    actorId: ACTOR,
    deviceId: "test",
    hlc: { physical: clock, logical: 0 },
    affectedNodeIds: affected,
    ...(keyId !== undefined ? { keyId } : {}),
    opType,
    payload,
  });
}

function page(id: string, title: string): Envelope {
  return env("object.create", {
    objectId: id,
    isEmbedded: false,
    contentAst: [{ type: "text", text: title }],
  });
}

describe("subtree capability keys (workspace.capability.set + write scope)", () => {
  let store: Store | null = null;
  afterEach(() => {
    store?.close();
    store = null;
  });

  function openWithTree(): Store {
    store = Store.open(betterSqlite3Backend(":memory:"));
    store.apply(page(PAGE, "Shared root"));
    store.apply(
      env("object.create", {
        objectId: CHILD,
        parentId: PAGE,
        isEmbedded: true,
        contentAst: [{ type: "text", text: "Child block" }],
      }),
    );
    store.apply(page(OUTSIDE, "Private page"));
    return store;
  }

  it("resolves the covering edit keyId and accepts in-subtree writes while rejecting out-of-scope targets and parents", () => {
    const s = openWithTree();
    s.apply(env("workspace.capability.set", { keyId: KEY_ID, rootNodeId: PAGE, role: "edit" }));
    expect(getSubtreeCapability(s.database, WS, KEY_ID)?.role).toBe("edit");
    expect(resolveSubtreeKeyId(s.database, WS, [CHILD])).toBe(KEY_ID);
    expect(resolveSubtreeKeyId(s.database, WS, [CHILD, OUTSIDE])).toBeUndefined();
    expect(resolveSubtreeKeyId(s.database, WS, [PAGE])).toBe(KEY_ID);

    // In-scope update + create under the subtree key apply cleanly.
    s.apply(
      env(
        "object.update",
        { objectId: CHILD, contentAst: [{ type: "text", text: "Edited in scope" }] },
        [CHILD],
        KEY_ID,
      ),
    );
    const grandchild = "0192a000-0000-7000-8000-000000000a03";
    s.apply(
      env(
        "object.create",
        { objectId: grandchild, parentId: CHILD, isEmbedded: true, contentAst: [{ type: "text", text: "Nested" }] },
        [grandchild],
        KEY_ID,
      ),
    );
    expect(resolveSubtreeKeyId(s.database, WS, [grandchild])).toBe(KEY_ID);

    // Out-of-subtree target is refused loud and never applied.
    expect(() =>
      s.apply(
        env("object.update", { objectId: OUTSIDE, icon: "lock" }, [OUTSIDE], KEY_ID),
      ),
    ).toThrow(SubtreeScopeError);
    expect(s.getNode(OUTSIDE)?.icon).toBeNull();

    // Creating at the workspace root (parentId absent) is refused.
    expect(() =>
      s.apply(
        env(
          "object.create",
          { objectId: "0192a000-0000-7000-8000-000000000c99", isEmbedded: false, contentAst: [] },
          ["0192a000-0000-7000-8000-000000000c99"],
          KEY_ID,
        ),
      ),
    ).toThrow(SubtreeScopeError);

    // Moving a granted node OUT of the subtree is refused.
    expect(() =>
      s.apply(
        env("object.move", { objectId: CHILD, parentId: OUTSIDE }, [CHILD], KEY_ID),
      ),
    ).toThrow(SubtreeScopeError);
  });

  it("enforces LWW on capability bindings and rejects writes under read-only or revoked bindings", () => {
    const s = openWithTree();
    const granted = env("workspace.capability.set", { keyId: KEY_ID, rootNodeId: PAGE, role: "edit" });
    s.apply(granted);
    // A stale read binding (lower HLC) cannot downgrade the edit grant.
    const stale = newEnvelope({
      ...env("workspace.capability.set", { keyId: KEY_ID, rootNodeId: PAGE, role: "read" }),
      hlc: { physical: granted.hlc.physical - 1, logical: 0 },
    });
    s.apply(stale);
    expect(getSubtreeCapability(s.database, WS, KEY_ID)?.role).toBe("edit");

    // A newer read-only binding drops write authorization.
    s.apply(env("workspace.capability.set", { keyId: KEY_ID, rootNodeId: PAGE, role: "read" }));
    expect(resolveSubtreeKeyId(s.database, WS, [CHILD])).toBeUndefined();
    expect(() =>
      s.apply(env("object.update", { objectId: CHILD, icon: "star" }, [CHILD], KEY_ID)),
    ).toThrow(SubtreeScopeError);

    // Revocation kills the binding.
    s.apply(env("workspace.capability.set", { keyId: KEY_ID, rootNodeId: PAGE, role: "revoked" }));
    expect(() =>
      s.apply(env("object.update", { objectId: CHILD, icon: "star" }, [CHILD], KEY_ID)),
    ).toThrow(SubtreeScopeError);

    // Unregistered keyId fails loud too.
    expect(() =>
      s.apply(env("object.update", { objectId: CHILD, icon: "star" }, [CHILD], "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB")),
    ).toThrow(SubtreeScopeError);
  });
});
