import { createPublicKey, type JsonWebKey } from "node:crypto";

import {
  accountAgreementPublicKeyFingerprint,
  importAccountAgreementPublicKey,
  RECIPIENT_WRAP_SUITE,
  RECIPIENT_WRAP_VERSION,
  type AccountAgreementPublicJwk,
  type RecipientWorkspaceKeyWrap,
} from "@notees/protocol";
import { z } from "zod";

import { AppError } from "./errors.js";

const canonicalBase64Url = (value: string, bytes: number, field: string): string => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new AppError(422, "validation_failed", `${field} must be canonical base64url`);
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.length !== bytes || decoded.toString("base64url") !== value) {
    throw new AppError(422, "validation_failed", `${field} must be canonical base64url for ${bytes} bytes`);
  }
  return value;
};

const publicJwkSchema = z
  .object({
    kty: z.literal("EC"),
    crv: z.literal("P-256"),
    x: z.string(),
    y: z.string(),
  })
  .strict();

export const accountKeysBodySchema = z
  .object({
    publicJwk: publicJwkSchema,
    wrappedPrivateJwk: z.string().min(1).max(4096),
    fingerprint: z.string().min(1).max(128),
  })
  .strict();

export const recipientWrapSchema = z
  .object({
    suite: z.literal(RECIPIENT_WRAP_SUITE),
    version: z.literal(RECIPIENT_WRAP_VERSION),
    workspaceId: z.string().uuid(),
    recipientId: z.string().uuid(),
    keyEpoch: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    ephemeralPublicJwk: publicJwkSchema,
    salt: z.string(),
    sealedKey: z.string().min(1).max(4096),
  })
  .strict();

export interface AccountKeys {
  publicJwk: AccountAgreementPublicJwk;
  wrappedPrivateJwk: string;
  fingerprint: string;
}

export async function validateAccountKeys(input: unknown): Promise<AccountKeys> {
  const parsed = accountKeysBodySchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid account keys");
  }
  const { publicJwk, wrappedPrivateJwk, fingerprint } = parsed.data;
  let expectedFingerprint: string;
  try {
    canonicalBase64Url(publicJwk.x, 32, "P-256 x");
    canonicalBase64Url(publicJwk.y, 32, "P-256 y");
    await importAccountAgreementPublicKey(publicJwk);
    expectedFingerprint = accountAgreementPublicKeyFingerprint(publicJwk);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(422, "validation_failed", "publicJwk is not a valid P-256 public key");
  }
  if (fingerprint !== expectedFingerprint) {
    throw new AppError(422, "validation_failed", "fingerprint does not match publicJwk");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(wrappedPrivateJwk)) {
    throw new AppError(422, "validation_failed", "wrappedPrivateJwk must be base64url sealed key material");
  }
  const wrapped = Buffer.from(wrappedPrivateJwk, "base64url");
  if (wrapped.length < 29 || wrapped.toString("base64url") !== wrappedPrivateJwk) {
    throw new AppError(422, "validation_failed", "wrappedPrivateJwk must be canonical sealed key material");
  }
  return { publicJwk, wrappedPrivateJwk, fingerprint };
}

export function validateRecipientWrap(
  input: unknown,
  expected: { workspaceId: string; recipientId: string; keyEpoch: number },
): RecipientWorkspaceKeyWrap {
  const parsed = recipientWrapSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(422, "validation_failed", parsed.error.issues[0]?.message ?? "invalid recipient wrap");
  }
  const wrap = parsed.data;
  if (
    wrap.workspaceId !== expected.workspaceId ||
    wrap.recipientId !== expected.recipientId ||
    wrap.keyEpoch !== expected.keyEpoch
  ) {
    throw new AppError(
      422,
      "validation_failed",
      "recipient wrap context does not match the workspace, recipient, and epoch",
    );
  }
  try {
    canonicalBase64Url(wrap.ephemeralPublicJwk.x, 32, "ephemeral P-256 x");
    canonicalBase64Url(wrap.ephemeralPublicJwk.y, 32, "ephemeral P-256 y");
    canonicalBase64Url(wrap.salt, 16, "recipient wrap salt");
    canonicalBase64Url(wrap.sealedKey, 60, "recipient wrap sealedKey");
    createPublicKey({ key: wrap.ephemeralPublicJwk as JsonWebKey, format: "jwk" });
    accountAgreementPublicKeyFingerprint(wrap.ephemeralPublicJwk);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(422, "validation_failed", "recipient wrap carries an invalid ephemeral public key");
  }
  return wrap;
}

export function parseStoredWrap(json: string): RecipientWorkspaceKeyWrap {
  return JSON.parse(json) as RecipientWorkspaceKeyWrap;
}

export function parseStoredWraps(json: string): RecipientWorkspaceKeyWrap[] {
  return JSON.parse(json) as RecipientWorkspaceKeyWrap[];
}
