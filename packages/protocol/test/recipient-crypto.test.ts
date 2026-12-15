import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  accountAgreementPublicKeyFingerprint,
  b64uDecode,
  b64uEncode,
  exportAccountAgreementPrivateKey,
  exportAccountAgreementPublicKey,
  exportWorkspaceKey,
  generateAccountAgreementKeyPair,
  generateMasterKey,
  generateWorkspaceKey,
  importAccountAgreementPrivateKey,
  importAccountAgreementPublicKey,
  importMasterKey,
  importWorkspaceKey,
  openWorkspaceKeyForRecipient,
  RECIPIENT_WRAP_SUITE,
  recipientWrapHkdfContext,
  unwrapAccountAgreementPrivateKey,
  wrapAccountAgreementPrivateKey,
  wrapWorkspaceKeyForRecipient,
  type AccountAgreementPrivateJwk,
  type AccountAgreementPublicJwk,
  type RecipientKeyContext,
  type RecipientWorkspaceKeyWrap,
} from "../src/index.js";

interface Vector {
  account: {
    privateJwk: AccountAgreementPrivateJwk;
    publicJwk: AccountAgreementPublicJwk;
    fingerprint: string;
    masterKeyB64u: string;
    wrappedPrivateKey: string;
  };
  recipientWrap: RecipientWorkspaceKeyWrap & {
    ephemeralPrivateJwk: AccountAgreementPrivateJwk;
    sealedKeyIvB64u: string;
    hkdfContext: string;
    workspaceKeyB64u: string;
  };
}

const vector = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "test-vectors", "recipient-crypto.json"),
    "utf8",
  ),
) as Vector;

const context: RecipientKeyContext = {
  workspaceId: vector.recipientWrap.workspaceId,
  recipientId: vector.recipientWrap.recipientId,
  keyEpoch: vector.recipientWrap.keyEpoch,
};

function withoutVectorExtras(wrap: Vector["recipientWrap"]): RecipientWorkspaceKeyWrap {
  const {
    ephemeralPrivateJwk: _ephemeralPrivateJwk,
    sealedKeyIvB64u: _sealedKeyIvB64u,
    hkdfContext: _hkdfContext,
    workspaceKeyB64u: _workspaceKeyB64u,
    ...record
  } = wrap;
  return record;
}

describe("recipient-crypto known-answer vector", () => {
  it("pins the public fingerprint and HKDF context for companion implementations", () => {
    expect(accountAgreementPublicKeyFingerprint(vector.account.publicJwk)).toBe(vector.account.fingerprint);
    expect(recipientWrapHkdfContext(context)).toBe(vector.recipientWrap.hkdfContext);
  });

  it("opens the independently generated private-key and workspace-key wraps", async () => {
    const master = await importMasterKey(b64uDecode(vector.account.masterKeyB64u));
    const privateKey = await unwrapAccountAgreementPrivateKey(master, vector.account.wrappedPrivateKey);
    const opened = await openWorkspaceKeyForRecipient(
      privateKey,
      withoutVectorExtras(vector.recipientWrap),
      context,
    );
    expect(await exportWorkspaceKey(opened)).toEqual(b64uDecode(vector.recipientWrap.workspaceKeyB64u));
  });
});

describe("account agreement identity", () => {
  it("exports and imports both JWK halves and wraps the private half under the account master", async () => {
    const pair = await generateAccountAgreementKeyPair();
    const publicJwk = await exportAccountAgreementPublicKey(pair.publicKey);
    const privateJwk = await exportAccountAgreementPrivateKey(pair.privateKey);
    expect(publicJwk).toMatchObject({ kty: "EC", crv: "P-256" });
    expect(privateJwk).toMatchObject(publicJwk);
    expect(privateJwk.d).toBeDefined();
    expect(accountAgreementPublicKeyFingerprint(publicJwk)).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const importedPublic = await importAccountAgreementPublicKey(publicJwk);
    const importedPrivate = await importAccountAgreementPrivateKey(privateJwk, true);
    expect(await exportAccountAgreementPublicKey(importedPublic)).toEqual(publicJwk);
    expect(await exportAccountAgreementPrivateKey(importedPrivate)).toEqual(privateJwk);

    const master = await generateMasterKey();
    const wrapped = await wrapAccountAgreementPrivateKey(master, pair.privateKey);
    const unwrapped = await unwrapAccountAgreementPrivateKey(master, wrapped);
    const workspaceKey = await generateWorkspaceKey();
    const recipientWrap = await wrapWorkspaceKeyForRecipient(importedPublic, workspaceKey, context);
    const opened = await openWorkspaceKeyForRecipient(unwrapped, recipientWrap, context);
    expect(await exportWorkspaceKey(opened)).toEqual(await exportWorkspaceKey(workspaceKey));

    await expect(unwrapAccountAgreementPrivateKey(await generateMasterKey(), wrapped)).rejects.toThrow();
  });
});

describe("per-recipient workspace-key wrapping", () => {
  async function setup() {
    const recipient = await generateAccountAgreementKeyPair();
    const other = await generateAccountAgreementKeyPair();
    const workspaceKey = await importWorkspaceKey(new Uint8Array(32).fill(0x37));
    const wrap = await wrapWorkspaceKeyForRecipient(recipient.publicKey, workspaceKey, context);
    return { recipient, other, workspaceKey, wrap };
  }

  it("uses a fresh ephemeral key and salt per wrap and opens to the same independent workspace key", async () => {
    const { recipient, workspaceKey, wrap } = await setup();
    const second = await wrapWorkspaceKeyForRecipient(recipient.publicKey, workspaceKey, context);
    expect(wrap.suite).toBe(RECIPIENT_WRAP_SUITE);
    expect(wrap.version).toBe(1);
    expect(wrap.ephemeralPublicJwk).not.toEqual(second.ephemeralPublicJwk);
    expect(wrap.salt).not.toBe(second.salt);
    expect(wrap.sealedKey).not.toBe(second.sealedKey);
    const opened = await openWorkspaceKeyForRecipient(recipient.privateKey, wrap, context);
    expect(await exportWorkspaceKey(opened)).toEqual(await exportWorkspaceKey(workspaceKey));
  });

  it("rejects the wrong recipient, workspace, epoch, and private key", async () => {
    const { recipient, other, wrap } = await setup();
    await expect(
      openWorkspaceKeyForRecipient(recipient.privateKey, wrap, { ...context, recipientId: "other-recipient" }),
    ).rejects.toThrow(/context/);
    await expect(
      openWorkspaceKeyForRecipient(recipient.privateKey, wrap, { ...context, workspaceId: "other-workspace" }),
    ).rejects.toThrow(/context/);
    await expect(
      openWorkspaceKeyForRecipient(recipient.privateKey, wrap, { ...context, keyEpoch: context.keyEpoch + 1 }),
    ).rejects.toThrow(/context/);
    await expect(openWorkspaceKeyForRecipient(other.privateKey, wrap, context)).rejects.toThrow();
  });

  it("rejects suite/version drift, unknown fields, invalid epochs, and ciphertext tampering", async () => {
    const { recipient, wrap } = await setup();
    await expect(
      openWorkspaceKeyForRecipient(recipient.privateKey, { ...wrap, suite: "other-suite" } as never, context),
    ).rejects.toThrow(/suite/);
    await expect(
      openWorkspaceKeyForRecipient(recipient.privateKey, { ...wrap, version: 2 } as never, context),
    ).rejects.toThrow(/version/);
    await expect(
      openWorkspaceKeyForRecipient(recipient.privateKey, { ...wrap, extra: true } as never, context),
    ).rejects.toThrow(/unknown fields/);
    await expect(
      wrapWorkspaceKeyForRecipient(recipient.publicKey, await generateWorkspaceKey(), { ...context, keyEpoch: -1 }),
    ).rejects.toThrow(/nonnegative/);
    await expect(
      wrapWorkspaceKeyForRecipient(recipient.publicKey, await generateWorkspaceKey(), { ...context, keyEpoch: 1.5 }),
    ).rejects.toThrow(/nonnegative/);

    const sealed = b64uDecode(wrap.sealedKey);
    sealed[sealed.length - 1] = (sealed[sealed.length - 1] ?? 0) ^ 1;
    await expect(
      openWorkspaceKeyForRecipient(
        recipient.privateKey,
        { ...wrap, sealedKey: b64uEncode(sealed) },
        context,
      ),
    ).rejects.toThrow();

    await expect(
      openWorkspaceKeyForRecipient(recipient.privateKey, { ...wrap, sealedKey: `${wrap.sealedKey}=` }, context),
    ).rejects.toThrow(/canonical base64url/);
    const master = await importMasterKey(b64uDecode(vector.account.masterKeyB64u));
    expect(() => unwrapAccountAgreementPrivateKey(master, `${vector.account.wrappedPrivateKey}=`)).toThrow(/canonical base64url/);
  });
});
