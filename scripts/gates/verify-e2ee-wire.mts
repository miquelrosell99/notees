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
 *   2. GET /auth/me/keys (optional account X25519 key-distribution keypair,
 *      private seed wrapped under the master) → GET /workspaces → per
 *      workspace: GET /workspaces/:id/keys returns every epoch wrap held by
 *      this member (master-wrapped 60-byte wraps and/or X25519-sealed 92-byte
 *      wraps); workspaces without a keyring fall back to GET /workspaces/:id/key.
 *      A 404 on both means the workspace is UNSEALED — the script says so
 *      loudly instead of skipping it.
 *   3. POST /relay/v2/catch-up pages the relay log: EVERY envelope must be a
 *      v4 wire stub whose payload is the reserved {"$e": {iv, ct}} slot.
 *      Each one is decrypted with the workspace key for its clear `keyEpoch`
 *      (AAD binds ciphertext to its envelope id + workspace id + keyEpoch +
 *      keyId?) and the opened inner record is validated against the strict
 *      op-payload registry — a green run proves not just "the bytes are
 *      encrypted" but "they decrypt to well-formed operations under a
 *      password-only key".
 *
 * A plaintext payload anywhere in a member workspace's log = VERIFY-E2EE-FAIL.
 * Zero envelopes + a key present = an empty keyed workspace, which passes honestly.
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
  b64uDecode,
  decryptEnvelope,
  importWorkspaceKey,
  isEncryptedPayload,
  openSealedKey,
  payloadSchemaFor,
  SEALED_KEY_RAW_BYTES,
  unwrapMasterKey,
  unwrapWorkspaceKey,
  wireEnvelopeSchema,
  type KdfRecord,
  type WireEnvelope,
} from "../../packages/protocol/src/index.ts";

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
  envelopes: WireEnvelope[];
  nextAfterSeq: number | null;
  hasMore: boolean;
}

interface AccountKeypairResponse {
  publicKey: string;
  wrappedPrivateKey: string;
}

interface WorkspaceKeyringResponse {
  activeEpoch: number;
  keys: Array<{ epoch: number; wrappedKey: string }>;
}

type WorkspaceKeyring = Map<number, CryptoKey>;

async function openMemberWrap(
  master: CryptoKey,
  privateSeed: Uint8Array | null,
  wrappedKey: string,
): Promise<CryptoKey> {
  if (b64uDecode(wrappedKey).length === SEALED_KEY_RAW_BYTES) {
    if (privateSeed === null) {
      throw new Error("workspace key wrap is X25519-sealed but the account has no keypair");
    }
    return importWorkspaceKey(await openSealedKey(privateSeed, wrappedKey));
  }
  return unwrapWorkspaceKey(master, wrappedKey);
}

async function fetchWorkspaceKeyring(
  server: string,
  token: string,
  master: CryptoKey,
  privateSeed: Uint8Array | null,
  workspaceId: string,
): Promise<WorkspaceKeyring | null> {
  const keyring: WorkspaceKeyring = new Map();
  try {
    const keyringRow = await api<WorkspaceKeyringResponse>(
      server,
      `/api/workspaces/${encodeURIComponent(workspaceId)}/keys`,
      token,
    );
    for (const row of keyringRow.keys) {
      keyring.set(row.epoch, await openMemberWrap(master, privateSeed, row.wrappedKey));
    }
  } catch (error) {
    if ((error as Error & { status?: number }).status !== 404) throw error;
  }
  if (keyring.size > 0) return keyring;
  try {
    const keyRow = await api<{ wrappedKey: string }>(
      server,
      `/api/workspaces/${encodeURIComponent(workspaceId)}/key`,
      token,
    );
    keyring.set(0, await openMemberWrap(master, privateSeed, keyRow.wrappedKey));
    return keyring;
  } catch (error) {
    if ((error as Error & { status?: number }).status === 404) return null;
    throw error;
  }
}

// --- verification -------------------------------------------------------------------

interface WorkspaceReport {
  id: string;
  name: string;
  keyed: boolean;
  epochs: number[];
  envelopes: number;
  decrypted: number;
  plaintext: number;
  failures: string[];
  truncated: boolean;
}

async function verifyWorkspace(
  server: string,
  token: string,
  keyring: WorkspaceKeyring | null,
  entry: WorkspaceEntry,
  maxEnvelopes: number | null,
): Promise<WorkspaceReport> {
  const report: WorkspaceReport = {
    id: entry.id,
    name: entry.name ?? "Unnamed",
    keyed: keyring !== null,
    epochs: keyring !== null ? [...keyring.keys()].sort((a, b) => a - b) : [],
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
      if (!isEncryptedPayload((raw as { payload?: unknown }).payload)) {
        report.plaintext += 1;
        continue;
      }
      // Independently validate the v4 stub shape (the AAD binds the payload
      // to these very fields — a server that rewrote them breaks the decrypt).
      const parsed = wireEnvelopeSchema.safeParse(raw);
      if (!parsed.success) {
        report.failures.push(`${(raw as { id?: unknown }).id ?? "unknown"}: invalid v4 wire stub (${parsed.error.message})`);
        continue;
      }
      const envelope = parsed.data;
      if (keyring === null) continue; // counted above; the unkeyed arm fails the run
      const epochKey = keyring.get(envelope.keyEpoch);
      if (epochKey === undefined) {
        report.failures.push(`${envelope.id}: no key held for keyEpoch ${envelope.keyEpoch}`);
        continue;
      }
      try {
        const opened = await decryptEnvelope(epochKey, envelope);
        const schema = payloadSchemaFor(opened.opType);
        if (schema === undefined) {
          report.failures.push(`${envelope.id}: unknown opType "${opened.opType}"`);
          continue;
        }
        // The registry entry IS the canonical validation — not every entry is
        // a ZodObject, so no .strict() here.
        schema.parse(opened.payload);
        report.decrypted += 1;
      } catch (error) {
        report.failures.push(
          `${envelope.id}: decrypt/validate failed (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    if (report.truncated || !page.hasMore || page.nextAfterSeq === null) break;
    afterSeq = page.nextAfterSeq;
  }
  return report;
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

  let privateSeed: Uint8Array | null = null;
  try {
    const keypair = await api<AccountKeypairResponse>(options.server, "/api/auth/me/keys", login.token);
    privateSeed = await openMemberWrap(master, null, keypair.wrappedPrivateKey).then((k) =>
      crypto.subtle.exportKey("raw", k).then((buf) => new Uint8Array(buf)),
    );
    console.log("account: X25519 key-distribution keypair unwrapped");
  } catch (error) {
    if ((error as Error & { status?: number }).status !== 404) throw error;
  }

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
    const keyring = await fetchWorkspaceKeyring(
      options.server,
      login.token,
      master,
      privateSeed,
      entry.id,
    );
    if (keyring === null) {
      console.log(`workspace ${entry.id} (${entry.name ?? "Unnamed"}): NO WRAPPED KEY — unsealed`);
    }
    const report = await verifyWorkspace(
      options.server,
      login.token,
      keyring,
      entry,
      options.maxEnvelopes,
    );
    reports.push(report);
    const tag = report.keyed ? `keyed (epochs ${report.epochs.join(", ")})` : "UNSEALED";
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
