import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Vitest setup/teardown for the CLI suite: one-shot commands open ephemeral
 * projections under `<tmp>/notees-projection-*` and the suite's forked
 * workers are hard-killed (no process-exit hook fires there — real CLI
 * processes clean up themselves via the exit hook). The setup stamps a
 * per-run token into the environment (workers inherit it) so the teardown
 * removes EXACTLY this run's projections — a concurrently-running session's
 * dirs carry a different token and are never touched.
 */
export default function globalSetup(): () => void {
  const token = randomUUID();
  process.env.NOTEES_PROJECTION_TOKEN = token;
  const prefix = `notees-projection-${token}-`;
  return () => {
    delete process.env.NOTEES_PROJECTION_TOKEN;
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith(prefix)) continue;
      try {
        rmSync(join(tmpdir(), name), { recursive: true, force: true });
      } catch {
        // a dir raced away mid-sweep — nothing to clean
      }
    }
  };
}
