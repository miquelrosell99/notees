// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  b64uDecode,
  b64uEncode,
  createKdfRecord,
  decryptBytes,
  deriveSubtreeWriteToken,
  generateKeyDistributionKeypair,
  generateMasterKey,
  openSealedKey,
  wrapWorkspaceKey,
  writeCapabilityHashOf,
} from "@notees/protocol";

import { clearCryptoCustody, deriveMasterKey } from "../src/core/crypto-custody.js";
import { publishLiveShare } from "../src/features/sharing/sealShare.js";
import type { AnyClient } from "../src/ui/app/clients.js";

const SERVER = "https://notees.example.com";
const WS = "0192a000-0000-7000-8000-000000000001";
const ROOT = "0192a000-0000-7000-8000-000000000a01";
const HTML = new TextEncoder().encode("<html><body><h1>Live plan</h1></body></html>");

afterEach(() => {
  vi.unstubAllGlobals();
  clearCryptoCustody();
});

describe("publishLiveShare", () => {
  it("registers a sealed subtree grant, authors the binding, mints a live link, and seals the live bundle", async () => {
    const master = await generateMasterKey();
    const handle = await deriveMasterKey("password-123", await createKdfRecord(master, "password-123"));
    const pair = await generateKeyDistributionKeypair();
    const wrappedSeed = await wrapWorkspaceKey(
      master,
      await crypto.subtle.importKey("raw", pair.privateKey as BufferSource, "AES-GCM", true, ["encrypt", "decrypt"]),
    );

    const calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    let keyringGets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body != null ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
        calls.push({ url, method, body });
        if (url.endsWith("/api/auth/me/keys")) {
          return Response.json({ publicKey: b64uEncode(pair.publicKey), wrappedPrivateKey: wrappedSeed });
        }
        if (url.endsWith(`/api/workspaces/${WS}/members`)) {
          return Response.json({
            activeEpoch: 0,
            members: [
              { userId: "u-self", email: "me@example.com", displayName: null, role: "owner", keyPublic: b64uEncode(pair.publicKey), hasKey: true },
            ],
          });
        }
        if (url.includes(`/api/workspaces/${WS}/subtree-keys`)) {
          if (method === "PUT") return Response.json({ ok: true, keyId: url.split("/").pop() });
          keyringGets += 1;
          return Response.json({ keys: [] });
        }
        if (url.endsWith("/api/shares") && method === "POST") {
          return Response.json({
            share: {
              id: "sh-1",
              token: "tok_live_00000000000000000000000",
              urlPath: "/s/tok_live_00000000000000000000000",
              nodeId: ROOT,
              workspaceId: WS,
              createdAt: 1,
              expiresAt: null,
              revokedAt: null,
              mode: "live",
              keyId: body!.keyId,
            },
          });
        }
        if (url.endsWith("/artifact") && method === "PUT") return new Response(null, { status: 204 });
        throw new Error(`unexpected fetch: ${method} ${url}`);
      }),
    );

    const setWorkspaceCapability = vi.fn(async () => {});
    const updateWorkspaceKeyring = vi.fn(async () => {});
    const client = {
      getWorkspaceId: () => WS,
      updateWorkspaceKeyring,
      setWorkspaceCapability,
      sync: vi.fn(async () => {}),
      getNode: (id: string) =>
        id === ROOT
          ? {
              id: ROOT,
              parentId: null,
              contentAst: [{ type: "text", text: "Live plan" }],
              isEmbedded: false,
              isClass: false,
              isActive: true,
              listStyle: null,
            }
          : undefined,
      getChildren: () => [],
    } as unknown as AnyClient;

    const sealed = await publishLiveShare(client, SERVER, "session-token", ROOT, async () => HTML);
    expect(keyringGets).toBeGreaterThan(0);
    expect(sealed.url).toContain("/s/tok_live_00000000000000000000000#");

    const keyId = sealed.url.split("#")[0]!.split("/").pop()!;
    void keyId;
    const grantPut = calls.find((c) => c.method === "PUT" && c.url.includes("/subtree-keys/"))!;
    const wraps = grantPut.body!.wraps as Array<{ userId: string; wrappedKey: string; role: string; writeTokenHash: string }>;
    expect(wraps[0]!.role).toBe("edit");
    const openedSubtreeKey = await openSealedKey(pair.privateKey, wraps[0]!.wrappedKey);
    expect(openedSubtreeKey).toEqual(sealed.keyBytes);
    expect(wraps[0]!.writeTokenHash).toBe(writeCapabilityHashOf(deriveSubtreeWriteToken(openedSubtreeKey)));
    expect(setWorkspaceCapability).toHaveBeenCalledWith(grantPut.url.split("/").pop(), ROOT, "edit");

    const mintCall = calls.find((c) => c.url.endsWith("/api/shares"))!;
    expect(mintCall.body).toMatchObject({ nodeId: ROOT, mode: "live" });

    const artifactPut = calls.find((c) => c.url.endsWith("/artifact"))!;
    const raw = b64uDecode(artifactPut.body!.ciphertext as string);
    const plain = JSON.parse(
      new TextDecoder().decode(
        await decryptBytes(
          await crypto.subtle.importKey("raw", sealed.keyBytes as BufferSource, "AES-GCM", false, ["decrypt"]),
          raw,
        ),
      ),
    ) as { v: number; rootNodeId: string; html: string; nodes: Array<{ id: string }> };
    expect(plain.v).toBe(1);
    expect(plain.rootNodeId).toBe(ROOT);
    expect(plain.html).toContain("Live plan");
    expect(plain.nodes.map((n) => n.id)).toEqual([ROOT]);
    void handle;
  });
});
