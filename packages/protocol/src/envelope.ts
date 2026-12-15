/**
 * Operation envelope v4 — the wire format of the Notees protocol.
 *
 * Clean-break properties:
 *  - camelCase everywhere, on the wire and in payloads;
 *  - `protocolVersion: 4` is mandatory (only 4 is accepted);
 *  - on the wire (`wireEnvelopeSchema`), ONLY routing metadata travels in the
 *    clear: `{ id, protocolVersion: 4, workspaceId, keyEpoch, keyId?, payload:
 *    { $e: { iv, ct } } }`. `actorId`, `deviceId`, `client`, `hlc`,
 *    `timestamp`, `opType`, `affectedNodeIds`, and the op `payload` all live
 *    inside the AES-256-GCM-sealed inner record (`innerEnvelopeV4Schema`);
 *  - `keyEpoch` selects the workspace keyring epoch and `keyId` (optional)
 *    names a subtree capability key; both are bound into the GCM AAD so a
 *    relay cannot swap them without failing authentication;
 *  - `seq` is deliberately absent: server-assigned ordering never travels
 *    inside the envelope (it rides on catch-up frames / WS ops frames);
 *  - the flat `Envelope` (`envelopeSchema`) is the DECRYPTED in-memory shape
 *    consumed by local store appliers, conflict detection, and UI summaries.
 */

import { z } from "zod";
import { uuidv7 } from "uuidv7";
import { hlcSchema } from "./hlc.js";

export const PROTOCOL_VERSION = 4;

/** Provenance claim: which client produced an operation. */
export const clientClaimSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9-]*(:[a-z0-9-]+)?$/, "client must look like 'web', 'cli', or 'agent:<id>'");

export const encryptedPayloadSchema = z
  .object({
    $e: z.object({
      iv: z.string(),
      ct: z.string(),
    }),
  })
  .strict();

export function isEncryptedPayload(payload: unknown): payload is { $e: { iv: string; ct: string } } {
  return encryptedPayloadSchema.safeParse(payload).success;
}

export const keyEpochSchema = z.number().int().nonnegative().max(1_000_000);

/** The sealed inner record opened by `decryptEnvelope` (never crosses the wire in clear). */
export const innerEnvelopeV4Schema = z
  .object({
    actorId: z.string().uuid(),
    deviceId: z.string().min(1).max(128),
    client: clientClaimSchema.optional(),
    hlc: hlcSchema,
    timestamp: z.string().datetime(),
    opType: z.string().min(1),
    affectedNodeIds: z.array(z.string().uuid()).max(10_000).default([]),
    payload: z.record(z.unknown()),
    /** Optional b64u random padding for size-bucket privacy. */
    pad: z.string().optional(),
  })
  .strict();

export type InnerEnvelopeV4 = z.infer<typeof innerEnvelopeV4Schema>;

/** Decrypted, flat in-memory envelope (local store + sync engine post-decrypt). */
export const envelopeSchema = z
  .object({
    id: z.string().uuid(),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    workspaceId: z.string().uuid(),
    keyEpoch: keyEpochSchema.default(0),
    keyId: z.string().min(1).max(128).optional(),
    actorId: z.string().uuid(),
    deviceId: z.string().min(1).max(128),
    client: clientClaimSchema.optional(),
    hlc: hlcSchema,
    affectedNodeIds: z.array(z.string().uuid()).max(10_000).default([]),
    opType: z.string().min(1),
    timestamp: z.string().datetime(),
    payload: z
      .record(z.unknown())
      .refine((value) => !isEncryptedPayload(value), "the $e slot belongs on wireEnvelopeSchema, never a decrypted Envelope"),
  })
  .strict();

export type Envelope = z.infer<typeof envelopeSchema>;

/**
 * The relay wire boundary: only routing metadata + the sealed `$e` slot.
 * Plaintext or v3 envelopes are rejected outright (fail loud, never relayed).
 */
export const wireEnvelopeSchema = z
  .object({
    id: z.string().uuid(),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    workspaceId: z.string().uuid(),
    keyEpoch: keyEpochSchema.default(0),
    keyId: z.string().min(1).max(128).optional(),
    payload: encryptedPayloadSchema,
  })
  .strict();

export type WireEnvelope = z.infer<typeof wireEnvelopeSchema>;

export interface NewEnvelopeInput {
  workspaceId: string;
  actorId: string;
  deviceId: string;
  client?: string;
  hlc: { physical: number; logical: number };
  affectedNodeIds?: string[];
  opType: string;
  payload: Record<string, unknown>;
  timestamp?: string;
  keyEpoch?: number;
  keyId?: string;
}

export function newEnvelope(input: NewEnvelopeInput): Envelope {
  return envelopeSchema.parse({
    id: uuidv7(),
    protocolVersion: PROTOCOL_VERSION,
    workspaceId: input.workspaceId,
    keyEpoch: input.keyEpoch ?? 0,
    ...(input.keyId !== undefined ? { keyId: input.keyId } : {}),
    actorId: input.actorId,
    deviceId: input.deviceId,
    ...(input.client !== undefined ? { client: input.client } : {}),
    hlc: input.hlc,
    affectedNodeIds: input.affectedNodeIds ?? [],
    opType: input.opType,
    timestamp: input.timestamp ?? new Date().toISOString(),
    payload: input.payload,
  });
}
