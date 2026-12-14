import {
  accountAgreementPublicKeyFingerprint,
  generateAccountAgreementKeyPair,
  exportAccountAgreementPublicKey,
  wrapAccountAgreementPrivateKey,
  type AccountAgreementPublicJwk,
  type RecipientWorkspaceKeyWrap,
} from "@notees/protocol";

import { ApiClient } from "./client.js";
import { CliError, EXIT } from "./exit-codes.js";
import { serverState } from "./state.js";

export interface AccountIdentity {
  userId: string;
  publicJwk: AccountAgreementPublicJwk;
  wrappedPrivateJwk: string;
  fingerprint: string;
}

export interface RecipientWorkspaceCustody {
  kind: "recipient";
  workspaceId: string;
  currentEpoch: number;
  wraps: Array<{ keyEpoch: number; wrap: RecipientWorkspaceKeyWrap }>;
  legacyWrappedKey?: string;
  account: AccountIdentity;
}

export interface LegacyWorkspaceCustody {
  kind: "legacy";
  workspaceId: string;
  wrappedKey: string;
}

export type WorkspaceCustody = RecipientWorkspaceCustody | LegacyWorkspaceCustody;

export interface WorkspaceKeyPage {
  currentEpoch: number;
  wraps: Array<{ keyEpoch: number; wrap: RecipientWorkspaceKeyWrap } | RecipientWorkspaceKeyWrap>;
  wrappedKey?: string;
  legacyWrappedKey?: { keyEpoch: 0; wrappedKey: string };
}

function isStatus(error: unknown, status: number): boolean {
  return (
    error instanceof CliError &&
    typeof error.details === "object" &&
    error.details !== null &&
    "status" in error.details &&
    error.details.status === status
  );
}

function unwrapBody<T>(body: T | { keys: T }): T {
  if (typeof body === "object" && body !== null && "keys" in body) {
    return (body as { keys: T }).keys;
  }
  return body as T;
}

export function accountSessionClient(
  client: ApiClient,
  statePath: string,
  stateKey: string,
  fetchImpl: typeof fetch = fetch,
): ApiClient {
  const sessionToken = serverState(statePath, stateKey).credential?.sessionToken;
  return sessionToken === undefined
    ? client
    : new ApiClient({ server: client.server, apiKey: sessionToken, fetchImpl });
}

export async function readAccountIdentity(
  client: ApiClient,
  identityClient: ApiClient = client,
): Promise<AccountIdentity | null> {
  let keysBody: {
    publicJwk: AccountAgreementPublicJwk;
    wrappedPrivateJwk: string;
    fingerprint: string;
  } | null;
  try {
    const body = await identityClient.getJson<
      | { publicJwk: AccountAgreementPublicJwk; wrappedPrivateJwk: string; fingerprint: string }
      | { keys: { publicJwk: AccountAgreementPublicJwk; wrappedPrivateJwk: string; fingerprint: string } }
    >("/api/auth/keys");
    keysBody = unwrapBody(body);
  } catch (error) {
    if (isStatus(error, 404)) return null;
    throw error;
  }
  const me = await client.getJson<{ id?: string; user?: { id?: string } }>("/api/auth/me");
  const userId = me.id ?? me.user?.id;
  if (userId === undefined || userId === "") {
    throw new CliError(EXIT.auth, "the account identity response did not identify the authenticated user");
  }
  const fingerprint = accountAgreementPublicKeyFingerprint(keysBody.publicJwk);
  if (fingerprint !== keysBody.fingerprint) {
    throw new CliError(EXIT.auth, "the account encryption key fingerprint does not match its public key");
  }
  return { userId, ...keysBody, fingerprint };
}

export async function ensureAccountIdentity(
  client: ApiClient,
  masterKey: Parameters<typeof wrapAccountAgreementPrivateKey>[0],
  identityClient: ApiClient = client,
): Promise<{ identity: AccountIdentity; created: boolean }> {
  const existing = await readAccountIdentity(client, identityClient);
  if (existing !== null) return { identity: existing, created: false };
  const me = await client.getJson<{ id?: string; user?: { id?: string } }>("/api/auth/me");
  const userId = me.id ?? me.user?.id;
  if (userId === undefined || userId === "") {
    throw new CliError(EXIT.auth, "cannot create an account encryption identity without an account credential");
  }
  const pair = await generateAccountAgreementKeyPair();
  const publicJwk = await exportAccountAgreementPublicKey(pair.publicKey);
  const fingerprint = accountAgreementPublicKeyFingerprint(publicJwk);
  const wrappedPrivateJwk = await wrapAccountAgreementPrivateKey(masterKey, pair.privateKey);
  await identityClient.postJson("/api/auth/keys", { publicJwk, wrappedPrivateJwk, fingerprint });
  return { identity: { userId, publicJwk, wrappedPrivateJwk, fingerprint }, created: true };
}

export function recipientCustodyFromPage(
  workspaceId: string,
  page: WorkspaceKeyPage,
  account: AccountIdentity,
): WorkspaceCustody {
  if (!Number.isSafeInteger(page.currentEpoch) || page.currentEpoch < 0) {
    throw new CliError(EXIT.domain, "workspace key custody returned an invalid current epoch");
  }
  const legacyWrappedKey = page.wrappedKey ?? page.legacyWrappedKey?.wrappedKey;
  if (legacyWrappedKey !== undefined && page.wraps.length === 0) {
    return { kind: "legacy", workspaceId, wrappedKey: legacyWrappedKey };
  }
  const epochs = new Set<number>();
  const wraps = page.wraps.map((candidate) => {
    const entry = "wrap" in candidate ? candidate : { keyEpoch: candidate.keyEpoch, wrap: candidate };
    if (!Number.isSafeInteger(entry.keyEpoch) || entry.keyEpoch < 0 || epochs.has(entry.keyEpoch)) {
      throw new CliError(EXIT.domain, "workspace key custody returned duplicate or invalid epochs");
    }
    epochs.add(entry.keyEpoch);
    return entry;
  });
  if (!epochs.has(page.currentEpoch)) {
    throw new CliError(EXIT.auth, `workspace key custody has no wrap for current epoch ${page.currentEpoch}`);
  }
  return {
    kind: "recipient",
    workspaceId,
    currentEpoch: page.currentEpoch,
    wraps,
    ...(legacyWrappedKey !== undefined ? { legacyWrappedKey } : {}),
    account,
  };
}

export async function fetchWorkspaceCustody(
  client: ApiClient,
  workspaceId: string,
  identityClient: ApiClient = client,
): Promise<WorkspaceCustody | null> {
  const page = await client.getJson<WorkspaceKeyPage>(`/api/workspaces/${encodeURIComponent(workspaceId)}/keys`);
  const account = await readAccountIdentity(client, identityClient);
  if (account === null) {
    const wrappedKey = page.wrappedKey ?? page.legacyWrappedKey?.wrappedKey;
    if (wrappedKey !== undefined) {
      return { kind: "legacy", workspaceId, wrappedKey };
    }
    throw new CliError(
      EXIT.auth,
      "this account has no encryption identity — run `notees auth key show` before opening a shared workspace",
    );
  }
  return recipientCustodyFromPage(workspaceId, page, account);
}
