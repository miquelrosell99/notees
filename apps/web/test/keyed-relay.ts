import { encryptEnvelope, importWorkspaceKey, type Envelope, type WireEnvelope } from "@notees/protocol";
import { MemoryRelay } from "@notees/sync";

export const TEST_WORKSPACE_KEY = new Uint8Array(32).fill(0x42);

export async function sealSeedEnvelopes(envelopes: readonly Envelope[]): Promise<WireEnvelope[]> {
  const key = await importWorkspaceKey(TEST_WORKSPACE_KEY);
  return Promise.all(envelopes.map((envelope) => encryptEnvelope(key, envelope)));
}

export async function keyedMemoryRelay(envelopes: readonly Envelope[]): Promise<MemoryRelay> {
  const relay = new MemoryRelay();
  relay.ingest(await sealSeedEnvelopes(envelopes));
  return relay;
}
