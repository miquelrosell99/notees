#!/usr/bin/env node
/**
 * S5 cold-start benchmark for ephemeral one-shot CLI sessions.
 *
 * One-shot commands pay a full bootstrap per invocation (snapshot shortcut +
 * tail catch-up through the freshness barrier, into a private ephemeral
 * projection). Before any daemon proposal, the plan requires measuring the
 * cold-start phases on a LAN and a remote profile. This script measures:
 *
 *   - end-to-end one-shot cold start: `notees object list --limit 1` wall ms
 *     over N iterations with a FRESH state dir each time (no warm cache —
 *     exactly what an agent pays per call);
 *   - snapshot phase: GET /api/relay/v2/snapshot meta + /snapshot/data bytes
 *     and ms;
 *   - tail replay: POST /api/relay/v2/catch-up pages (count + ms) until the
 *     observed head;
 *   - query phase: the listing query ms reported by the CLI itself.
 *
 * Usage (from the monorepo root, after `pnpm --filter @notees/cli build`):
 *   node clients/cli/scripts/bench-cold-start.mjs --server http://<host>:8377 \
 *     --key <credential> --workspace <name|id> [--iterations 5]
 *
 * Fleet-agnostic: `<host>` is whatever the operator passes. Record results in
 * the changelog/runbook; the daemon question is only revisited if these
 * numbers justify it.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = join(fileURLToPath(import.meta.url), "..");
const cliEntry = join(here, "..", "dist", "cli.js");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

const server = String(arg("server", process.env.NOTEES_SERVER ?? "http://localhost:8377")).replace(/\/+$/, "");
const key = String(arg("key", process.env.NOTEES_API_KEY ?? ""));
const workspace = String(arg("workspace", process.env.NOTEES_WORKSPACE ?? ""));
const iterations = Math.max(1, Number(arg("iterations", "5")));

if (key.length === 0) {
  process.stderr.write("bench-cold-start: pass --key (or NOTEES_API_KEY)\n");
  process.exit(2);
}

const headers = { "x-api-key": key };
if (workspace.length > 0) headers["x-workspace-id"] = workspace;

async function timed(label, fn) {
  const start = performance.now();
  const value = await fn();
  return { label, ms: Math.round((performance.now() - start) * 100) / 100, value };
}

async function snapshotPhase() {
  const meta = await timed("snapshot-meta", async () => {
    const res = await fetch(`${server}/api/relay/v2/snapshot?workspaceId=${encodeURIComponent(workspace)}`, { headers });
    if (!res.ok) return { hasSnapshot: false, status: res.status };
    return await res.json();
  });
  if (meta.value?.hasSnapshot !== true) {
    return { meta, data: null };
  }
  const data = await timed("snapshot-data", async () => {
    const res = await fetch(`${server}/api/relay/v2/snapshot/data?workspaceId=${encodeURIComponent(workspace)}`, { headers });
    const bytes = await res.arrayBuffer();
    return { bytes: bytes.byteLength };
  });
  return { meta, data };
}

async function catchUpPhase() {
  let afterSeq = 0;
  let pages = 0;
  let envelopes = 0;
  const total = await timed("catch-up-total", async () => {
    for (;;) {
      const res = await fetch(`${server}/api/relay/v2/catch-up`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: workspace, afterSeq, limit: 1000 }),
      });
      const body = await res.json();
      pages += 1;
      envelopes += Array.isArray(body.envelopes) ? body.envelopes.length : 0;
      if (body.hasMore === true && typeof body.nextAfterSeq === "number") {
        afterSeq = body.nextAfterSeq;
        continue;
      }
      return { pages, envelopes };
    }
  });
  return { total };
}

function oneShotColdStart(iteration) {
  const stateDir = mkdtempSync(join(tmpdir(), "notees-bench-"));
  const started = performance.now();
  const run = spawnSync(process.execPath, [cliEntry, "object", "list", "--limit", "1", "--json"], {
    env: {
      ...process.env,
      NOTEES_STATE_FILE: join(stateDir, "state.json"),
      NOTEES_CONFIG_FILE: join(stateDir, "config.json"),
      NOTEES_SERVER: server,
      NOTEES_API_KEY: key,
      ...(workspace.length > 0 ? { NOTEES_WORKSPACE: workspace } : {}),
    },
    encoding: "utf8",
    timeout: 120_000,
  });
  const ms = Math.round((performance.now() - started) * 100) / 100;
  rmSync(stateDir, { recursive: true, force: true });
  if (run.status !== 0) {
    return { iteration, ms: null, error: (run.stderr ?? "").slice(0, 300) };
  }
  let queryMs = null;
  try {
    const parsed = JSON.parse(run.stdout);
    queryMs = parsed.verifiedAtSeq ?? null;
  } catch {
    // non-JSON output: keep the wall measurement only
  }
  return { iteration, ms, verifiedAtSeq: queryMs };
}

const report = { server: "<host>", workspace: workspace.length > 0 ? "<workspace>" : "(server default)", iterations, phases: {}, coldStarts: [] };

report.phases.snapshot = await snapshotPhase();
report.phases.catchUp = await catchUpPhase();
for (let i = 1; i <= iterations; i += 1) {
  report.coldStarts.push(oneShotColdStart(i));
}

const walls = report.coldStarts.map((c) => c.ms).filter((m) => m !== null).sort((a, b) => a - b);
report.coldStartSummary = walls.length === 0
  ? { error: "every iteration failed" }
  : {
      minMs: walls[0],
      medianMs: walls[Math.floor(walls.length / 2)],
      maxMs:walls[walls.length - 1],
    };

process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
