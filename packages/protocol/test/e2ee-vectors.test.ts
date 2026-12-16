/**
 * Known-answer vectors for the E2EE seal (packages/protocol/test-vectors/e2ee.json).
 *
 * The vectors are the interop contract: an independent implementation that
 * encrypts `plaintextJson` with AES-256-GCM (key = `keyB64u`, iv = `ivB64u`,
 * AAD = `aad`, plaintext = the UTF-8 bytes of the JSON with no extra
 * whitespace) MUST reproduce `slot` — whose `ct` is `tag(16) ‖ ct`. This
 * suite pins the other direction: the committed ciphertext decrypts to the
 * committed plaintext under the committed key, rejects tampering, and binds
 * to the AAD. `masterKeyFp` is fully deterministic — an exact-match vector.
 *
 * If the seal's wire shapes ever change legitimately, regenerate the vectors
 * and bump the description's date — a vector diff IS a wire diff.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  b64uDecode,
  decryptEnvelope,
  decryptLegacyEnvelope,
  decryptPayload,
  envelopeAad,
  exportWorkspaceKey,
  importMasterKey,
  importWorkspaceKey,
  masterKeyFp,
  subtreeKeyIdOf,
  unwrapWorkspaceKey,
  wireEnvelopeSchema,
  writeCapabilityHashOf,
  type LegacyEnvelopeInput,
} from "../src/index.js";

interface SealVector {
  name: string;
  keyB64u: string;
  ivB64u: string;
  aad: string;
  plaintextJson: string;
  slot: { iv: string; ct: string };
}

interface WrapVector {
  name: string;
  masterKeyB64u: string;
  workspaceKeyB64u: string;
  wrappedKey: string;
}

interface FpVector {
  name: string;
  masterBytesB64u: string;
  fp: string;
}

interface EnvelopeV4Vector {
  name: string;
  keyB64u: string;
  aad: string;
  paddingBucket?: number;
  stub: { id: string; workspaceId: string; keyEpoch: number; keyId?: string };
  innerJson: string;
  paddedInnerJson?: string;
  slot: { iv: string; ct: string };
}

interface SubtreeKeyVector {
  name: string;
  subtreeKeyB64u: string;
  keyId: string;
  tokenB64u: string;
  tokenHash: string;
}

const vectors = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "test-vectors", "e2ee.json"),
    "utf8",
  ),
) as {
  payloadSeal: SealVector[];
  workspaceWrap: WrapVector[];
  masterKeyFp: FpVector[];
  envelopeV4: EnvelopeV4Vector[];
  subtreeKeys: SubtreeKeyVector[];
  legacyEnvelopeV3: Array<{
    name: string;
    keyB64u: string;
    legacy: Omit<LegacyEnvelopeInput, "payload">;
    aad: string;
    plaintextJson: string;
    slot: { iv: string; ct: string };
  }>;
};

describe("E2EE known-answer vectors", () => {
  it.each(vectors.payloadSeal.map((v) => [v.name, v] as const))(
    "payload seal: %s decrypts to the committed plaintext under the committed key + AAD",
    async (_name, vector) => {
      const key = await importWorkspaceKey(b64uDecode(vector.keyB64u));
      const opened = await decryptPayload(key, vector.aad, { $e: vector.slot });
      expect(opened).toEqual(JSON.parse(vector.plaintextJson));
    },
  );

  it.each(vectors.payloadSeal.map((v) => [v.name, v] as const))(
    "payload seal: %s rejects a tampered ciphertext (GCM authentication)",
    async (_name, vector) => {
      const key = await importWorkspaceKey(b64uDecode(vector.keyB64u));
      const tampered = { ...vector.slot };
      const ct = b64uDecode(tampered.ct);
      ct[ct.length - 1] = (ct[ct.length - 1] ?? 0) ^ 0x01;
      tampered.ct = Buffer.from(ct).toString("base64url");
      await expect(decryptPayload(key, vector.aad, { $e: tampered })).rejects.toThrow();
    },
  );

  it.each(vectors.payloadSeal.map((v) => [v.name, v] as const))(
    "payload seal: %s rejects the wrong AAD (the envelope binding)",
    async (_name, vector) => {
      const key = await importWorkspaceKey(b64uDecode(vector.keyB64u));
      await expect(
        decryptPayload(key, `${vector.aad}.forged`, { $e: vector.slot }),
      ).rejects.toThrow();
    },
  );

  it.each(vectors.workspaceWrap.map((v) => [v.name, v] as const))(
    "workspace wrap: %s unwraps to the committed workspace key",
    async (_name, vector) => {
      const master = await importMasterKey(b64uDecode(vector.masterKeyB64u));
      const unwrapped = await unwrapWorkspaceKey(master, vector.wrappedKey);
      expect(await exportWorkspaceKey(unwrapped)).toEqual(b64uDecode(vector.workspaceKeyB64u));
    },
  );

  it.each(vectors.masterKeyFp.map((v) => [v.name, v] as const))(
    "master fingerprint: %s is exact (deterministic HMAC)",
    (_name, vector) => {
      expect(masterKeyFp(b64uDecode(vector.masterBytesB64u))).toBe(vector.fp);
    },
  );

  it.each(vectors.envelopeV4.map((v) => [v.name, v] as const))(
    "envelope v4: %s opens under the committed key, epoch + keyId AAD",
    async (_name, vector) => {
      const key = await importWorkspaceKey(b64uDecode(vector.keyB64u));
      const wire = wireEnvelopeSchema.parse({
        ...vector.stub,
        protocolVersion: 4,
        payload: { $e: vector.slot },
      });
      expect(envelopeAad(wire)).toBe(vector.aad);
      const opened = await decryptEnvelope(key, wire);
      expect(JSON.stringify({
        actorId: opened.actorId,
        deviceId: opened.deviceId,
        ...(opened.client !== undefined ? { client: opened.client } : {}),
        hlc: opened.hlc,
        timestamp: opened.timestamp,
        opType: opened.opType,
        affectedNodeIds: opened.affectedNodeIds,
        payload: opened.payload,
      })).toBe(vector.innerJson);
      if (vector.paddedInnerJson !== undefined) {
        expect(new TextEncoder().encode(vector.paddedInnerJson).byteLength % (vector.paddingBucket ?? 1)).toBe(0);
      }
      await expect(
        decryptEnvelope(key, { ...wire, keyEpoch: wire.keyEpoch + 1 }),
      ).rejects.toThrow();
    },
  );

  it.each(vectors.subtreeKeys.map((v) => [v.name, v] as const))(
    "subtree capability: %s is exact",
    (_name, vector) => {
      expect(subtreeKeyIdOf(b64uDecode(vector.subtreeKeyB64u))).toBe(vector.keyId);
      expect(writeCapabilityHashOf(b64uDecode(vector.tokenB64u))).toBe(vector.tokenHash);
    },
  );

  it.each(vectors.legacyEnvelopeV3.map((v) => [v.name, v] as const))(
    "legacy pre-v4 envelope: %s opens under the legacy ${id}.${workspaceId} AAD",
    async (_name, vector) => {
      const key = await importWorkspaceKey(b64uDecode(vector.keyB64u));
      const opened = await decryptLegacyEnvelope(key, { ...vector.legacy, payload: { $e: vector.slot } });
      expect(opened.protocolVersion).toBe(4);
      expect(opened.id).toBe(vector.legacy.id);
      expect(opened.opType).toBe(vector.legacy.opType);
      expect(JSON.stringify(opened.payload)).toBe(vector.plaintextJson);
      await expect(
        decryptLegacyEnvelope(key, {
          ...vector.legacy,
          id: "0192a000-0000-7000-8000-0000000000e2",
          payload: { $e: vector.slot },
        }),
      ).rejects.toThrow();
      await expect(
        decryptLegacyEnvelope(key, {
          ...vector.legacy,
          workspaceId: "0192a000-0000-7000-8000-000000000099",
          payload: { $e: vector.slot },
        }),
      ).rejects.toThrow();
    },
  );
});
