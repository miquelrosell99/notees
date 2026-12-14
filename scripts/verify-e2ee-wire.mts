/**
 * Trustless E2EE wire verification — prove the server holds only ciphertext,
 * and that the ciphertext opens under a key derived ONLY from your password.
 *
 * This is the Notees equivalent of Obsidian Sync's published "verify our
 * end-to-end encryption yourself" guide, as a runnable script: it does not
 * trust the web client, does not read the server's database, and does not
 * need operator access. It speaks the public HTTP API with YOUR account
 * credentials and re-implements the whole decrypt path from the published
 * wire shapes (packages/protocol/WIRE.md + SCHEMA.md):
 *
 *   1. POST /auth/login (email + password) → session token + the kdf record.
 *      The master key is derived from the password alone (scrypt, params from
 *      the record) — the verifier inside unwrapMasterKey fail-fasts on a
 *      wrong password before anything else happens.
 *   2. GET /workspaces → per workspace: GET /workspaces/:id/keys (recipient
 *      custody) → unwrap the account identity and every recipient/epoch wrap;
 *      the legacy singleton remains an epoch-0 fallback. A 404 means the
 *      workspace is UNSEALED — the script says so loudly instead of skipping it.
 *   3. POST /relay/v2/catch-up pages the relay log: EVERY envelope payload
 *      must be the reserved {"$e": {iv, ct}} slot. Each one is decrypted with
 *      the workspace key (AAD binds ciphertext to its envelope id + workspace
 *      id) and the plaintext is validated against the strict op-payload
 *      registry — a green run proves not just "the bytes are encrypted" but
 *      "they decrypt to well-formed operations under a password-only key".
 *
 * A plaintext payload anywhere in a member workspace's log = VERIFY-E2EE-FAIL
 * (pre-migration history is the legitimate cause until migrate-e2ee.mts runs;
 * after it, the expectation is zero). Zero envelopes + a key present = an
 * empty keyed workspace, which passes honestly.
 *
 * Usage (from the repo root, against a RUNNING stack):
 *   pnpm --filter @notees/server exec tsx ../../scripts/verify-e2ee-wire.mts \
 *     --server http://localhost:8377 --email you@example.com
 *
 * Options:
 *   --server <url>         the sync server (required)
 *   --email <email>        the account email (required)
 *   --workspace <id>       verify only this workspace (repeatable; default: all)
 *   --max-envelopes <n>    stop each workspace after n envelopes (a fast smoke;
 *                          the report names the truncation)
 *   --password-env <name>  env var carrying the password (default: prompt,
 *                          the echo is muted — same idiom as migrate-e2ee.mts)
 *
 * Exit codes: 0 = VERIFY-E2EE-PASS (fully sealed, everything decrypts), 1 =
 * any plaintext payload, any decrypt/schema failure, an unkeyed workspace, or
 * a usage/API error. Read-only against the server (login + GETs + catch-up).
 */

import { createInterface } from "node:readline";

// Protocol via src (tsx), the same dev-condition the house migration scripts
// use — the bare specifier does not resolve from scripts/.
import {
  decryptEnvelope,
  envelopeSchema,
  isEncryptedPayload,
  payloadSchemaFor,
  openWorkspaceKeyForRecipient,
  unwrapAccountAgreementPrivateKey,
  unwrapMasterKey,
  unwrapWorkspaceKey,
  type Envelope,
  type KdfRecord,
  type RecipientWorkspaceKeyWrap,
} from "../packages/protocol/src/index.ts";

// WebCrypto's CryptoKey is ambient in the DOM lib but not under @types/node
// (the server package compiles without DOM) — derive it, as migrate-e2ee does.
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

// --- args ---------------------------------------------------------------------------

interface Options {
  server: string;
  email: string;
  workspaces: string[];
  maxEnvelopes: number | null;
  passwordEnv: string | null;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    server: "",
    email: "",
    workspaces: [],
    maxEnvelopes: null,
    passwordEnv: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      i += 1;
      return value;
    };
    if (arg === "--server") options.server = next();
    else if (arg === "--email") options.email = next();
    else if (arg === "--workspace") options.workspaces.push(next());
    else if (arg === "--max-envelopes") options.maxEnvelopes = Number.parseInt(next(), 10);
    else if (arg === "--password-env") options.passwordEnv = next();
    else if (arg === "--help" || arg === "-h") {
      console.log("see the header comment of scripts/verify-e2ee-wire.mts");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.server === "") throw new Error("--server <url> is required");
  if (options.email === "") throw new Error("--email <email> is required");
  options.server = options.server.replace(/\/+$/, "");
  return options;
}

/** The muted-echo prompt idiom from migrate-e2ee.mts. */
export function promptPassword(): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const muted = { write: (): boolean => true };
    const rl = createInterface({ input: process.stdin, output: muted as never, terminal: false });
    rl.question("Account password: ", (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolvePromise(answer);
    });
    // A piped/EOF'd stdin (CI, scripts) never fires 'line' — resolve empty so
    // the honest "empty password" error surfaces instead of a silent hang.
    rl.on("close", () => resolvePromise(""));
    rl.on("error", (error) => rejectPromise(error));
  });
}

// --- tiny HTTP surface --------------------------------------------------------------

async function api<T>(
  server: string,
  path: string,
  token: string | null,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${server}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const error = new Error(`${path} → HTTP ${response.status}: ${text.slice(0, 300)}`);
    (error as Error & { status?: number }).status = response.status;
    throw error;
  }
  return (await response.json()) as T;
}

interface WorkspaceEntry {
  id: string;
  name: string | null;
  encrypted: boolean;
}

interface CatchUpResponse {
  envelopes: Envelope[];
  nextAfterSeq: number | null;
  hasMore: boolean;
}

// --- verification -------------------------------------------------------------------

interface WorkspaceReport {
  id: string;
  name: string;
  keyed: boolean;
  envelopes: number;
  decrypted: number;
  plaintext: number;
  failures: string[];
  truncated: boolean;
}

async function verifyWorkspace(
  server: string,
  token: string,
  workspaceKeys: ReadonlyMap<number, CryptoKey>,
  entry: WorkspaceEntry,
  maxEnvelopes: number | null,
): Promise<WorkspaceReport> {
  const report: WorkspaceReport = {
    id: entry.id,
    name: entry.name ?? "Unnamed",
    keyed: workspaceKeys.size > 0,
    envelopes: 0,
    decrypted: 0,
    plaintext: 0,
    failures: [],
    truncated: false,
  };
  let afterSeq = 0;
  for (;;) {
    const limit = 1000;
    const page = await api<CatchUpResponse>(server, "/api/relay/v2/catch-up", token, {
      workspaceId: entry.id,
      afterSeq,
      limit,
    });
    for (const raw of page.envelopes) {
      if (maxEnvelopes !== null && report.envelopes >= maxEnvelopes) {
        report.truncated = true;
        break;
      }
      report.envelopes += 1;
      // Independently validate the envelope shape (the AAD binds the payload
      // to these very fields — a server that rewrote them breaks the decrypt).
      const envelope = envelopeSchema.strict().parse(raw);
      if (!isEncryptedPayload(envelope.payload)) {
        report.plaintext += 1;
        continue;
      }
      const keyEpoch = envelope.keyEpoch ?? 0;
      const workspaceKey = workspaceKeys.get(keyEpoch);
      if (workspaceKey === undefined) {
        report.failures.push(`${envelope.id}: missing workspace key for epoch ${keyEpoch}`);
        continue;
      }
      try {
        const opened = await decryptEnvelope(workspaceKey, envelope);
        const schema = payloadSchemaFor(opened.opType);
        if (schema === undefined) {
          report.failures.push(`${envelope.id}: unknown opType "${opened.opType}"`);
          continue;
        }
        // The registry entry IS the canonical validation (the relay applies it
        // verbatim) — not every entry is a ZodObject, so no .strict() here.
        schema.parse(opened.payload);
        report.decrypted += 1;
      } catch (error) {
        report.failures.push(
          `${envelope.id} (${envelope.opType}): decrypt/validate failed (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    if (report.truncated || !page.hasMore || page.nextAfterSeq === null) break;
    afterSeq = page.nextAfterSeq;
  }
  return report;
}

interface WorkspaceKeysResponse {
  currentEpoch: number;
  wraps: RecipientWorkspaceKeyWrap[];
  legacyWrappedKey?: { keyEpoch: 0; wrappedKey: string };
}

async function resolveWorkspaceKeys(
  server: string,
  token: string,
  master: CryptoKey,
  workspaceId: string,
): Promise<Map<number, CryptoKey>> {
  const keys = new Map<number, CryptoKey>();
  try {
    const row = await api<WorkspaceKeysResponse>(server, `/api/workspaces/${encodeURIComponent(workspaceId)}/keys`, token);
    if (row.legacyWrappedKey !== undefined) {
      keys.set(0, await unwrapWorkspaceKey(master, row.legacyWrappedKey.wrappedKey));
    }
    if (row.wraps.length > 0) {
      const identity = await api<{ wrappedPrivateJwk: string }>(server, "/api/auth/keys", token);
      const privateKey = await unwrapAccountAgreementPrivateKey(master, identity.wrappedPrivateJwk);
      for (const wrap of row.wraps) {
        const keyEpoch = wrap.keyEpoch;
        keys.set(keyEpoch, await openWorkspaceKeyForRecipient(privateKey, wrap, {
          workspaceId,
          recipientId: wrap.recipientId,
          keyEpoch,
        }));
      }
    }
  } catch (error) {
    if ((error as Error & { status?: number }).status !== 404) throw error;
    const legacy = await api<{ wrappedKey: string }>(server, `/api/workspaces/${encodeURIComponent(workspaceId)}/key`, token);
    keys.set(0, await unwrapWorkspaceKey(master, legacy.wrappedKey));
  }
  return keys;
}

async function run(options: Options & { password: string }): Promise<number> {
  const login = await api<{ token: string; kdf: KdfRecord }>(
    options.server,
    "/api/auth/login",
    null,
    { email: options.email, password: options.password },
  );
  // Verifier fail-fast inside: a wrong password dies here, before any claim.
  const master = await unwrapMasterKey(options.password, login.kdf);
  console.log(`account: ${options.email} — master key derived (verifier ok)`);

  const listing = await api<{ workspaces: WorkspaceEntry[] }>(
    options.server,
    "/api/workspaces",
    login.token,
  );
  const selected =
    options.workspaces.length === 0
      ? listing.workspaces
      : listing.workspaces.filter((entry) => options.workspaces.includes(entry.id));
  for (const id of options.workspaces) {
    if (!listing.workspaces.some((entry) => entry.id === id)) {
      throw new Error(`workspace ${id} is not in this account's directory`);
    }
  }
  if (selected.length === 0) throw new Error("no workspaces to verify");

  let failed = false;
  const reports: WorkspaceReport[] = [];
  for (const entry of selected) {
    let workspaceKeys = new Map<number, CryptoKey>();
    try {
      workspaceKeys = await resolveWorkspaceKeys(options.server, login.token, master, entry.id);
    } catch (error) {
      if ((error as Error & { status?: number }).status === 404) {
        console.log(`workspace ${entry.id} (${entry.name ?? "Unnamed"}): NO WRAPPED KEY — unsealed`);
      } else {
        throw error;
      }
    }
    const report = await verifyWorkspace(
      options.server,
      login.token,
      workspaceKeys,
      entry,
      options.maxEnvelopes,
    );
    reports.push(report);
    const tag = report.keyed ? "keyed" : "UNSEALED";
    console.log(
      `workspace ${report.id} (${report.name}): ${tag} — ` +
        `${report.envelopes} envelope(s), ${report.decrypted} decrypted+validated, ` +
        `${report.plaintext} plaintext` +
        (report.truncated ? ", TRUNCATED by --max-envelopes" : ""),
    );
    for (const failure of report.failures.slice(0, 5)) {
      console.log(`  FAILURE: ${failure}`);
    }
    if (report.failures.length > 5) {
      console.log(`  …and ${report.failures.length - 5} more failures`);
    }
    if (!report.keyed || report.plaintext > 0 || report.failures.length > 0) failed = true;
  }

  const total = reports.reduce((sum, report) => sum + report.envelopes, 0);
  const opened = reports.reduce((sum, report) => sum + report.decrypted, 0);
  if (failed) {
    console.log(
      `VERIFY-E2EE-FAIL — ${total} envelope(s) checked, ${opened} opened; ` +
        "plaintext payloads, decrypt/validate failures, or unsealed workspaces remain",
    );
    return 1;
  }
  console.log(
    `VERIFY-E2EE-PASS — ${reports.length} workspace(s), ${total} envelope(s), ` +
      `${opened} decrypted and schema-validated, ZERO plaintext`,
  );
  return 0;
}

// --- entry --------------------------------------------------------------------------

const options = parseArgs(process.argv.slice(2));
const password =
  (options.passwordEnv !== null ? process.env[options.passwordEnv] : undefined) ??
  (await promptPassword());
if (password === "") {
  throw new Error("empty password");
}
run({ ...options, password })
  .then((code) => {
    process.exit(code);
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
