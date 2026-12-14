/**
 * External metadata resolution (/api/resolve, /api/resolve/pdf) — the
 * outbound lookup proxy for DOI / ISBN / arXiv / PMID / ADS identifiers and
 * PDF DOI extraction.
 *
 * Every workspace-content and schema/binding REST route is RETIRED: E2EE is
 * the only mode and the server holds no derived workspace projection, so
 * property schemas, class bindings, class catalogs, and content reads live
 * exclusively on keyed clients over the relay log.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import type { ServerContext } from "./context.js";
import { AppError } from "./errors.js";
import { adsTokenFor } from "./routes-prefs.js";
import { resolvePdfSource, resolveSourceMetadata } from "./resolve-source.js";

export function workspaceFor(ctx: ServerContext, request: FastifyRequest): string {
  const header = request.headers["x-workspace-id"];
  if (typeof header === "string" && z.string().uuid().safeParse(header).success) {
    return header;
  }
  return ctx.defaultWorkspace;
}

export function registerObjectRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/resolve", async (request) => {
    const query = request.query as Record<string, unknown>;
    const metadataParam = (key: "doi" | "isbn" | "arxiv" | "pmid" | "ads"): string | undefined =>
      typeof query[key] === "string" && (query[key] as string).length > 0
        ? (query[key] as string)
        : undefined;
    const doi = metadataParam("doi");
    const isbn = metadataParam("isbn");
    const arxiv = metadataParam("arxiv");
    const pmid = metadataParam("pmid");
    const ads = metadataParam("ads");
    if (doi === undefined && isbn === undefined && arxiv === undefined && pmid === undefined && ads === undefined) {
      throw new AppError(
        404,
        "not_found",
        "workspace name resolution is client-side (E2EE) — pass doi, isbn, arxiv, pmid, or ads for external metadata",
      );
    }
    const workspaceId = workspaceFor(ctx, request);
    const adsApiToken = ads !== undefined ? adsTokenFor(ctx, request) : undefined;
    return resolveSourceMetadata(ctx, workspaceId, { doi, isbn, arxiv, pmid, ads }, { adsApiToken });
  });

  app.post("/resolve/pdf", async (request) => {
    const workspaceId = workspaceFor(ctx, request);
    const query = request.query as Record<string, unknown>;
    const url =
      typeof query["url"] === "string" && (query["url"] as string).length > 0
        ? (query["url"] as string)
        : undefined;
    let bytes: Buffer | undefined;
    if (url === undefined) {
      if (!request.isMultipart()) {
        throw new AppError(
          422,
          "validation_failed",
          "multipart body must include a file part, or pass ?url=",
        );
      }
      const file = await request.file();
      if (file === undefined) {
        throw new AppError(
          422,
          "validation_failed",
          "multipart body must include a file part, or pass ?url=",
        );
      }
      try {
        bytes = await file.toBuffer();
      } catch {
        throw new AppError(422, "validation_failed", "upload exceeded the multipart size limit");
      }
    }
    return resolvePdfSource(ctx, workspaceId, { bytes, url });
  });
}
