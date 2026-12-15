/**
 * Ephemeral realtime presence & caret frames (WIRE.md "WebSocket framing").
 *
 * Presence is device/ephemeral coordination ONLY: frames are fanned out to
 * other sockets in the workspace room and are NEVER written to `relay.db`,
 * the operation log, snapshots, or live-share SSE streams. Identity fields
 * (`actorId`, `userId`, `displayName`) are stamped by the server from the
 * authenticated socket principal — never trusted from the client frame.
 */

import { z } from "zod";

export const presenceClientFrameSchema = z
  .object({
    type: z.literal("presence"),
    /** Block/page the local caret is in; null clears the caret (blur / dialog open). */
    nodeId: z.string().uuid().nullable(),
    /** UTF-16 selection start offset within the block's prose (null when not editing). */
    anchor: z.number().int().nonnegative().max(10_000_000).nullable(),
    /** UTF-16 selection end offset within the block's prose. */
    head: z.number().int().nonnegative().max(10_000_000).nullable(),
    typing: z.boolean().optional(),
    /** Client device id (distinguishes two tabs/devices of the same account). */
    deviceId: z.string().min(1).max(64).optional(),
  })
  .strict();

export const remotePresenceSchema = z
  .object({
    type: z.literal("presence"),
    workspaceId: z.string().uuid(),
    actorId: z.string().min(1).max(64),
    userId: z.string().uuid().nullable(),
    displayName: z.string().max(200).nullable(),
    deviceId: z.string().min(1).max(64),
    nodeId: z.string().uuid().nullable(),
    anchor: z.number().int().nonnegative().max(10_000_000).nullable(),
    head: z.number().int().nonnegative().max(10_000_000).nullable(),
    typing: z.boolean().optional(),
    /** True when the peer's socket closed — receivers drop its carets immediately. */
    left: z.boolean().optional(),
    at: z.number().int().nonnegative(),
  })
  .strict();

export type PresenceClientFrame = z.infer<typeof presenceClientFrameSchema>;
export type RemotePresence = z.infer<typeof remotePresenceSchema>;
