/**
 * Per-user UI prefs — ONE OPAQUE BLOB, always wrapped.
 *
 * favorites/recents/cardsAlgorithm/adsApiToken are per-user UI state (never
 * op-log state), previously four server-interpreted columns.
 * collapses them into a single opaque string the client owns: the WRAPPED
 * form `b64u(iv ‖ tag ‖ ct)` of the `{v:1, favorites, recents,
 * cardsAlgorithm, adsApiToken}` JSON, sealed with the account master key
 * (`encryptBytes` in @notees/protocol) — opaque to the server. The web
 * client unwraps after unlock; a caller that needs the ADS credential for
 * the /resolve ADS arm passes it explicitly via the `x-ads-api-token`
 * header — the server's old read of an UNWRAPPED blob died with the
 * E2EE-only removal (prefs are always wrapped; the server never sees the
 * plaintext shape).
 *
 * The server stores/returns the blob verbatim (a 64 KiB cap bounds abuse;
 * the client enforces the list caps). Legacy four-column rows migrate to the
 * unwrapped blob at open (auth.ts constructor); the client re-wraps on its
 * next save.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { requireUser } from "./routes-auth.js";

const MAX_PREFS_BLOB_BYTES = 64 * 1024;

const putPrefsBodySchema = z
  .object({ blob: z.string().max(MAX_PREFS_BLOB_BYTES, `prefs blob exceeds the ${MAX_PREFS_BLOB_BYTES}-byte cap`) })
  .strict();

/**
 * The ADS credential for a request: the explicit `x-ads-api-token` header
 * ONLY. Prefs are always wrapped (E2EE is the only mode) — the server's old
 * read of an unwrapped blob is retired with the keyless shape.
 */
export function adsTokenFor(ctx: ServerContext, request: FastifyRequest): string | undefined {
  void ctx;
  const header = request.headers["x-ads-api-token"];
  return typeof header === "string" && header !== "" ? header : undefined;
}

export function registerPrefsRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/me/prefs", async (request) => {
    const principal = requireUser(ctx, request);
    return ctx.auth.getUserPrefs(principal.userId);
  });

  app.put("/me/prefs", async (request) => {
    const principal = requireUser(ctx, request);
    const parsed = putPrefsBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new AppError(
        422,
        "validation_failed",
        parsed.error.issues[0]?.message ?? "invalid prefs request",
      );
    }
    return ctx.auth.updateUserPrefs(principal.userId, parsed.data.blob);
  });
}
