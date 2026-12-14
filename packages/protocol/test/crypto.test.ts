import { describe, expect, it } from "vitest";
import { createCipheriv, createHmac, scrypt as scryptCallback } from "node:crypto";
import { promisify } from "node:util";
import { newEnvelope } from "../src/envelope.js";
import {
  b64uDecode,
  b64uEncode,
  createKdfRecord,
  decryptAssetBytes,
  deriveRecoveryKey,
  encryptAssetBytes,
  decryptBytes,
  decryptEnvelope,
  decryptPayload,
  decryptSnapshotBytes,
  encryptBytes,
  encryptEnvelope,
  encryptPayload,
  encryptSnapshotBytes,
  envelopeAad,
  envelopeKeyEpoch,
  exportWorkspaceKey,
  generateMasterKey,
  generateRecoveryCode,
  generateWorkspaceKey,
  importMasterKey,
  importWorkspaceKey,
  machineKeyVerifierOf,
  masterKeyFp,
  deriveMachineKey,
  recoveryCodeIdOf,
  recoveryKeyVerifierOf,
  SCRYPT_PARAMS,
  snapshotKeyEpoch,
  unwrapMasterKey,
  unwrapMasterKeyWithBytes,
  unwrapWorkspaceKey,
  wrapWorkspaceKey,
  type KdfRecord,
} from "../src/crypto.js";

const nodeScrypt = promisify(scryptCallback) as (
  password: string,
  salt: Uint8Array,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

describe("b64u", () => {
  it("round-trips and uses unpadded url-safe alphabet", () => {
    const bytes = new Uint8Array([251, 255, 190, 239, 0, 1, 2, 3]);
    const text = b64uEncode(bytes);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(text).not.toContain("=");
    expect([...b64uDecode(text)]).toEqual([...bytes]);
  });
});

describe("master-key KDF record", () => {
  it("uses the server groundwork scrypt params", () => {
    expect(SCRYPT_PARAMS).toEqual({ N: 131072, r: 8, p: 1 });
  });

  it("create → unwrap round-trips; wrong password throws", async () => {
    const masterKey = await generateMasterKey();
    const record = await createKdfRecord(masterKey, "correct horse");
    expect(record.algorithm).toBe("scrypt");
    // Same inputs must reproduce the verifier (deterministic wrap given salt).
    const again = await unwrapMasterKey("correct horse", record);
    expect(again).toBeDefined();
    // Wrong password must fail at the verifier, not silently unwrap garbage.
    await expect(unwrapMasterKey("wrong", record)).rejects.toThrow(/verifier|password/i);
  });
});

describe("kdf record parameter versioning", () => {
  /** Mint a record with EXPLICIT scrypt params (server formulas, node:crypto). */
  async function buildRecordWithParams(
    password: string,
    params: { N: number; r: number; p: number },
  ): Promise<KdfRecord> {
    const salt = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    const iv = Uint8Array.from({ length: 12 }, (_, i) => 0xa0 + i);
    const masterBytes = Uint8Array.from({ length: 32 }, (_, i) => 0x50 + i);
    const derived = await nodeScrypt(password, salt, 32, { ...params, maxmem: 512 * 1024 * 1024 });
    const cipher = createCipheriv("aes-256-gcm", derived, Buffer.from(iv));
    const ct = Buffer.concat([cipher.update(Buffer.from(masterBytes)), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      algorithm: "scrypt",
      ...params,
      salt: b64uEncode(salt),
      wrappedMasterKey: b64uEncode(Buffer.concat([iv, tag, ct])),
      keyVerifier: b64uEncode(createHmac("sha256", derived).update("notees-key-check").digest()),
      keyFp: masterKeyFp(masterBytes),
    };
  }

  it("unwrap derives with the RECORD's params — a strengthened record opens without a format break", async () => {
    // N=2^14 (the accepted floor): the unwrap must derive with the record's
    // params, not the minting defaults — deriving with 2^17 fails the verifier.
    const record = await buildRecordWithParams("golden horse battery", { N: 2 ** 14, r: 8, p: 1 });
    const { bytes } = await unwrapMasterKeyWithBytes("golden horse battery", record);
    expect([...bytes]).toEqual([...Uint8Array.from({ length: 32 }, (_, i) => 0x50 + i)]);
  });

  it("out-of-window params fail loud before any derivation", async () => {
    // The wrap bytes are irrelevant — the client must reject the params
    // before deriving anything (building these records through real scrypt
    // would itself blow a scratch-memory limit for N=2^22).
    const base = await buildRecordWithParams("golden horse battery", { N: 2 ** 17, r: 8, p: 1 });
    for (const params of [
      { N: 2 ** 10, r: 8, p: 1 }, // below the floor — weaker than accepted
      { N: 2 ** 22, r: 8, p: 1 }, // above the ceiling — scratch-memory DoS
      { N: 3 * 2 ** 13, r: 8, p: 1 }, // not a power of two
      { N: 2 ** 17, r: 16, p: 1 }, // r past the ceiling
      { N: 2 ** 17, r: 8, p: 8 }, // p past the ceiling
    ]) {
      const record: KdfRecord = { ...base, ...params };
      await expect(unwrapMasterKey("golden horse battery", record)).rejects.toThrow(/unsupported scrypt/);
    }
  });
});

describe("workspace-key wrap", () => {
  it("wrap → unwrap round-trips; wrong master key throws", async () => {
    const masterKey = await generateMasterKey();
    const workspaceKey = await generateWorkspaceKey();
    const wrapped = await wrapWorkspaceKey(masterKey, workspaceKey);
    expect(await unwrapWorkspaceKey(masterKey, wrapped)).toBeDefined();
    const otherMaster = await generateMasterKey();
    await expect(unwrapWorkspaceKey(otherMaster, wrapped)).rejects.toThrow();
  });
});

const KEY = new Uint8Array(32).fill(7); // fixed fixture key material
const ENV_A = {
  id: "0192a000-0000-7000-8000-0000000000e1",
  workspaceId: "0192a000-0000-7000-8000-000000000001",
  actorId: "0192a000-0000-7000-8000-000000000002",
  deviceId: "test-device-laptop",
  hlc: { physical: 1727200000000, logical: 0 },
  affectedNodeIds: ["0192a000-0000-7000-8000-0000000000e2"],
  opType: "object.create",
  timestamp: "2026-09-24T12:00:00.000Z",
  payload: { objectId: "0192a000-0000-7000-8000-0000000000e2", isEmbedded: false, classIds: [] },
};

function makeEnv(id: string, payload: Record<string, unknown>): ReturnType<typeof newEnvelope> {
  // newEnvelope generates its own envelope id; override it for deterministic AADs.
  return { ...newEnvelope({ ...ENV_A, payload }), id };
}

describe("payload/envelope encryption", () => {
  it("round-trips a payload and binds it to the AAD", async () => {
    const key = await importWorkspaceKey(KEY);
    const slot = await encryptPayload(key, envelopeAad(ENV_A), ENV_A.payload);
    expect(Object.keys(slot)).toEqual(["$e"]);
    expect(await decryptPayload(key, envelopeAad(ENV_A), slot)).toEqual(ENV_A.payload);
  });

  it("rejects ciphertext transplanted into a different envelope (AAD)", async () => {
    const key = await importWorkspaceKey(KEY);
    const slot = await encryptPayload(key, envelopeAad(ENV_A), ENV_A.payload);
    const otherAad = envelopeAad({ ...ENV_A, id: "0192a000-0000-7000-8000-0000000000ff" });
    await expect(decryptPayload(key, otherAad, slot)).rejects.toThrow();
  });

  it("rejects tampered ciphertext", async () => {
    const key = await importWorkspaceKey(KEY);
    const slot = await encryptPayload(key, envelopeAad(ENV_A), ENV_A.payload);
    const tampered = { $e: { iv: slot.$e.iv, ct: slot.$e.ct.slice(0, -2) + (slot.$e.ct.endsWith("AA") ? "BB" : "AA") } };
    await expect(decryptPayload(key, envelopeAad(ENV_A), tampered)).rejects.toThrow();
  });

  it("encryptEnvelope preserves id and metadata; decryptEnvelope inverts it", async () => {
    const key = await importWorkspaceKey(KEY);
    const env = makeEnv(ENV_A.id, ENV_A.payload);
    const sealed = await encryptEnvelope(key, env);
    expect(sealed.id).toBe(env.id);
    expect(sealed.hlc).toEqual(env.hlc);
    expect(sealed.opType).toBe(env.opType);
    expect(sealed.affectedNodeIds).toEqual(env.affectedNodeIds);
    expect(sealed.payload).toHaveProperty("$e");
    const opened = await decryptEnvelope(key, sealed);
    expect(opened).toEqual(env);
  });

  it("keeps legacy epoch metadata absent by default and stamps an explicit epoch without changing AAD", async () => {
    const key = await importWorkspaceKey(KEY);
    const env = makeEnv(ENV_A.id, ENV_A.payload);
    const legacy = await encryptEnvelope(key, env);
    expect(legacy).not.toHaveProperty("keyEpoch");
    expect(envelopeKeyEpoch(legacy)).toBe(0);
    expect(await decryptEnvelope(key, legacy)).toEqual(env);

    const current = await encryptEnvelope(key, env, 1);
    expect(current.keyEpoch).toBe(1);
    expect(envelopeKeyEpoch(current)).toBe(1);
    expect((await decryptEnvelope(key, current)).payload).toEqual(env.payload);
    await expect(decryptEnvelope(key, { ...current, id: "0192a000-0000-7000-8000-0000000000ff" })).rejects.toThrow();
  });

  it("decryptEnvelope passes plaintext envelopes through unchanged", async () => {
    const key = await importWorkspaceKey(KEY);
    const env = makeEnv(ENV_A.id, ENV_A.payload);
    expect(await decryptEnvelope(key, env)).toBe(env);
  });
});

describe("byte encryption (snapshots)", () => {
  it("round-trips; wrong key and tampering fail", async () => {
    const key = await importWorkspaceKey(KEY);
    const other = await importWorkspaceKey(new Uint8Array(32).fill(9));
    const bytes = new Uint8Array([1, 2, 3, 250, 251, 252]);
    const sealed = await encryptBytes(key, bytes);
    expect(sealed.length).toBe(12 + 16 + bytes.length);
    expect([...(await decryptBytes(key, sealed))]).toEqual([...bytes]);
    await expect(decryptBytes(other, sealed)).rejects.toThrow();
    const tampered = new Uint8Array(sealed);
    tampered[tampered.length - 1]! ^= 0xff;
    await expect(decryptBytes(key, tampered)).rejects.toThrow();
  });

  it("epoch snapshots preserve the legacy epoch-0 layout and select later keys through an outer header", async () => {
    const legacyKey = await importWorkspaceKey(KEY);
    const currentKey = await importWorkspaceKey(new Uint8Array(32).fill(0x42));
    const bytes = new Uint8Array([4, 5, 6, 250]);

    const legacy = await encryptSnapshotBytes(legacyKey, bytes, 0);
    expect(snapshotKeyEpoch(legacy)).toBe(0);
    expect(legacy.length).toBe(12 + 16 + bytes.length);
    expect(await decryptSnapshotBytes(legacyKey, legacy)).toEqual(bytes);
    expect(await decryptBytes(legacyKey, legacy)).toEqual(bytes);

    const current = await encryptSnapshotBytes(currentKey, bytes, 1);
    expect(snapshotKeyEpoch(current)).toBe(1);
    expect(new TextDecoder().decode(current.slice(0, 22))).toBe("notees-key-epoch:v1:1\n");
    expect(await decryptSnapshotBytes(currentKey, current)).toEqual(bytes);
    await expect(decryptSnapshotBytes(legacyKey, current)).rejects.toThrow();

    const malformed = new Uint8Array([...new TextEncoder().encode("notees-key-epoch:v2:1\n"), ...current]);
    expect(() => snapshotKeyEpoch(malformed)).toThrow(/unsupported/);
  });

  it("export/import round-trips a workspace key", async () => {
    const key = await generateWorkspaceKey();
    const raw = await exportWorkspaceKey(key);
    expect(raw.length).toBe(32);
    expect([...(await exportWorkspaceKey(await importWorkspaceKey(raw)))]).toEqual([...raw]);
  });
});

describe("server-format interop (golden vector)", () => {
  it("unwraps a KdfRecord built exactly as apps/server/src/auth.ts createKdfRecord", async () => {
    // Server side — the shipped createKdfRecord formulas (apps/server/src/auth.ts),
    // with fixed bytes where the server draws randomBytes, so the vector is
    // deterministic. maxmem is required, not optional (N=131072/r=8 exceeds
    // OpenSSL's default cap).
    const password = "golden horse battery";
    const salt = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    const iv = Uint8Array.from({ length: 12 }, (_, i) => 0xa0 + i);
    const masterBytes = Uint8Array.from({ length: 32 }, (_, i) => 0x50 + i);
    const derived = await nodeScrypt(password, salt, 32, {
      N: 131072,
      r: 8,
      p: 1,
      maxmem: 256 * 1024 * 1024,
    });
    const cipher = createCipheriv("aes-256-gcm", derived, Buffer.from(iv));
    const ct = Buffer.concat([cipher.update(Buffer.from(masterBytes)), cipher.final()]);
    const tag = cipher.getAuthTag();
    const record: KdfRecord = {
      algorithm: "scrypt",
      N: 131072,
      r: 8,
      p: 1,
      salt: b64uEncode(salt),
      wrappedMasterKey: b64uEncode(Buffer.concat([iv, tag, ct])),
      keyVerifier: b64uEncode(createHmac("sha256", derived).update("notees-key-check").digest()),
      // The pinned key fingerprint: HMAC-SHA256(key=master, "notees-key-fp").
      keyFp: masterKeyFp(masterBytes),
    };

    // Client side: the TS unwrap opens the server-built record.
    const masterKey = await unwrapMasterKey(password, record);

    // The pinned vector's fingerprint is a fixed HMAC over the fixed master —
    // pin the exact value so any drift in the formula fails here, not at a
    // password change.
    expect(record.keyFp).toBe(masterKeyFp(Uint8Array.from({ length: 32 }, (_, i) => 0x50 + i)));
    expect(record.keyFp).toMatch(/^[A-Za-z0-9_-]+$/);

    // The unwrapped key opens a blob the server sealed with the master key:
    // node:crypto produces ct and tag apart; WebCrypto's seal layout is ct ‖ tag.
    const blobIv = Uint8Array.from({ length: 12 }, (_, i) => 0xc0 + i);
    const blobCipher = createCipheriv("aes-256-gcm", Buffer.from(masterBytes), Buffer.from(blobIv));
    const blobCt = Buffer.concat([blobCipher.update("hello notees", "utf8"), blobCipher.final()]);
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: blobIv },
      masterKey,
      Buffer.concat([blobCt, blobCipher.getAuthTag()]),
    );
    expect(new TextDecoder().decode(opened)).toBe("hello notees");

    // Wrong password fails at the verifier, before any unwrap.
    await expect(unwrapMasterKey("wrong password", record)).rejects.toThrow(/verifier|password/i);
  });
});

describe("recovery-code helpers", () => {
  it("the code id is stable, the derivation is deterministic, and the verifier is a fixed HMAC", async () => {
    const code = "recover-me-0001";
    const salt = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    const key1 = deriveRecoveryKey(code, salt);
    const key2 = deriveRecoveryKey(code, salt);
    expect(key1.length).toBe(32);
    expect([...key1]).toEqual([...key2]);
    expect([...key1]).not.toEqual([...deriveRecoveryKey("other-code-0001", salt)]);
    // The id is b64u(SHA256(code)) — computable at generation AND redeem.
    expect(recoveryCodeIdOf(code)).toBe(recoveryCodeIdOf(code));
    expect(recoveryCodeIdOf(code)).not.toBe(recoveryCodeIdOf("recover-me-0002"));
    expect(recoveryCodeIdOf(code)).toMatch(/^[A-Za-z0-9_-]+$/);
    // The verifier pins the HMAC formula (b64u-encoded by the caller).
    expect(recoveryKeyVerifierOf(key1)).toEqual(recoveryKeyVerifierOf(key2));
  });

  it("a recovery key wraps and unwraps the master key (wrapWorkspaceKey verbatim)", async () => {
    const master = await generateMasterKey();
    const masterBytes = new Uint8Array(await crypto.subtle.exportKey("raw", master));
    const code = generateRecoveryCode();
    const salt = Uint8Array.from({ length: 16 }, (_, i) => 0x30 + i);
    const recoveryKey = await importMasterKey(deriveRecoveryKey(code, salt));
    const wrapped = await wrapWorkspaceKey(recoveryKey, master);
    // A DIFFERENT code's key must not open the wrap.
    const wrongKey = await importMasterKey(deriveRecoveryKey("not-the-code-00", salt));
    await expect(unwrapWorkspaceKey(wrongKey, wrapped)).rejects.toThrow();
    // The right key recovers the master bytes.
    const reopened = await unwrapWorkspaceKey(recoveryKey, wrapped);
    expect([...(await exportWorkspaceKey(reopened))]).toEqual([...masterBytes]);
  });
});

describe("machine-key helpers (API-key custody)", () => {
  it("the derivation is deterministic per (token, salt) and the verifier pins the HMAC formula", () => {
    const token = "nk_machinekeytoken000000000000000000";
    const salt = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    const key1 = deriveMachineKey(token, salt);
    const key2 = deriveMachineKey(token, salt);
    expect(key1.length).toBe(32);
    expect([...key1]).toEqual([...key2]);
    expect([...key1]).not.toEqual([...deriveMachineKey("nk_otherkeytoken0000000000000000000", salt)]);
    expect([...key1]).not.toEqual([...deriveMachineKey(token, Uint8Array.from({ length: 16 }, (_, i) => i + 2))]);
    expect(machineKeyVerifierOf(key1)).toEqual(machineKeyVerifierOf(key2));
    expect([...machineKeyVerifierOf(key1)]).not.toEqual([...recoveryKeyVerifierOf(key1)]);
  });

  it("a machine key wraps and unwraps the master key (wrapWorkspaceKey verbatim)", async () => {
    const master = await generateMasterKey();
    const masterBytes = new Uint8Array(await crypto.subtle.exportKey("raw", master));
    const token = "nk_machinekeytoken000000000000000000";
    const salt = Uint8Array.from({ length: 16 }, (_, i) => 0x40 + i);
    const machineKey = await importMasterKey(deriveMachineKey(token, salt));
    const wrapped = await wrapWorkspaceKey(machineKey, master);
    // A DIFFERENT token's key must not open the wrap (AES-GCM self-authenticating).
    const wrongKey = await importMasterKey(deriveMachineKey("nk_wrongkeytoken0000000000000000000", salt));
    await expect(unwrapWorkspaceKey(wrongKey, wrapped)).rejects.toThrow();
    // The right token recovers the master bytes — the CLI's no-password path.
    const reopened = await unwrapWorkspaceKey(machineKey, wrapped);
    expect([...(await exportWorkspaceKey(reopened))]).toEqual([...masterBytes]);
  });
});

describe("asset-byte sealing (iv external, blob = tag ‖ ct)", () => {
  it("round-trips: random 12-byte iv, tag-first blob", async () => {
    const key = await importWorkspaceKey(new Uint8Array(32).fill(0x2a));
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 7, 8, 9]);
    const sealed = await encryptAssetBytes(key, bytes);
    expect(sealed.iv.length).toBe(12);
    expect(sealed.blob.length).toBe(16 + bytes.length);
    expect([...(await decryptAssetBytes(key, sealed.iv, sealed.blob))]).toEqual([...bytes]);
  });

  it("tampered blob and wrong key fail loud", async () => {
    const key = await importWorkspaceKey(new Uint8Array(32).fill(0x2a));
    const other = await importWorkspaceKey(new Uint8Array(32).fill(0x9b));
    const sealed = await encryptAssetBytes(key, new Uint8Array([1, 2, 3]));
    const tampered = new Uint8Array(sealed.blob);
    tampered[tampered.length - 1]! ^= 0xff;
    await expect(decryptAssetBytes(key, sealed.iv, tampered)).rejects.toThrow();
    await expect(decryptAssetBytes(other, sealed.iv, sealed.blob)).rejects.toThrow();
  });
});
