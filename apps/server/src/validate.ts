/**
 * Relay-ingest validation (WIRE.md): every envelope on the E2EE wire MUST
 * carry the sealed `{"$e": {iv, ct}}` payload slot — plaintext payloads are
 * rejected outright. Payload contents are opaque to the zero-knowledge
 * relay; semantic validation runs on keyed clients before sealing and after
 * opening.
 */

import { wireEnvelopeSchema, type WireEnvelope } from "@notees/protocol";

export const MAX_BATCH_ENVELOPES = 1000;
export const MAX_PAYLOAD_BYTES = 1_000_000;

export class RelayValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Validate one v4 wire envelope for relay ingest (sealed `$e` payload required). */
export function validateRelayEnvelope(input: unknown): WireEnvelope {
  const parsed = wireEnvelopeSchema.safeParse(input);
  if (!parsed.success) {
    throw new RelayValidationError(
      `invalid envelope (E2EE wire requires a sealed $e payload): ${parsed.error.issues[0]?.message ?? parsed.error.message}`,
    );
  }
  const env = parsed.data;
  if (JSON.stringify(env.payload).length > MAX_PAYLOAD_BYTES) {
    throw new RelayValidationError(`payload exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  }
  return env;
}

export function validateRelayBatch(input: unknown): WireEnvelope[] {
  if (typeof input !== "object" || input === null || !Array.isArray((input as { envelopes?: unknown }).envelopes)) {
    throw new RelayValidationError('request body must be {"envelopes": [...]}');
  }
  const raw = (input as { envelopes: unknown[] }).envelopes;
  if (raw.length === 0) {
    throw new RelayValidationError("envelopes must not be empty");
  }
  if (raw.length > MAX_BATCH_ENVELOPES) {
    throw new RelayValidationError(`batch exceeds ${MAX_BATCH_ENVELOPES} envelopes`);
  }
  return raw.map((item) => validateRelayEnvelope(item));
}
