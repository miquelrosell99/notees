/**
 * Crypto-custody tests: the client-side key custody core.
 *
 * - deriveMasterKey unwraps the account master key (throws at the verifier
 *   on a wrong password — Review Focus 2).
 * - ensureWorkspaceKey: GET 404 → generate + wrap + PUT + return raw;
 *   GET 200 → unwrap + return raw; PUT failure throws clear; a wrapped key
 *   that does not open under the master key throws "wrong master key".
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createKdfRecord,
  exportAccountAgreementPublicKey,
  exportWorkspaceKey,
  generateAccountAgreementKeyPair,
  generateMasterKey,
  generateWorkspaceKey,
  importAccountAgreementPublicKey,
  openWorkspaceKeyForRecipient,
  unwrapWorkspaceKey,
  wrapWorkspaceKey,
  wrapWorkspaceKeyForRecipient,
  type AccountAgreementPublicJwk,
  type RecipientWorkspaceKeyWrap,
} from "@notees/protocol";

import {
  clearCryptoCustody,
  deriveMasterKey,
  ensureAccountIdentity,
  ensureWorkspaceKey,
  migrateLegacyWorkspaceKey,
  readWorkspaceKey,
  readWorkspaceKeyring,
  rotateWorkspaceEpoch,
} from "../src/core/crypto-custody.js";
import {
  persistDeviceWorkspaceKey,
  setWorkspaceKeyStoreForTests,
  type WorkspaceKeyRecord,
  type WorkspaceKeyStore,
} from "../src/core/master-key-storage.js";

const SERVER = "https://notees.example.com";
const TOKEN = "session-token";
const WS = "0192a000-0000-7000-8000-000000000001";
const PASSWORD = "correct horse battery staple";

afterEach(() => {
  vi.unstubAllGlobals();
  clearCryptoCustody();
  setWorkspaceKeyStoreForTests(undefined);
});

function memoryWorkspaceKeys(): WorkspaceKeyStore {
  const records = new Map<string, WorkspaceKeyRecord & { id: string }>();
  return {
    async store(id, record) {
      records.set(id, { id, ...record });
    },
    async load(id) {
      return records.get(id) ?? null;
    },
    async loadAll() {
      return [...records.values()];
    },
    async delete(id) {
      records.delete(id);
    },
    async deleteAll(workspaceId) {
      for (const id of records.keys()) {
        if (id === workspaceId || id.startsWith(`${workspaceId}:epoch:`)) records.delete(id);
      }
    },
  };
}

async function makeMaster(password = PASSWORD) {
  const master = await generateMasterKey();
  const kdf = await createKdfRecord(master, password);
  return { master, kdf };
}

describe("deriveMasterKey", () => {
  it("unwraps the kdf record; a wrong password throws at the verifier", async () => {
    const { kdf } = await makeMaster();
    await expect(deriveMasterKey(PASSWORD, kdf)).resolves.toBeDefined();
    await expect(deriveMasterKey("wrong password", kdf)).rejects.toThrow(/verifier|password/i);
  });
});

describe("ensureWorkspaceKey", () => {
  it("GET 404 → generates a key, PUTs it wrapped (openable under the master), returns the raw 32 bytes", async () => {
    const { master, kdf } = await makeMaster();
    const masterHandle = await deriveMasterKey(PASSWORD, kdf);

    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ method: init?.method ?? "GET", url, body: init?.body === undefined ? undefined : JSON.parse(String(init!.body)) });
        if (url.endsWith(`/api/workspaces/${WS}/key`) && (init?.method ?? "GET") === "GET") {
          return Response.json({ error: { message: "not found" } }, { status: 404 });
        }
        if (url.endsWith(`/api/workspaces/${WS}/key`) && init?.method === "PUT") {
          return new Response(null, { status: 204 });
        }
        throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    const raw = await ensureWorkspaceKey(SERVER, TOKEN, WS, masterHandle);
    expect(raw).toBeInstanceOf(Uint8Array);
    expect(raw.length).toBe(32);

    // The PUT carried a wrapped key openable under the master key.
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put).toBeDefined();
    const wrapped = (put.body as { wrappedKey: string }).wrappedKey;
    const reopened = await unwrapWorkspaceKey(master, wrapped);
    expect([...(await exportWorkspaceKey(reopened))]).toEqual([...raw]);
  });

  it("GET 200 → returns the raw key equal to the stored wrapped one", async () => {
    const { master, kdf } = await makeMaster();
    const masterHandle = await deriveMasterKey(PASSWORD, kdf);
    const workspaceKey = await generateWorkspaceKey();
    const wrapped = await wrapWorkspaceKey(master, workspaceKey);
    const expectedRaw = await exportWorkspaceKey(workspaceKey);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(`/api/workspaces/${WS}/key`) && (init?.method ?? "GET") === "GET") {
          return Response.json({ wrappedKey: wrapped });
        }
        throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    const raw = await ensureWorkspaceKey(SERVER, TOKEN, WS, masterHandle);
    expect([...raw]).toEqual([...expectedRaw]);
  });

  it("PUT failure (403) throws with a clear error", async () => {
    const { master, kdf } = await makeMaster();
    const masterHandle = await deriveMasterKey(PASSWORD, kdf);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(`/api/workspaces/${WS}/key`) && (init?.method ?? "GET") === "GET") {
          return Response.json({ error: { message: "not found" } }, { status: 404 });
        }
        if (url.endsWith(`/api/workspaces/${WS}/key`) && init?.method === "PUT") {
          return Response.json({ error: { message: "forbidden" } }, { status: 403 });
        }
        throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    await expect(ensureWorkspaceKey(SERVER, TOKEN, WS, masterHandle)).rejects.toThrow(/forbidden|403/i);
  });

  it("a stored key that does not open under the master throws 'wrong master key for this workspace'", async () => {
    const { master, kdf } = await makeMaster();
    const masterHandle = await deriveMasterKey(PASSWORD, kdf);
    // Wrapped under a DIFFERENT master.
    const otherMaster = await generateMasterKey();
    const workspaceKey = await generateWorkspaceKey();
    const wrapped = await wrapWorkspaceKey(otherMaster, workspaceKey);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(`/api/workspaces/${WS}/key`) && (init?.method ?? "GET") === "GET") {
          return Response.json({ wrappedKey: wrapped });
        }
        throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    await expect(ensureWorkspaceKey(SERVER, TOKEN, WS, masterHandle)).rejects.toThrow(
      /wrong master key for this workspace/i,
    );
  });
});

describe("ensureWorkspaceKey first-write-wins race", () => {
  it("two concurrent flights for the same workspace share ONE flight and resolve to the same key", async () => {
    const { master, kdf } = await makeMaster();
    const masterHandle = await deriveMasterKey(PASSWORD, kdf);

    let stored: string | null = null;
    let putCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "GET") {
          return stored === null
            ? Response.json({ error: { message: "not found" } }, { status: 404 })
            : Response.json({ wrappedKey: stored });
        }
        if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "PUT") {
          putCount += 1;
          if (stored !== null) {
            return Response.json(
              { error: { message: "a workspace key already exists" } },
              { status: 409 },
            );
          }
          stored = (JSON.parse(String(init!.body)) as { wrappedKey: string }).wrappedKey;
          return new Response(null, { status: 204 });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      }),
    );

    const [first, second] = await Promise.all([
      ensureWorkspaceKey(SERVER, TOKEN, WS, masterHandle),
      ensureWorkspaceKey(SERVER, TOKEN, WS, masterHandle),
    ]);

    expect([...first]).toEqual([...second]);
    expect(putCount).toBe(1); // in-flight dedupe: one PUT, not a racing pair
  });

  it("a PUT 409 adopts the winner's stored key (re-GET + unwrap under the master)", async () => {
    const { master, kdf } = await makeMaster();
    const masterHandle = await deriveMasterKey(PASSWORD, kdf);
    const winnerKey = await generateWorkspaceKey();
    const winnerWrapped = await wrapWorkspaceKey(master, winnerKey);
    const expectedRaw = await exportWorkspaceKey(winnerKey);

    // A concurrent device already stored its key; the client's FIRST GET is
    // the racy read that still sees 404, so it generates and loses the PUT
    // race (409) — it must then re-GET and adopt the winner's key.
    let firstGet = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "GET") {
          if (firstGet) {
            firstGet = false;
            return Response.json({ error: { message: "not found" } }, { status: 404 });
          }
          return Response.json({ wrappedKey: winnerWrapped });
        }
        if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "PUT") {
          return Response.json(
            { error: { message: "a workspace key already exists" } },
            { status: 409 },
          );
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      }),
    );

    const raw = await ensureWorkspaceKey(SERVER, TOKEN, WS, masterHandle);
    expect([...raw]).toEqual([...expectedRaw]);
  });

  it("a PUT 409 whose stored key does NOT open under the master throws the wrong-master error (a real error state)", async () => {
    const { master, kdf } = await makeMaster();
    const masterHandle = await deriveMasterKey(PASSWORD, kdf);
    const otherMaster = await generateMasterKey();
    const winnerKey = await generateWorkspaceKey();
    const winnerWrapped = await wrapWorkspaceKey(otherMaster, winnerKey);

    let stored: string | null = null;
    let putCount = 0;
    let firstGet = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "GET") {
          if (firstGet) {
            firstGet = false;
            return Response.json({ error: { message: "not found" } }, { status: 404 });
          }
          return Response.json({ wrappedKey: winnerWrapped });
        }
        if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "PUT") {
          putCount += 1;
          return Response.json(
            { error: { message: "a workspace key already exists" } },
            { status: 409 },
          );
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      }),
    );

    await expect(ensureWorkspaceKey(SERVER, TOKEN, WS, masterHandle)).rejects.toThrow(
      /wrong master key for this workspace/i,
    );
  });
});

describe("readWorkspaceKey (the read-only open path)", () => {
  it("GET 404 → null (plaintext), with NO generate and NO PUT", async () => {
    const { master, kdf } = await makeMaster();
    const masterHandle = await deriveMasterKey(PASSWORD, kdf);

    let putCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "GET") {
          return Response.json({ error: { message: "not found" } }, { status: 404 });
        }
        if (url.endsWith(`/api/workspaces/${WS}/key`) && method === "PUT") {
          putCount += 1;
          return new Response(null, { status: 204 });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      }),
    );

    await expect(readWorkspaceKey(SERVER, TOKEN, WS, masterHandle)).resolves.toBeNull();
    expect(putCount).toBe(0);
  });

  it("GET 200 → unwraps to the stored key and caches it (the second read is fetch-free)", async () => {
    const { master, kdf } = await makeMaster();
    const masterHandle = await deriveMasterKey(PASSWORD, kdf);
    const workspaceKey = await generateWorkspaceKey();
    const wrapped = await wrapWorkspaceKey(master, workspaceKey);
    const expectedRaw = await exportWorkspaceKey(workspaceKey);

    let getCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(`/api/workspaces/${WS}/key`) && (init?.method ?? "GET") === "GET") {
          getCount += 1;
          return Response.json({ wrappedKey: wrapped });
        }
        throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    const first = await readWorkspaceKey(SERVER, TOKEN, WS, masterHandle);
    expect(first !== null && [...first]).toEqual([...expectedRaw]);
    const second = await readWorkspaceKey(SERVER, TOKEN, WS, masterHandle);
    expect(second !== null && [...second]).toEqual([...expectedRaw]);
    expect(getCount).toBe(1);
  });

  it("a stored key wrapped for a DIFFERENT master throws the wrong-master error", async () => {
    const { master, kdf } = await makeMaster();
    const masterHandle = await deriveMasterKey(PASSWORD, kdf);
    const otherMaster = await generateMasterKey();
    const workspaceKey = await generateWorkspaceKey();
    const wrapped = await wrapWorkspaceKey(otherMaster, workspaceKey);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith(`/api/workspaces/${WS}/key`) && (init?.method ?? "GET") === "GET") {
          return Response.json({ wrappedKey: wrapped });
        }
        throw new Error(`unexpected fetch: ${init?.method ?? "GET"} ${url}`);
      }),
    );

    await expect(readWorkspaceKey(SERVER, TOKEN, WS, masterHandle)).rejects.toThrow(
      /wrong master key for this workspace/i,
    );
  });
});


describe("recipient identity and epoch custody", () => {
  it("keeps two accounts' master keys and public identities distinct", async () => {
    const identities = new Map<string, { publicJwk: AccountAgreementPublicJwk; wrappedPrivateKey: string }>();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const token = new Headers(init?.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
      if (url.endsWith("/api/auth/keys") && method === "GET") {
        const identity = identities.get(token);
        return identity === undefined
          ? Response.json({ error: { message: "not found" } }, { status: 404 })
          : Response.json(identity);
      }
      if (url.endsWith("/api/auth/keys") && method === "POST") {
        const identity = JSON.parse(String(init!.body)) as { publicJwk: AccountAgreementPublicJwk; wrappedPrivateKey: string };
        identities.set(token, identity);
        return Response.json(identity, { status: 201 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }));

    const firstMaster = await generateMasterKey();
    await deriveMasterKey(PASSWORD, await createKdfRecord(firstMaster, PASSWORD));
    const first = await ensureAccountIdentity(SERVER, "account-a", "user-a");
    const secondMaster = await generateMasterKey();
    await deriveMasterKey(PASSWORD, await createKdfRecord(secondMaster, PASSWORD));
    const second = await ensureAccountIdentity(SERVER, "account-b", "user-b");

    expect(firstMaster).not.toBe(secondMaster);
    expect(first.userId).toBe("user-a");
    expect(second.userId).toBe("user-b");
    expect(first.fingerprint).not.toBe(second.fingerprint);
    expect(identities.get("account-a")?.publicJwk).toEqual(first.publicJwk);
    expect(identities.get("account-b")?.publicJwk).toEqual(second.publicJwk);
  });

  it("refuses a wrap issued to another recipient instead of falling back to the singleton key", async () => {
    setWorkspaceKeyStoreForTests(memoryWorkspaceKeys());
    const identities = new Map<string, { publicJwk: AccountAgreementPublicJwk; wrappedPrivateKey: string }>();
    const firstMaster = await generateMasterKey();
    await deriveMasterKey(PASSWORD, await createKdfRecord(firstMaster, PASSWORD));
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const token = new Headers(init?.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
      if (url.endsWith("/api/auth/keys") && method === "GET") {
        const identity = identities.get(token);
        return identity === undefined
          ? Response.json({ error: { message: "not found" } }, { status: 404 })
          : Response.json(identity);
      }
      if (url.endsWith("/api/auth/keys") && method === "POST") {
        const identity = JSON.parse(String(init!.body)) as { publicJwk: AccountAgreementPublicJwk; wrappedPrivateKey: string };
        identities.set(token, identity);
        return Response.json(identity, { status: 201 });
      }
      if (url.endsWith(`/api/workspaces/${WS}/keys`) && method === "GET") {
        return Response.json({ workspaceId: WS, currentEpoch: 0, wraps: [wrap] });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }));
    const first = await ensureAccountIdentity(SERVER, "account-a", "user-a");
    const secondMaster = await generateMasterKey();
    await deriveMasterKey(PASSWORD, await createKdfRecord(secondMaster, PASSWORD));
    const second = await ensureAccountIdentity(SERVER, "account-b", "user-b");
    const workspaceKey = await generateWorkspaceKey();
    const wrap = await wrapWorkspaceKeyForRecipient(
      await importAccountAgreementPublicKey(second.publicJwk),
      workspaceKey,
      { workspaceId: WS, recipientId: second.userId, keyEpoch: 0 },
    );
    expect(first.userId).not.toBe(second.userId);

    await deriveMasterKey(PASSWORD, await createKdfRecord(firstMaster, PASSWORD));
    await expect(readWorkspaceKeyring(SERVER, "account-a", WS, { userId: first.userId })).rejects.toThrow(
      /different recipient/i,
    );
  });

  it("adopts the creator's legacy singleton unchanged as epoch 0", async () => {
    setWorkspaceKeyStoreForTests(memoryWorkspaceKeys());
    const master = await generateMasterKey();
    const handle = await deriveMasterKey(PASSWORD, await createKdfRecord(master, PASSWORD));
    const workspaceKey = await generateWorkspaceKey();
    const wrappedKey = await wrapWorkspaceKey(handle.key, workspaceKey);
    let epochPosts = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith(`/api/workspaces/${WS}/keys`) && method === "GET") {
        return Response.json({
          workspaceId: WS,
          currentEpoch: 0,
          wraps: [],
          legacyWrappedKey: { keyEpoch: 0, wrappedKey },
        });
      }
      if (url.endsWith(`/api/workspaces/${WS}/key-epochs`) && method === "POST") {
        epochPosts += 1;
        return Response.json({ currentEpoch: 0 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }));

    const migrated = await migrateLegacyWorkspaceKey(SERVER, TOKEN, WS);

    expect(migrated.currentEpoch).toBe(0);
    expect(migrated.keys).toHaveLength(1);
    expect(migrated.keys[0]!.key).toEqual(await exportWorkspaceKey(workspaceKey));
    expect(epochPosts).toBe(0);
  });

  it("atomically rotates for every retained identity and persists the new current epoch", async () => {
    setWorkspaceKeyStoreForTests(memoryWorkspaceKeys());
    const master = await generateMasterKey();
    await deriveMasterKey(PASSWORD, await createKdfRecord(master, PASSWORD));
    await persistDeviceWorkspaceKey(WS, await generateWorkspaceKey(), 0);
    const other = await generateAccountAgreementKeyPair();
    const otherPublicJwk = await exportAccountAgreementPublicKey(other.publicKey);
    let accountIdentity: { publicJwk: AccountAgreementPublicJwk; wrappedPrivateKey: string } | undefined;
    let body: {
      expectedEpoch: number;
      newEpoch: number;
      wraps: RecipientWorkspaceKeyWrap[];
      removeUserIds: string[];
    } | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/auth/me")) return Response.json({ id: "user-a", email: "a@example.com" });
      if (url.endsWith("/api/auth/keys") && method === "GET") {
        return accountIdentity === undefined
          ? Response.json({ error: { message: "not found" } }, { status: 404 })
          : Response.json(accountIdentity);
      }
      if (url.endsWith("/api/auth/keys") && method === "POST") {
        accountIdentity = JSON.parse(String(init!.body));
        return Response.json(accountIdentity, { status: 201 });
      }
      if (url.endsWith("/api/users/user-b/key")) return Response.json({ publicJwk: otherPublicJwk });
      if (url.endsWith(`/api/workspaces/${WS}/key-epochs`) && method === "POST") {
        body = JSON.parse(String(init!.body));
        return Response.json({ currentEpoch: 1 });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }));

    const rotated = await rotateWorkspaceEpoch(SERVER, TOKEN, WS, 0, ["user-a", "user-b"], ["user-c"]);

    expect(body?.expectedEpoch).toBe(0);
    expect(body?.newEpoch).toBe(1);
    expect(body?.removeUserIds).toEqual(["user-c"]);
    expect(body?.wraps.map((entry) => entry.recipientId).sort()).toEqual(["user-a", "user-b"]);
    expect(rotated.currentEpoch).toBe(1);
    expect(rotated.keys.map((entry) => entry.keyEpoch)).toEqual([0, 1]);
    const otherWrap = body!.wraps.find((entry) => entry.recipientId === "user-b")!;
    const opened = await openWorkspaceKeyForRecipient(other.privateKey, otherWrap, {
      workspaceId: WS,
      recipientId: "user-b",
      keyEpoch: 1,
    });
    expect(await exportWorkspaceKey(opened)).toEqual(rotated.keys.find((entry) => entry.keyEpoch === 1)!.key);
  });
});
