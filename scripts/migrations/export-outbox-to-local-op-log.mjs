#!/usr/bin/env node
/**
 * Downgrade / mixed-version rollback bridge: export a separate durable
 * outbox SQLite DB (`sync_outbox` rows, including quarantined local writes)
 * back into a derived projection store's legacy `local_op_log` table with
 * `pushed_at = NULL`, verifying exact envelope-id set equality afterwards so
 * a legacy CLI/web binary reading `local_op_log` never loses intent.
 *
 * Run with ALL client processes on this state dir STOPPED (`notees serve`,
 * shells, other CLI sessions). Non-destructive to the outbox DB (it is never
 * wiped or marked migrated). Re-running is idempotent (`ON CONFLICT(id)
 * DO UPDATE` + `pushed_at = NULL`). For a whole `<state-dir>` layout, repeat
 * per `<ws>.db` pair under `outbox/` and `stores/` (or pass `--state-dir`).
 *
 * Usage:
 *   node scripts/export-outbox-to-local-op-log.mjs --store <ws.db> --outbox <outbox.db>
 *   node scripts/export-outbox-to-local-op-log.mjs --state-dir <dir> [--workspace <uuid>]
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { Store } from "../../packages/store/dist/index.js";
import { betterSqlite3Backend } from "../../packages/store/dist/adapters/better-sqlite3.js";
import {
  SqliteOutboxPersistence,
  exportOutboxToLocalOpLog,
} from "../../packages/sync/dist/index.js";

function usage(message) {
  process.stderr.write(`notees export-outbox-to-local-op-log: ${message}\n`);
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    store: { type: "string" },
    outbox: { type: "string" },
    "state-dir": { type: "string" },
    workspace: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
  strict: true,
});

if (values.help) {
  process.stdout.write(
    "Export separate durable outbox rows back into projection local_op_log for legacy local_op_log rollback.\n" +
      "Stop all client processes on the target state dir before running.\n" +
      "Flags: --store <store.db> --outbox <outbox.db> | --state-dir <dir> [--workspace <uuid>]\n",
  );
  process.exit(0);
}

const pairs = [];
if (values.store || values.outbox) {
  if (!values.store || !values.outbox) usage("--store and --outbox must be passed together");
  pairs.push({ store: values.store, outbox: values.outbox });
} else if (values["state-dir"]) {
  const dir = values["state-dir"];
  const outboxDir = join(dir, "outbox");
  const storeDir = join(dir, "stores");
  if (!existsSync(outboxDir)) usage(`outbox directory not found: ${outboxDir}`);
  if (values.workspace) {
    pairs.push({
      store: join(storeDir, `${values.workspace}.db`),
      outbox: join(outboxDir, `${values.workspace}.db`),
    });
  } else {
    for (const name of readdirSync(outboxDir).filter((n) => n.endsWith(".db")).sort()) {
      const outboxPath = join(outboxDir, name);
      const storePath = join(storeDir, name);
      if (!existsSync(storePath)) {
        usage(`no projection store file for ${outboxPath} at ${storePath} — run with --workspace to confirm`);
      }
      pairs.push({ store: storePath, outbox: outboxPath });
    }
  }
} else {
  usage("pass either (--store and --outbox) or --state-dir (see --help)");
}

const results = [];
for (const pair of pairs) {
  if (!existsSync(pair.store)) usage(`store file not found: ${pair.store}`);
  if (!existsSync(pair.outbox)) usage(`outbox file not found: ${pair.outbox}`);
  const store = Store.openFile(pair.store);
  const persistence = new SqliteOutboxPersistence(betterSqlite3Backend(pair.outbox).open());
  try {
    const { exported } = exportOutboxToLocalOpLog(store, persistence);
    results.push({ store: pair.store, outbox: pair.outbox, exported });
  } finally {
    persistence.close();
    store.close();
  }
}

process.stdout.write(`${JSON.stringify({ ok: true, results })}\n`);
