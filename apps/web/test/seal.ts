import { encryptEnvelope, importWorkspaceKey, type Envelope, type WireEnvelope } from "@notees/protocol";

export const TEST_WORKSPACE_KEY_BYTES = new Uint8Array(32).fill(0x42);

let cachedKey: Promise<CryptoKey> | null = null;

export async function sealTestEnvelopes(envelopes: Envelope[]): Promise<WireEnvelope[]> {
  const key = await (cachedKey ??= importWorkspaceKey(TEST_WORKSPACE_KEY_BYTES));
  return Promise.all(envelopes.map((envelope) => encryptEnvelope(key, envelope)));
}
